import { DurableObject, WorkerEntrypoint } from "cloudflare:workers";
import { decide, initial, type Stock } from "./rules";
import type { Env } from "./index";

export type Command = {
  kind: string;
  requestId: string;
  holdId?: string;
  ms?: number;
  scenario?: string;
  count?: number;
  seq: number;
  at: number;
  stored: number;
  start: number;
  queue?: boolean;
  exhaust?: boolean;
  receipt?: { at: number; stored: number; holdId: string };
};
type Event = {
  seq: number;
  at: number;
  kind: string;
  message: string;
  detail: string;
  realTime: number;
};
export function blank() {
  return {
    ...initial("", 0),
    version: 0,
    scenario: "idle",
    cursor: 0,
    events: [] as Event[],
    inbox: null as null | {
      id: string;
      attempts: number;
      status: "pending" | "delivered" | "failed";
    },
    peak: 0,
    throughput: 0,
    recoveryMs: null as number | null,
    elapsedMs: 0,
    base: 0,
    origin: 0,
  };
}
type Ledger = ReturnType<typeof blank>;
export function log(
  s: Ledger,
  at: number,
  kind: string,
  message: string,
  detail = "",
) {
  s.events.push({
    seq: ++s.cursor,
    at,
    kind,
    message,
    detail,
    realTime: Date.now(),
  });
  if (s.events.length > 60) s.events.shift();
}

export class Inventory extends DurableObject<Env> {
  // Every contender reaches the same single writer. Give each one a stable
  // ordinal even if its group is retried after losing the response.
  reserve(job: string, ticket: number) {
    const kv = this.ctx.storage.kv;
    const key = "ticket/" + job + "/" + ticket;
    if (!kv.get(key)) {
      const n = (kv.get<number>("size/" + job) ?? 0) + 1;
      kv.put(key, { position: n, role: n === 1 ? "holder" : "waiting" });
      kv.put("size/" + job, n);
    }
  }
  apply(c: Command, peak: number) {
    const store = this.ctx.storage,
      kv = store.kv;
    return store.transactionSync(() => {
      let s = kv.get<Ledger>("ledger") ?? blank();
      if (s.version === c.seq) return s;
      if (c.seq !== s.version + 1) throw Error("Command sequence gap");
      const prior = s.cursor;
      const wall = Date.now();
      let at = c.at;
      if (c.scenario) {
        const count = c.count ?? 4;
        if (c.count && kv.get("size/" + c.requestId) !== count)
          throw Error("Incomplete race");
        s = {
          ...blank(),
          ...initial(c.requestId, count),
          cursor: prior,
          scenario: c.scenario,
          peak,
        };
        s.elapsedMs = wall - c.start;
        s.throughput = c.count
          ? Math.round((count * 1000) / Math.max(1, s.elapsedMs))
          : 0;
        at = 0;
        log(
          s,
          0,
          "held",
          "Shopper 1 reserved the last unit.",
          count - 1 + " shoppers joined the waitlist. Hold expires at 30.000s.",
        );
        if (c.count)
          log(
            s,
            0,
            "race",
            count + " attempts completed in " + s.elapsedMs + " ms.",
            peak +
              " requests in flight at peak. Inventory writes were serialized.",
          );
        if (c.scenario === "outage") {
          at = 29850;
          if (c.queue !== false)
            log(
              s,
              at,
              "queued",
              "Inventory offline. Confirmation saved.",
              "Received at 29.850s, before the 30.000s deadline. Waiting for processing.",
            );
          else
            log(
              s,
              at,
              "outage",
              "Inventory offline. No confirmation queued.",
              "The next shopper gets a fresh hold on recovery.",
            );
        }
      }
      const receipt =
        "Received " +
        (
          (c.receipt?.at ?? (c.scenario === "late" ? 30000 : at)) / 1000
        ).toFixed(3) +
        "s · Stored " +
        new Date(c.receipt?.stored ?? c.stored).toISOString() +
        " · Processed " +
        new Date(wall).toISOString();
      function confirm(received: number, processed: number, id?: string) {
        const result = decide(s, "confirm", received, processed, id);
        if (result === "sold") {
          log(
            s,
            processed,
            "sold",
            "Shopper " + s.soldTo + " bought the last unit.",
            receipt,
          );
          s.inbox = {
            id: "receipt-" + s.gen,
            attempts: 1,
            status: c.scenario === "notification" ? "pending" : "delivered",
          };
          if (s.inbox.status === "pending")
            log(
              s,
              processed,
              "retry",
              "Delivery failed. Retrying in 3 seconds.",
              "The sale is final. Only the simulated inbox will retry.",
            );
          else
            log(
              s,
              processed,
              "delivered",
              "One receipt delivered to the simulated inbox.",
              "Delivery ID " + s.inbox.id,
            );
        } else {
          log(
            s,
            processed,
            "rejected",
            result === "stale"
              ? "Duplicate or stale confirmation ignored."
              : "Confirmation arrived too late.",
            receipt,
          );
          if (result === "promoted") promotion(processed);
        }
      }
      function promotion(time: number) {
        log(
          s,
          time,
          "promoted",
          "Shopper " + s.hold!.shopper + " moved off the waitlist.",
          "Previous hold expired. A fresh 30-second hold starts now.",
        );
      }
      if (
        c.kind === "confirm" ||
        ["duplicate", "crash", "notification", "late"].includes(
          c.scenario ?? "",
        )
      ) {
        if (c.scenario === "late") at = 30000;
        const id = c.holdId ?? s.hold?.id;
        confirm(at, at, id);
        if (c.scenario === "duplicate") confirm(at, at, id);
        if (c.scenario === "crash")
          log(
            s,
            at,
            "crash",
            "Processing stopped after commit.",
            "Acknowledgement lost. Resending the same command in 3 seconds.",
          );
      }
      if (c.kind === "recover" || c.kind === "retry") {
        s.recoveryMs = wall - c.start;
        at = c.at;
        if (s.scenario === "outage") {
          if (c.receipt) confirm(c.receipt.at, at, c.receipt.holdId);
          else if (decide(s, "expire", at, at) === "promoted") promotion(at);
        }
        if (s.inbox && s.inbox.status !== "delivered") {
          s.inbox.attempts++;
          if (c.exhaust) {
            if (s.inbox.attempts >= 3) s.inbox.status = "failed";
            log(
              s,
              at,
              "retry",
              s.inbox.status === "failed"
                ? "Automatic retries exhausted. Retry manually."
                : "Delivery failed again. Retrying in 3 seconds.",
              "Attempt " + s.inbox.attempts,
            );
          } else {
            s.inbox.status = "delivered";
            log(
              s,
              at,
              "delivered",
              "Retry succeeded. One receipt delivered.",
              "Simulated inbox · attempt " +
                s.inbox.attempts +
                " · " +
                s.inbox.id,
            );
          }
        }
        if (!c.exhaust)
          log(
            s,
            at,
            "recovered",
            s.scenario === "crash"
              ? "Saved sale recovered. No second deduction."
              : "Processing resumed.",
            s.recoveryMs + " ms from retry to commit.",
          );
      }
      if (c.kind === "advance" || c.kind === "expire") {
        const target = at + (c.ms ?? 0);
        while (s.hold && target >= s.hold.expiresAt) {
          const due = Math.max(at, s.hold.expiresAt);
          const result = decide(s, "expire", due, due, c.holdId);
          if (result === "promoted") promotion(due);
          else if (result === "expired")
            log(s, due, "expired", "Hold expired. The unit is available.");
          else break;
          if (c.kind === "expire") break;
        }
        at = target;
      }
      if (s.sales + Number(!!s.hold) > 1 || s.waiting < 0)
        throw Error("Stock invariant failed");
      s.version = c.seq;
      s.base = at;
      s.origin = wall;
      for (const e of s.events) if (e.seq > prior) kv.put("event/" + e.seq, e);
      kv.put("ledger", s);
      return s;
    });
  }
  async purge() {
    await this.ctx.storage.deleteAll();
  }
}

// Loopback service binding. This entrypoint has no public HTTP handler.
export class Processor extends WorkerEntrypoint<Env> {
  async batch(id: string, c: Command, offset: number) {
    const stock = this.env.INVENTORY.getByName(id);
    let peak = 0,
      active = 0;
    const size = Math.min(32, c.count! - offset);
    await Promise.all(
      Array.from({ length: size }, async (_, i) => {
        peak = Math.max(peak, ++active);
        try {
          await stock.reserve(c.requestId, offset + i);
        } finally {
          active--;
        }
      }),
    );
    return { peak, size };
  }
  commit(id: string, c: Command, peak: number) {
    return this.env.INVENTORY.getByName(id).apply(c, peak);
  }
}
