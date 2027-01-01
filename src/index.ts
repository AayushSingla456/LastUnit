import { DurableObject } from "cloudflare:workers";
import { blank, type Command, Processor, Inventory } from "./processor";
export { Processor, Inventory };
export type Env = {
  RUN: DurableObjectNamespace<Run>;
  INVENTORY: DurableObjectNamespace<Inventory>;
  BUDGET: DurableObjectNamespace<Budget>;
};
declare global {
  namespace Cloudflare {
    interface GlobalProps {
      mainModule: typeof import("./index");
    }
  }
}

type Input = Omit<Command, "seq" | "at" | "stored" | "start">;
type Session = { id: string; token: string };
const error = (status: number, error: string) => ({ status, error });
const limited = error(
  429,
  "Live demo limit reached. You can watch a recorded run.",
);
const denied = error(403, "This session is unavailable. Start a fresh run.");
const lifetime = 15 * 60_000;

// One small, expiring counter object per UTC day, shared across visitors.
export class Budget extends DurableObject<Env> {
  async admit(visitor: string, key: string, cost: number, create: boolean) {
    const kv = this.ctx.storage.kv;
    const saved = kv.get<Session>(key);
    if (saved) return saved;
    const total = kv.get<number>("total") ?? 0;
    const used = kv.get<number>(visitor) ?? 0;
    if (total + cost > 60000 || used + cost > 14000) return null;
    const result = { id: crypto.randomUUID(), token: crypto.randomUUID() };
    kv.put("total", total + cost);
    kv.put(visitor, used + cost);
    if (create) kv.put(key, result);
    if (!total) await this.ctx.storage.setAlarm(Date.now() + 2 * 86400000);
    return result;
  }
  async alarm() {
    await this.ctx.storage.deleteAll();
  }
}

function fresh(session: Session) {
  return {
    ...session,
    until: Date.now() + lifetime,
    s: blank(),
    seq: 0,
    offset: 0,
    peak: 0,
    job: null as Command | null,
    resume: 0,
    interrupted: null as Command | null,
    invalid: false,
    receipt: undefined as Command["receipt"],
    reset: undefined as { requestId: string; session: Session } | undefined,
    exhaust: false,
  };
}
type Meta = ReturnType<typeof fresh>;
function clock(m: Meta, t = Date.now()) {
  return m.s.base + (m.s.hold ? Math.max(0, t - m.s.origin) : 0);
}
function view(m: Meta) {
  const s = m.s,
    racing = !!m.job?.count;
  const status = racing
    ? "racing"
    : m.resume
      ? "recovering"
      : s.sales
        ? "sold"
        : s.hold
          ? "held"
          : s.attempts
            ? "expired"
            : "idle";
  if (racing)
    return {
      ...blank(),
      id: m.id,
      status,
      available: 1,
      now: 0,
      attempts: m.offset,
      peak: m.peak,
      jobId: m.job!.requestId,
      scenario: m.job!.scenario,
      events: [],
      version: s.version,
    };
  return {
    ...s,
    id: m.id,
    status,
    now: clock(m),
    available: 1 - s.sales - Number(!!s.hold),
    pending: !!(m.job || m.resume),
    nextShopper: s.waiting ? s.hold!.shopper + 1 : null,
  };
}

export class Run extends DurableObject<Env> {
  private get store() {
    return this.ctx.storage;
  }
  private get kv() {
    return this.store.kv;
  }
  private async save(m: Meta) {
    this.kv.put("session", m);
    const next = m.job
      ? Date.now() + 1
      : m.resume ||
        (m.s.hold ? m.s.origin + m.s.hold.expiresAt - m.s.base : m.until);
    await this.store.setAlarm(Math.min(next, m.until));
  }
  private async enqueue(m: Meta, input: Input, start: number) {
    const c: Command = {
      ...input,
      seq: ++m.seq,
      at: clock(m, start),
      start,
      stored: Date.now(),
    };
    m.job = c;
    if (c.scenario === "outage" && c.queue !== false) {
      m.receipt = { at: 29850, stored: c.stored, holdId: c.requestId + "-1" };
      this.kv.put("queued/" + c.requestId, m.receipt);
    }
    if (c.scenario) m.exhaust = !!c.exhaust;
    m.peak = m.offset = 0;
    this.kv.put("cmd/" + c.requestId, c);
    await this.save(m);
    if (!c.count) await this.process(m);
  }
  private async process(m: Meta) {
    const c = m.job!;
    const worker = this.ctx.exports.Processor;
    if (c.count && m.offset < c.count) {
      const result = await worker.batch(m.id, c, m.offset);
      m.peak = Math.max(result.peak, m.peak);
      m.offset += result.size;
      if (m.offset < c.count) return this.save(m);
    }
    if (c.kind === "recover" && m.interrupted) {
      await worker.commit(m.id, m.interrupted, 0);
      m.interrupted = null;
    }
    const previous = m.s.cursor;
    m.s = await worker.commit(m.id, c, m.peak);
    for (const e of m.s.events)
      if (e.seq > previous) this.kv.put("e/" + e.seq, e);
    m.job = null;
    if (c.scenario === "crash") m.interrupted = c;
    if (c.kind === "recover") m.receipt = undefined;
    m.resume =
      c.scenario === "outage"
        ? Date.now() + 5000
        : c.scenario === "crash" || m.s.inbox?.status === "pending"
          ? Date.now() + 3000
          : 0;
    this.kv.put("result/" + c.requestId, view(m));
    const receivedId = this.kv.get<string>("receivedId");
    if (c.kind === "recover" && receivedId) {
      this.kv.put("result/" + receivedId, view(m));
      this.kv.delete("receivedId");
    }
    await this.save(m);
  }
  private async due(m: Meta, t: number) {
    if (m.job) return this.process(m);
    const kind = m.resume
      ? t >= m.resume
        ? "recover"
        : ""
      : m.s.hold && clock(m, t) >= m.s.hold.expiresAt
        ? "expire"
        : "";
    if (kind)
      await this.enqueue(
        m,
        {
          kind,
          requestId: crypto.randomUUID(),
          holdId: m.s.hold?.id,
          receipt: m.receipt,
          exhaust: m.exhaust,
        },
        t,
      );
    else await this.save(m);
  }
  async alarm() {
    await this.ctx.blockConcurrencyWhile(async () => {
      const m = this.kv.get<Meta>("session");
      if (!m) return;
      if (Date.now() >= m.until) {
        await this.env.INVENTORY.getByName(m.id).purge();
        await this.store.deleteAll();
      } else if (m.invalid) await this.store.setAlarm(m.until);
      else await this.due(m, Date.now());
    });
  }
  start(session: Session) {
    return this.ctx.blockConcurrencyWhile(async () => {
      const m = this.kv.get<Meta>("session") ?? fresh(session);
      if (m.invalid || m.token !== session.token) return denied;
      await this.save(m);
      return { ...view(m), token: m.token };
    });
  }
  handle(token: string, input: Input, after: number, visitor: string) {
    const start = Date.now();
    return this.ctx.blockConcurrencyWhile(async () => {
      const m = this.kv.get<Meta>("session");
      if (!m || m.token !== token || start >= m.until) return denied;
      const { kind, requestId } = input;
      if (m.invalid) {
        if (kind === "reset" && m.reset?.requestId === requestId) {
          return {
            ...view(fresh(m.reset.session)),
            token: m.reset.session.token,
          };
        }
        return denied;
      }
      if (kind === "events") {
        const events: ReturnType<typeof blank>["events"] = [];
        for (let n = after + 1; n <= Math.min(after + 100, m.s.cursor); n++)
          events.push(this.kv.get<(typeof events)[number]>("e/" + n)!);
        return { events };
      }
      if (kind === "read") return view(m);
      const queued = this.kv.get<{
        holdId: string;
        result: ReturnType<typeof view>;
      }>("pending/" + requestId);
      if (queued) {
        if (kind !== "confirm" || queued.holdId !== input.holdId)
          return error(409, "Conflicting receipt.");
        return (
          this.kv.get<ReturnType<typeof view>>("result/" + requestId) ??
          queued.result
        );
      }
      const prior = this.kv.get<Command>("cmd/" + requestId);
      if (prior) {
        for (const k of [
          "kind",
          "holdId",
          "count",
          "ms",
          "scenario",
          "queue",
          "exhaust",
        ] as const)
          if (prior[k] !== input[k])
            return error(409, "Request ID reused with different data.");
        return (
          this.kv.get<ReturnType<typeof view>>("result/" + requestId) ?? view(m)
        );
      }
      if (
        kind === "confirm" &&
        m.resume &&
        m.s.scenario === "outage" &&
        m.s.hold?.id === input.holdId &&
        input.holdId
      ) {
        if (!m.receipt) {
          m.receipt = {
            at: clock(m, start),
            stored: Date.now(),
            holdId: input.holdId,
          };
          this.kv.put("queued/" + requestId, m.receipt);
          this.kv.put("pending/" + requestId, {
            holdId: input.holdId,
            result: view(m),
          });
          this.kv.put("receivedId", requestId);
          await this.save(m);
        } else return error(409, "A confirmation is already queued.");
        return view(m);
      }
      if (m.job || m.resume)
        return error(409, "Please wait for the current operation.");
      if (kind === "retry" && m.s.inbox?.status !== "failed")
        return error(409, "No failed delivery.");
      if (kind === "confirm" && input.holdId !== m.s.hold?.id)
        return error(409, "This hold is no longer active.");
      if (m.seq >= 90) return limited;
      if (kind === "race" && m.s.hold)
        return error(409, "There is already an active hold.");
      if (kind === "advance" && !m.s.hold)
        return error(409, "Start a race first.");
      if (kind === "reset" || input.scenario || kind === "advance") {
        const next = await budget(
          this.env,
          visitor,
          m.id + "/" + requestId,
          input.count
            ? 3200
            : kind === "reset"
              ? 100
              : kind === "advance"
                ? 40
                : 320,
          kind === "reset",
        );
        if (!next) return limited;
        if (kind === "reset") {
          const result = await this.env.RUN.getByName(next.id).start(next);
          if ("error" in result) return result;
          m.invalid = true;
          m.reset = { requestId, session: next };
          this.kv.put("session", m);
          await this.store.setAlarm(m.until);
          return result;
        }
      }
      await this.enqueue(m, input, start);
      return (
        this.kv.get<ReturnType<typeof view>>("result/" + requestId) ?? view(m)
      );
    });
  }
}
function budget(
  env: Env,
  visitor: string,
  key: string,
  cost: number,
  create: boolean,
) {
  return env.BUDGET.getByName(new Date().toISOString().slice(0, 10)).admit(
    visitor,
    key,
    cost,
    create,
  );
}

const uuid =
  /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
async function route(r: Request, env: Env) {
  const url = new URL(r.url);
  const match =
    /^\/api\/runs(?:\/([a-f0-9-]+)(?:\/(race|advance|confirm|faults|reset|events|retry))?)?$/.exec(
      url.pathname,
    );
  if (!match || (match[1] && !uuid.test(match[1])))
    return error(404, "Unknown resource.");
  const id = match[1],
    kind = match[2] ?? (id ? "read" : "create");
  const token = r.headers.get("authorization")?.replace(/^Bearer /, "") ?? "";
  if (id && !uuid.test(token)) return denied;
  const read = kind === "read" || kind === "events";
  if (r.method !== (read ? "GET" : "POST"))
    return error(405, "Method not allowed.");
  const after = Number(url.searchParams.get("after") ?? 0);
  const invalid = error(400, "Invalid request.");
  if (!Number.isSafeInteger(after) || after < 0) return invalid;
  let input: Input = { kind, requestId: "" };
  let visitor = "";
  if (!read) {
    if (
      !r.headers.get("content-type")?.startsWith("application/json") ||
      Number(r.headers.get("content-length") ?? Infinity) > 1024
    )
      return invalid;
    const b = await r.json<Record<string, unknown>>().catch(() => null);
    if (!b || typeof b.requestId !== "string" || !uuid.test(b.requestId))
      return invalid;
    const allowed = (
      {
        race: "count",
        advance: "ms",
        confirm: "holdId",
        faults: "kind",
      } as Record<string, string>
    )[kind];
    const options =
      kind === "faults"
        ? b.kind === "outage"
          ? "queue"
          : b.kind === "notification"
            ? "exhaust"
            : ""
        : "";
    if (
      Object.keys(b).some(
        (k) =>
          k !== "requestId" && k !== allowed && (!options || k !== options),
      )
    )
      return invalid;
    if (options && options in b) {
      if (typeof b[options] !== "boolean") return invalid;
      input[options] = b[options];
    }
    input.requestId = b.requestId;
    if (kind === "race") {
      if (b.count !== 500 && b.count !== 2) return invalid;
      input.count = b.count;
      input.scenario = "race";
    }
    if (kind === "advance") {
      if (
        typeof b.ms !== "number" ||
        !Number.isInteger(b.ms) ||
        b.ms < 1 ||
        b.ms > 120000
      )
        return invalid;
      input.ms = b.ms;
    }
    if (kind === "confirm") {
      if (typeof b.holdId !== "string" || !b.holdId || b.holdId.length > 64)
        return invalid;
      input.holdId = b.holdId;
    }
    if (kind === "faults") {
      if (
        typeof b.kind !== "string" ||
        ![
          "duplicate",
          "crash",
          "notification",
          "traffic",
          "late",
          "outage",
        ].includes(b.kind)
      )
        return invalid;
      input.scenario = b.kind;
      if (b.kind === "traffic") input.count = 500;
    }
    const bytes = await crypto.subtle.digest(
      "SHA-256",
      new TextEncoder().encode(r.headers.get("CF-Connecting-IP") ?? "local"),
    );
    visitor = "visitor/" + Array.from(new Uint8Array(bytes)).join("-");
  }
  if (!id) {
    const session = await budget(
      env,
      visitor,
      "create/" + visitor + "/" + input.requestId,
      100,
      true,
    );
    return session ? env.RUN.getByName(session.id).start(session) : limited;
  }
  return env.RUN.getByName(id).handle(token, input, after, visitor);
}
export default {
  async fetch(r: Request, env: Env) {
    const result = await route(r, env).catch((e: Error) => {
      console.error("Request failed", e.message);
      return error(
        503,
        "Live processing interrupted. Reconnect to check the saved outcome.",
      );
    });
    return Response.json(result, {
      status: "error" in result ? result.status : 200,
      headers: {
        "cache-control": "no-store",
        "x-content-type-options": "nosniff",
      },
    });
  },
};
