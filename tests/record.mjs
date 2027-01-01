import { writeFile } from "node:fs/promises";
import { setTimeout as wait } from "node:timers/promises";
import assert from "node:assert/strict";

const origin = process.argv[2] || "http://127.0.0.1:8787";
assert.match(origin, /^http:\/\/127\.0\.0\.1:\d+$/);
const frames = [];
let session;
async function step(label, path = "", body) {
  const response = await fetch(
    origin + "/api/runs" + (session ? "/" + session.id : "") + path,
    {
      headers: {
        "content-type": "application/json",
        ...(session ? { authorization: "Bearer " + session.token } : {}),
      },
      method: body ? "POST" : "GET",
      body: body
        ? JSON.stringify({ ...body, requestId: crypto.randomUUID() })
        : undefined,
    },
  );
  const data = await response.json();
  assert.equal(response.status, 200, data.error);
  session ??= data;
  const { token, id, gen, jobId, origin: clock, ...frame } = data;
  if (label)
    frames.push({ ...frame, id: "recording", label, release: "1.0.0" });
  console.log(
    label || "poll",
    frame.status,
    frame.attempts,
    frame.peak,
    frame.elapsedMs,
  );
  return frame;
}
await step("Ready", "", {});
let frame = await step("Race begins", "/race", { count: 500 });
for (let i = 0; frame.status === "racing" && i < 60; i++) {
  await wait(400);
  frame = await step();
}
assert.equal(frame.waiting, 499);
await step("One hold, 499 waiting");
const next = await step("Hold expires", "/advance", { ms: 30000 });
assert.equal(next.hold.shopper, 2);
await step("Shopper 2 checks out", "/confirm", { holdId: next.hold.id });
await step("Inventory paused", "/faults", { kind: "outage" });
await wait(6200);
const recovered = await step("Queued confirmation processed");
assert.equal(recovered.sales, 1);
const text = JSON.stringify(frames, null, 2);
assert.ok(!text.includes(session.token) && !text.includes(session.id));
await writeFile(
  new URL("../public/replay.json", import.meta.url),
  text.replace(/[a-f0-9]{8}-[a-f0-9-]{27}/g, "sample") + "\n",
);
