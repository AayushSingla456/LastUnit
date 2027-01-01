// node tests/integration.mjs http://127.0.0.1:8787
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";

const base = new URL(process.argv[2] ?? "http://127.0.0.1:8787");
assert.equal(base.protocol, "http:");
assert.ok(
  ["127.0.0.1", "[::1]", "localhost"].includes(base.hostname),
  "Loopback only",
);

async function scenario(name, test) {
  const signal = AbortSignal.timeout(25_000);

  async function request(
    run,
    action = "",
    body,
    expected = [200],
    token = run?.token,
  ) {
    const path =
      "/api/runs" + (run ? "/" + encodeURIComponent(run.id) : "") + action;
    const headers = {};
    if (token) headers.Authorization = "Bearer " + token;
    if (body) headers["Content-Type"] = "application/json";
    const method = body ? "POST" : "GET";
    const response = await fetch(base.origin + path, {
      signal,
      redirect: "error",
      method,
      headers,
      body: body && JSON.stringify({ requestId: randomUUID(), ...body }),
    });
    assert.ok(
      expected.includes(response.status),
      `${method} ${path} returned ${response.status}, expected ${expected.join(" or ")}`,
    );
    const data = await response.json();
    if (!response.ok) assert.equal(typeof data.error, "string");
    return response.ok ? data : null;
  }

  async function settle(run, snapshot, statuses, observeMs = 0) {
    const until = performance.now() + observeMs;
    while (performance.now() < until || !statuses.includes(snapshot.status)) {
      await sleep(1000, undefined, { signal });
      snapshot = await request(run);
    }
    return snapshot;
  }

  try {
    await test(request, settle);
    console.log("ok - " + name);
  } catch (error) {
    throw new Error(
      name + (signal.aborted ? " timed out after 25s" : " failed"),
      { cause: error },
    );
  }
}

function checkSession(run) {
  assert.ok(typeof run.id === "string" && run.id);
  assert.ok(typeof run.token === "string" && run.token);
  checkFresh(run);
}

function checkFresh(run) {
  assert.equal(run.status, "idle");
  assert.equal(run.available, 1);
  assert.equal(run.attempts, 0);
  assert.equal(run.waiting, 0);
  assert.equal(run.hold, null);
  assert.equal(run.soldTo, null);
}

function checkHeld(snapshot) {
  assert.equal(snapshot.status, "held");
  assert.equal(snapshot.available, 0);
  assert.equal(snapshot.soldTo, null);
  assert.ok(snapshot.hold?.id);
  assert.ok(Number.isInteger(snapshot.hold.shopper));
  assert.ok(snapshot.hold.expiresAt > snapshot.now);
}

function checkRace(snapshot) {
  checkHeld(snapshot);
  assert.equal(snapshot.attempts, 500);
  assert.equal(snapshot.waiting, 499);
}

function checkSold(snapshot) {
  assert.equal(snapshot.status, "sold");
  assert.equal(snapshot.available, 0);
  assert.equal(snapshot.hold, null);
  assert.ok(Number.isInteger(snapshot.soldTo));
}

let first, second, two;
await scenario(
  "two overlapping contenders get one hold",
  async (request, settle) => {
    two = await request(null, "", {});
    const s = await settle(two, await request(two, "/race", { count: 2 }), [
      "held",
    ]);
    assert.equal(s.peak, 2);
    assert.equal(s.waiting, 1);
    assert.equal(s.hold.shopper, 1);
    await request(two, "/race", { count: 2 }, [409]);
  },
);
await scenario("two independent sessions", async (request) => {
  first = await request(null, "", {}, [200, 201]);
  second = await request(null, "", {}, [200, 201]);
  checkSession(first);
  checkSession(second);
  assert.notEqual(first.id, second.id);
  assert.ok(first.token !== second.token);
  for (const [run, other] of [
    [first, second],
    [second, first],
  ]) {
    assert.equal((await request(run)).id, run.id);
    for (const token of [null, other.token]) {
      const denied = [401, 403, 404];
      await request(run, "", undefined, denied, token);
      await request(run, "/events?after=0", undefined, denied, token);
      await request(run, "/advance", { ms: 1 }, denied, token);
    }
  }
});

await scenario(
  "500 attempts, promotion, conflicting request ID and late confirmation",
  async (request, settle) => {
    const race = await settle(
      first,
      await request(first, "/race", { count: 500 }),
      ["held"],
    );
    checkRace(race);
    const requestId = randomUUID();
    const promoted = await request(first, "/advance", {
      ms: 30_000,
      requestId,
    });
    checkHeld(promoted);
    assert.deepEqual(
      await request(first, "/advance", { ms: 30000, requestId }),
      promoted,
    );
    assert.notEqual(promoted.hold.id, race.hold.id);
    assert.notEqual(promoted.hold.shopper, race.hold.shopper);
    assert.equal(promoted.waiting, 498);

    function unchanged(snapshot) {
      checkHeld(snapshot);
      assert.deepEqual(snapshot.hold, promoted.hold);
      assert.equal(snapshot.waiting, promoted.waiting);
    }
    await request(first, "/advance", { ms: 60_000, requestId }, [409]);
    unchanged(await request(first));
    const late = await request(
      first,
      "/confirm",
      { holdId: race.hold.id },
      [200, 409],
    );
    if (late) unchanged(late);
    unchanged(await request(first));
  },
);

await scenario(
  "confirming the same hold twice preserves the sale",
  async (request) => {
    const { hold } = await request(first);
    const body = { holdId: hold.id };
    const sold = await request(first, "/confirm", body);
    checkSold(sold);
    assert.equal(sold.soldTo, hold.shopper);
    const duplicate = await request(first, "/confirm", body, [200, 409]);
    for (const snapshot of [duplicate, await request(first)]) {
      if (!snapshot) continue;
      checkSold(snapshot);
      assert.equal(snapshot.soldTo, sold.soldTo);
      assert.equal(snapshot.waiting, sold.waiting);
    }
  },
);

for (const kind of [
  "duplicate",
  "crash",
  "outage",
  "notification",
  "traffic",
  "late",
]) {
  await scenario("fault " + kind, async (request, settle) => {
    const start = await request(first, "/faults", { kind });
    const expected =
      kind === "crash"
        ? ["sold", "held"]
        : ["traffic", "late"].includes(kind)
          ? ["held"]
          : ["sold"];
    // A sale can be visible before a background retry completes.
    const observeMs = { crash: 4000, notification: 4000, outage: 6000 }[kind];
    const result = await settle(first, start, expected, observeMs);
    if (kind === "traffic") checkRace(result);
    else if (result.status === "held") checkHeld(result);
    else checkSold(result);
    if (kind === "outage" || kind === "notification" || kind === "crash") {
      assert.equal(result.inbox.status, "delivered");
      assert.equal(result.inbox.attempts, kind === "notification" ? 2 : 1);
      assert.equal(result.sales, 1);
      assert.equal(result.events.filter((e) => e.kind === "sold").length, 1);
      assert.ok(result.recoveryMs >= 0);
    }

    if (kind === "late") {
      assert.ok(result.attempts >= 2);
      assert.equal(result.waiting, result.attempts - 2);
    }
    const saved = await request(first);
    assert.equal(saved.status, result.status);
    assert.equal(saved.available, result.available);
    assert.equal(saved.soldTo, result.soldTo);
    assert.deepEqual(saved.hold, result.hold);
  });
}

await scenario(
  "unconfirmed outage promotes once with a full countdown",
  async (request, settle) => {
    const start = await request(first, "/faults", {
      kind: "outage",
      queue: false,
    });
    assert.equal(start.status, "recovering");
    const end = await settle(first, start, ["held"]);
    assert.equal(end.hold.shopper, 2);
    assert.equal(end.hold.expiresAt - end.base, 30000);
    const next = await request(first, "/advance", { ms: 60000 });
    assert.equal(next.hold.shopper, 4);
    const { events } = await request(first, "/events?after=" + start.cursor);
    assert.deepEqual(
      events.map((e) => e.seq),
      Array.from({ length: events.length }, (_, i) => start.cursor + i + 1),
    );
    assert.equal(events.filter((e) => e.kind === "promoted").length, 3);
  },
);

await scenario(
  "manual delivery retry never sells twice",
  async (request, settle) => {
    const start = await request(first, "/faults", {
      kind: "notification",
      exhaust: true,
    });
    const end = await settle(first, start, ["sold"]);
    assert.equal(end.inbox.status, "failed");
    assert.equal(end.inbox.attempts, 3);
    const requestId = randomUUID();
    const recovered = await request(first, "/retry", { requestId });
    assert.deepEqual(await request(first, "/retry", { requestId }), recovered);
    assert.equal(recovered.inbox.id, end.inbox.id);
    assert.equal(recovered.inbox.status, "delivered");
    assert.equal(recovered.sales, 1);
  },
);

await scenario("reset returns a usable fresh session", async (request) => {
  const requestId = randomUUID();
  const reset = await request(first, "/reset", { requestId }, [200, 201]);
  assert.deepEqual(await request(first, "/reset", { requestId }), reset);
  checkSession(reset);
  const saved = await request(reset);
  assert.equal(saved.id, reset.id);
  checkFresh(saved);
  checkFresh(await request(second));
  await request(first, "", undefined, [403]);
  await request(second, "/advance", { ms: -1 }, [400]);
  await request(second, "/race", { count: 501 }, [400]);
  await request(second, "/faults", { kind: "unknown" }, [400]);
});
await scenario(
  "unattended alarm moves the second shopper into the hold",
  async (request) => {
    let state = await request(two);
    if (state.hold.shopper === 1) {
      await sleep(Math.max(0, state.hold.expiresAt - state.now) + 1200);
      state = await request(two);
    }
    assert.equal(state.hold.shopper, 2);
    assert.equal(state.waiting, 0);
  },
);
await scenario(
  "visitor allowance blocks a further large run",
  async (request) => {
    await request(second, "/race", { count: 500 }, [429]);
  },
);
