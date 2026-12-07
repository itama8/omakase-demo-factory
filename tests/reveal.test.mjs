import test from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { ease, glideMs, revealScript, scrollDelta } from "../src/reveal.mjs";

test("a target already on screen is not scrolled; one off screen moves only as far as needed", () => {
  const view = { top: 0, bottom: 900 };
  assert.equal(scrollDelta({ top: 300, bottom: 340 }, view, 48), 0);
  assert.equal(scrollDelta({ top: 880, bottom: 920 }, view, 48), 920 - 852, "below: bottom edge comes to the margin, not the centre");
  assert.equal(scrollDelta({ top: -100, bottom: -60 }, view, 48), -148, "above: top edge comes to the margin");
  assert.equal(scrollDelta({ top: 600, bottom: 2000 }, view, 48), 552, "taller than the view: its top is shown");
});

test("the glide eases in and out and takes a readable time", () => {
  assert.equal(ease(0), 0); assert.equal(ease(1), 1); assert.equal(ease(0.5), 0.5);
  assert.ok(ease(0.1) < 0.1 && ease(0.9) > 0.9);
  assert.equal(glideMs(10), 380); assert.equal(glideMs(5000), 900);
});

/** A note scroller holding one button, in a 900px-tall window. */
function page(buttonTop) {
  const writes = [];
  const scroller = {
    _top: 0, scrollHeight: 4000, clientHeight: 900, parentElement: null,
    get scrollTop() { return this._top; }, set scrollTop(v) { this._top = v; writes.push(v); },
    getBoundingClientRect: () => ({ top: 0, bottom: 900 })
  };
  const button = { parentElement: scroller, getBoundingClientRect: () => ({ top: buttonTop - scroller._top, bottom: buttonTop + 30 - scroller._top, height: 30 }) };
  let clock = 0;
  const context = vm.createContext({
    document: { querySelector: () => button, scrollingElement: null },
    getComputedStyle: (node) => ({ overflowY: node === scroller ? "auto" : "visible" }),
    innerHeight: 900, performance: { now: () => clock },
    requestAnimationFrame: (step) => setImmediate(() => step((clock += 1000 / 60))),
    Promise
  });
  return { writes, scroller, run: (options) => vm.runInContext(revealScript("#b", options), context) };
}

test("revealing a visible button leaves the note where it is", async () => {
  const p = page(400);
  assert.equal(await p.run(), 0);
  assert.deepEqual(p.writes, []);
});

test("revealing a button below the fold glides there in many small eased steps, never one jump", async () => {
  const p = page(1500);
  const moved = await p.run();
  assert.equal(moved, 1500 + 30 - (900 - 135), "the button comes to rest 15% above the bottom");
  assert.equal(p.scroller.scrollTop, moved);
  assert.ok(p.writes.length > 20, `a glide, not a jump (${p.writes.length} steps)`);
  const steps = p.writes.map((v, i) => v - (p.writes[i - 1] ?? 0));
  assert.ok(Math.max(...steps) < moved / 8, "no single step covers much of the distance");
  assert.ok(steps[0] < steps[Math.floor(steps.length / 2)], "it starts gently");
});

test("a button hugging the bottom edge is lifted inside the camera's view", async () => {
  const p = page(840);
  assert.equal(await p.run(), 840 + 30 - 765);
  assert.equal(await page(840).run({ margin: 24 }), 0, "an explicit margin is honoured");
});

test("a check scrolls in one step", async () => {
  const p = page(1500);
  await p.run({ animate: false });
  assert.equal(p.writes.length, 1);
});
