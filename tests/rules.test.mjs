import test from "node:test";
import assert from "node:assert/strict";
import { initial, decide } from "../src/rules.ts";

test("repeated alarms never expire a newer holder", () => {
  const s = initial("stock", 4);
  for (let i = 1; i <= 4; i++) {
    const old = s.hold.id;
    const due = s.hold.expiresAt;
    decide(s, "expire", due, due, old);
    const next = structuredClone(s);
    decide(s, "expire", due + 30000, due + 30000, old);
    assert.deepEqual(s, next);
    assert.equal(s.waiting, Math.max(0, 3 - i));
    assert.equal((!s.hold && !s.sales ? 1 : 0) + Number(!!s.hold) + s.sales, 1);
  }
  assert.equal(s.hold, null);
});

for (const time of [29850, 29999, 30000, 30001]) {
  test("confirmation at " + time + " processed at 45000", () => {
    const s = initial("test", 2);
    decide(s, "confirm", time, 45000, s.hold.id);
    if (time < 30000) {
      assert.equal(s.soldTo, 1);
      decide(s, "expire", 45000, 45000);
      assert.equal(s.hold, null);
      assert.equal(s.sales, 1);
    } else {
      assert.equal(s.hold.shopper, 2);
      assert.equal(s.hold.expiresAt, 75000);
      assert.equal(s.sales, 0);
    }
  });
}
test("late request cannot cancel promotion and duplicate sale has no side effects", () => {
  const s = initial("x", 3),
    first = s.hold.id;
  decide(s, "expire", 30000, 30000);
  const second = s.hold.id;
  decide(s, "confirm", 31000, 31000, first);
  assert.equal(s.hold.id, second);
  decide(s, "confirm", 32000, 32000, second);
  decide(s, "confirm", 32000, 32000, second);
  assert.equal(s.sales, 1);
  assert.equal(s.soldTo, 2);
});
