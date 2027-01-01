import { chromium } from "playwright-core";
import assert from "node:assert/strict";
const url = process.argv[2] || "http://127.0.0.1:8787";
const browser = await chromium.launch({ channel: "chrome" });
const errors = [];
try {
  for (const [width, height] of [
    [1440, 900],
    [768, 1024],
    [390, 844],
    [320, 640],
  ]) {
    const p = await browser.newPage({
      viewport: { width, height },
      reducedMotion: width < 500 ? "reduce" : "no-preference",
    });
    p.on("pageerror", (e) => errors.push(e.message));
    const state = (status) =>
      p.waitForSelector('body[data-status="' + status + '"]', {
        timeout: 45000,
      });
    const click = (id) => p.locator("#" + id).click({ timeout: 6000 });
    const fits = async () =>
      assert.ok(
        await p.evaluate(
          () => document.documentElement.scrollWidth <= innerWidth,
        ),
        "Overflow at " + width,
      );
    if (width !== 1440) await p.route("**/api/**", (r) => r.abort());
    await p.goto(url);
    if (width === 1440) {
      await state("idle");
      await p.focus("#race");
      await p.keyboard.press("Enter");
      await state("held");
      assert.equal(await p.textContent("#waiting"), "499");
      await p.reload();
      await state("held");
      console.log(
        "race",
        await p.textContent("#peak"),
        "peak,",
        await p.textContent("#throughput"),
        "attempts/s",
      );
      await p.screenshot({ path: ".wrangler/dashboard.jpg", quality: 94 });
      await fits();
      await click("advance");
      await p.waitForFunction(
        () => document.querySelector("#waiting").textContent === "498",
      );
      await click("confirm");
      await state("sold");
      assert.match(await p.textContent("#summary"), /#2\b/);
      await click("reset");
      await state("idle");
      await click("replay");
    } else {
      await p.waitForSelector("#notice:not([hidden])");
      await click("offer");
    }
    await p.waitForSelector("#player:not([hidden])");
    await click("next");
    await click("next");
    await state("held");
    assert.equal(await p.textContent("#waiting"), "499");
    assert.ok(await p.isDisabled("#confirm"));
    await fits();
    if (width === 390)
      await p.screenshot({ path: ".wrangler/mobile.jpg", fullPage: true });
    await click("prev");
    await click("toggle");
    await p.waitForFunction(
      () => document.querySelector("#frame").selectedIndex === 2,
    );
    await click("toggle");
    await p.selectOption("#frame", { index: 6 });
    await state("sold");
    console.log(width, "layout and replay passed");
    await p.close();
  }
  assert.deepEqual(errors, []);
} finally {
  await browser.close();
}
