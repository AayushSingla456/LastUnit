import { unstable_dev } from "wrangler";
import assert from "node:assert/strict";
import { setTimeout as wait } from "node:timers/promises";
const persistTo = ".wrangler/restart-" + crypto.randomUUID();
const start = () =>
  unstable_dev("src/index.ts", {
    config: "wrangler.jsonc",
    local: true,
    port: 0,
    persistTo,
    logLevel: "error",
    experimental: { disableExperimentalWarning: true },
  });
let worker = await start(),
  session;
async function call(path = "", body) {
  const r = await fetch(
    "http://127.0.0.1:" +
      worker.port +
      "/api/runs" +
      (session ? "/" + session.id : "") +
      path,
    {
      method: body ? "POST" : "GET",
      headers: {
        "content-type": "application/json",
        ...(session ? { authorization: "Bearer " + session.token } : {}),
      },
      body: body
        ? JSON.stringify({ requestId: crypto.randomUUID(), ...body })
        : undefined,
    },
  );
  const data = await r.json();
  assert.equal(r.status, 200, data.error);
  return data;
}
try {
  session = await call("", {});
  for (const kind of ["crash", "outage"]) {
    const observed = await call("/faults", { kind });
    assert.equal(observed.status, "recovering");
    await worker.stop();
    await wait(5100);
    worker = await start();
    let result = await call();
    for (let i = 0; i < 10 && result.status === "recovering"; i++) {
      await wait(500);
      result = await call();
    }
    assert.equal(result.status, "sold");
    assert.equal(result.sales, 1);
    assert.equal(result.inbox.attempts, 1);
    assert.equal(result.events.filter((e) => e.kind === "sold").length, 1);
    console.log("Durable restart passed:", kind);
  }
} finally {
  await worker.stop();
}
