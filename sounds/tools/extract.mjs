// Slice real recordings into one-shot samples for src/sound.mjs.
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
const [S, OUT] = process.argv.slice(2);
const R = 48000;
const load = (n) => { const b = readFileSync(`${S}/${n}.f32`); return Float32Array.from(new Float32Array(b.buffer, b.byteOffset, b.length / 4)); };
const env = (x) => { const e = []; for (let i = 0; i + 48 <= x.length; i += 48) { let s = 0; for (let j = 0; j < 48; j++) s += x[i + j] ** 2; e.push(Math.sqrt(s / 48)); } return e; };
function onsets(x, ratio = 8) {
  const e = env(x), floor = [...e].sort((a, b) => a - b)[Math.floor(e.length * 0.3)];
  const on = []; let last = -1e9;
  for (let i = 5; i < e.length; i++) { const before = Math.max(...e.slice(i - 5, i)); if (e[i] > floor * ratio && e[i] > before * 4 && i - last > 40) { on.push(i); last = i; } }
  return { on, e };
}
function centroid(x, at, n = 1024) {
  let num = 0, den = 0;
  for (let k = 1; k < n / 2; k++) { let re = 0, im = 0; for (let t = 0; t < n; t++) { const w = 0.5 - 0.5 * Math.cos((2 * Math.PI * t) / n); const v = (x[at + t] ?? 0) * w; re += v * Math.cos((2 * Math.PI * k * t) / n); im -= v * Math.sin((2 * Math.PI * k * t) / n); } const m = Math.hypot(re, im); num += m * (k * R) / n; den += m; }
  return num / den;
}
function slice(x, from, to, { fadeOut = 0.02 } = {}) {
  const s = x.slice(from, to); const fi = Math.round(0.001 * R), fo = Math.round(fadeOut * R);
  // one-pole high-pass at ~60 Hz takes out rumble
  let prevX = 0, prevY = 0; const a = Math.exp(-2 * Math.PI * 60 / R);
  for (let i = 0; i < s.length; i++) { const y = a * (prevY + s[i] - prevX); prevX = s[i]; prevY = y; s[i] = y; }
  for (let i = 0; i < fi && i < s.length; i++) s[i] *= i / fi;
  for (let i = 0; i < fo && i < s.length; i++) s[s.length - 1 - i] *= i / fo;
  return s;
}
const pitch = (s, f) => { const o = new Float32Array(Math.floor(s.length / f)); for (let i = 0; i < o.length; i++) { const p = i * f, j = Math.floor(p), t = p - j; o[i] = (s[j] ?? 0) * (1 - t) + (s[j + 1] ?? 0) * t; } return o; };
const peakNorm = (s, db = -3) => { const p = Math.max(...s.map(Math.abs)); const g = 10 ** (db / 20) / p; return s.map((v) => v * g); };
function wav(file, s) {
  const d = Buffer.alloc(44 + s.length * 2);
  d.write("RIFF", 0); d.writeUInt32LE(36 + s.length * 2, 4); d.write("WAVEfmt ", 8); d.writeUInt32LE(16, 16); d.writeUInt16LE(1, 20); d.writeUInt16LE(1, 22);
  d.writeUInt32LE(R, 24); d.writeUInt32LE(R * 2, 28); d.writeUInt16LE(2, 32); d.writeUInt16LE(16, 34); d.write("data", 36); d.writeUInt32LE(s.length * 2, 40);
  for (let i = 0; i < s.length; i++) d.writeInt16LE(Math.round(Math.max(-1, Math.min(1, s[i])) * 32767), 44 + i * 2);
  writeFileSync(`${OUT}/${file}`, d);
}
mkdirSync(OUT, { recursive: true });
const db = (v) => 20 * Math.log10(v + 1e-9);

// Keys: the hunt-and-peck recording, where every stroke stands alone.
const keys = load("Typing_hunt_and_peck"); const k = onsets(keys);
const cands = k.on.map((i, n) => {
  const prev = n ? i - k.on[n - 1] : 1e9, next = (k.on[n + 1] ?? k.e.length) - i;
  const pk = Math.max(...k.e.slice(i, i + 20)); let tail = 0; while (k.e[i + tail] > pk / 10 && tail < 300) tail++;
  return { t: i / 1000, i, prev, next, peak: db(pk), tail, c: centroid(keys, i * 48) };
}).filter((c) => c.prev >= 110 && c.next >= 70 && c.peak > -32 && c.peak < -18);
cands.sort((a, b) => a.c - b.c);
for (const c of cands) console.log(`t=${c.t.toFixed(3)} peak=${c.peak.toFixed(1)} tail=${c.tail} next=${c.next} centroid=${c.c.toFixed(0)}`);
const take = (c, ms = 110) => slice(keys, c.i * 48 - 72, c.i * 48 + Math.min(ms, c.next - 3) * 48);
// The darkest, longest strokes become the space bar and Enter; the brightest are left out (they read as clicks).
const byDark = [...cands];
const space = byDark.filter((c) => c.tail >= 12).slice(0, 2), used = new Set(space);
const enter = byDark.filter((c) => !used.has(c) && c.tail >= 10).slice(0, 2); enter.forEach((c) => used.add(c));
const middle = cands.filter((c) => !used.has(c)).slice(0, Math.floor(cands.length * 0.8));
const back = middle.slice(0, 1); back.forEach((c) => used.add(c));
const normal = middle.filter((c) => !used.has(c));
const step = Math.max(1, Math.floor(normal.length / 10)); const pick = normal.filter((_, i) => i % step === 0).slice(0, 10);
const manifest = { keys: [], space: [], enter: [], backspace: [], press: [], release: [] };
pick.forEach((c, n) => { const f = `key-${String(n + 1).padStart(2, "0")}.wav`; wav(f, peakNorm(take(c))); manifest.keys.push({ file: f, from: c.t }); });
space.forEach((c, n) => { const f = `space-${n + 1}.wav`; wav(f, peakNorm(pitch(take(c, 140), 0.86))); manifest.space.push({ file: f, from: c.t, pitch: 0.86 }); });
enter.forEach((c, n) => { const f = `enter-${n + 1}.wav`; wav(f, peakNorm(pitch(take(c, 140), 0.92))); manifest.enter.push({ file: f, from: c.t, pitch: 0.92 }); });
back.forEach((c, n) => { const f = `backspace-${n + 1}.wav`; wav(f, peakNorm(pitch(take(c), 0.96))); manifest.backspace.push({ file: f, from: c.t, pitch: 0.96 }); });

// Mouse: a micro-switch press and its release, from a single and a double click.
for (const name of ["Computer_mouse_single_click", "Computer_mouse_double_click"]) {
  const x = load(name), m = onsets(x, 6);
  for (let n = 0; n + 1 < m.on.length; n += 2) {
    const p = m.on[n] * 48, r = m.on[n + 1] * 48;
    const id = manifest.press.length + 1;
    wav(`click-press-${id}.wav`, peakNorm(slice(x, p - 48, p + 40 * 48, { fadeOut: 0.015 }))); manifest.press.push({ file: `click-press-${id}.wav`, source: name, from: p / R });
    wav(`click-release-${id}.wav`, peakNorm(slice(x, r - 48, r + 40 * 48, { fadeOut: 0.015 }))); manifest.release.push({ file: `click-release-${id}.wav`, source: name, from: r / R, after: (r - p) / R });
  }
}
writeFileSync(`${OUT}/manifest.json`, JSON.stringify(manifest, null, 1));
console.log(JSON.stringify(manifest));
