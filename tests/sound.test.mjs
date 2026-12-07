import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { LEVELS, loadBank, mixSamples, mixSounds, readWav } from "../src/sound.mjs";
import { soundOfKey } from "../src/recorder.mjs";

const RATE = 48_000;
const peakDb = (x, from, to) => { let p = 0; for (let i = Math.round(from * RATE); i < Math.round(to * RATE) && i < x.length; i++) p = Math.max(p, Math.abs(x[i])); return 20 * Math.log10(p + 1e-12); };
/** Spectral centroid of the first ~20 ms after `at`. */
function centroid(x, at, n = 1024) {
  let num = 0, den = 0;
  for (let k = 1; k < n / 2; k++) {
    let re = 0, im = 0;
    for (let t = 0; t < n; t++) { const v = (x[Math.round(at * RATE) + t] ?? 0) * (0.5 - 0.5 * Math.cos((2 * Math.PI * t) / n)); re += v * Math.cos((2 * Math.PI * k * t) / n); im -= v * Math.sin((2 * Math.PI * k * t) / n); }
    const m = Math.hypot(re, im); num += (m * k * RATE) / n; den += m;
  }
  return num / den;
}

test("the bank holds several real keys, the big keys, and a mouse press and release, all 48 kHz mono", () => {
  const bank = loadBank();
  assert.ok(bank.key.length >= 6, "several normal key strokes");
  for (const name of ["space", "enter", "backspace", "press", "release"]) assert.ok(bank[name].length >= 1, name);
  for (const list of Object.values(bank)) for (const sample of list) assert.ok(sample.length > 0.03 * RATE && sample.length < 0.25 * RATE, "a one-shot, not a recording");
  assert.match(readFileSync(new URL("../sounds/SOURCE.md", import.meta.url), "utf8"), /CC0|public domain/i);
});

test("a key and a click are clearly different: the click is brighter and quieter", () => {
  const out = mixSamples([{ t: 0.1, kind: "key" }, { t: 0.6, kind: "click" }], 1.2);
  assert.ok(centroid(out, 0.1) < 4500, `key centroid ${centroid(out, 0.1)}`);
  assert.ok(centroid(out, 0.6) > 8000, `click centroid ${centroid(out, 0.6)}`);
  assert.ok(peakDb(out, 0.6, 0.9) < peakDb(out, 0.1, 0.3) - 2, "the mouse sits under the keys");
});

test("a click is a press and, about a tenth of a second later, a quieter release", () => {
  const out = mixSamples([{ t: 0.2, kind: "click" }], 0.8);
  assert.ok(peakDb(out, 0.19, 0.24) > -32, "press");
  assert.ok(peakDb(out, 0.26, 0.32) < peakDb(out, 0.19, 0.24) - 1, "quieter release");
  assert.ok(peakDb(out, 0.27, 0.33) > -45, "the release is heard");
});

test("Space and Enter sound bigger and darker than a letter", () => {
  const letters = [0, 1, 2, 3].map((i) => centroid(mixSamples([{ t: 0.1, kind: "key" }], 0.4, i + 1), 0.1));
  const space = [0, 1, 2, 3].map((i) => centroid(mixSamples([{ t: 0.1, kind: "key", key: "space" }], 0.4, i + 1), 0.1));
  const mean = (list) => list.reduce((a, b) => a + b) / list.length;
  assert.ok(mean(space) < mean(letters) - 300, `space ${mean(space)} vs letters ${mean(letters)}`);
  assert.ok(LEVELS.enter > LEVELS.key && LEVELS.space > LEVELS.key);
});

test("no two strokes in a row are the same sample, and a fast run neither clips nor builds up", () => {
  const keys = Array.from({ length: 40 }, (_, i) => ({ t: 0.1 + i * 0.05, kind: "key" }));
  const out = mixSamples(keys, 2.5);
  assert.ok(peakDb(out, 0, 2.5) < -10, "headroom");
  const strokes = keys.map((key) => peakDb(out, key.t, key.t + 0.01));
  assert.ok(new Set(strokes.map((p) => p.toFixed(2))).size > 20, "every stroke differs a little");
  // A fast run is played lighter than slow typing.
  const slow = mixSamples([{ t: 0.1, kind: "key" }, { t: 0.5, kind: "key" }], 1);
  assert.ok(Math.max(...strokes.slice(1)) <= Math.max(peakDb(slow, 0.1, 0.12), peakDb(slow, 0.5, 0.52)) + 3);
});

test("the mix is a WAV the film can encode, and the same cut always sounds the same", () => {
  const sounds = [{ t: 0.1, kind: "key" }, { t: 0.3, kind: "key", key: "enter" }, { t: 0.6, kind: "click" }];
  const a = mixSounds(sounds, 1), b = mixSounds(sounds, 1);
  assert.deepEqual(a, b);
  assert.equal(readWav(a).length, RATE);
});

test("the recorder names the keys that have a sound of their own", () => {
  assert.equal(soundOfKey("Space"), "space");
  assert.equal(soundOfKey("Enter"), "enter");
  assert.equal(soundOfKey("Backspace"), "backspace");
  assert.equal(soundOfKey("KeyA"), null);
});
