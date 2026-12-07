// Key and click sounds, mixed into one track for the film from real
// recordings in sounds/ (public domain and CC0; see sounds/SOURCE.md).
// Each normal key draws one of several strokes at random, never the same one
// twice running, with a little change of pitch and level, as no two strokes
// under a hand sound alike. Space, Enter and Backspace have their own, larger
// sounds. A click is a mouse button's press and, a moment later, its release,
// quieter than the keys.
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const RATE = 48_000;
const BANK_DIR = fileURLToPath(new URL("../sounds/", import.meta.url));

// Peak levels in the mixed track, in dBFS, before the film's sfx volume (0.5, about -6 dB).
// The keys sit well under music at its usual level; the mouse sits under the keys.
export const LEVELS = { key: -19, space: -18, enter: -17, backspace: -19, press: -24, release: -28 };
// A fast run is played with a lighter touch.
const FAST = 0.09, LIGHTER = -2.5;

// Seeded, so the same cut always sounds the same.
function noise(seed) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** A mono 16-bit 48 kHz WAV as samples scaled to a peak of 1. */
export function readWav(bytes) {
  if (bytes.toString("ascii", 0, 4) !== "RIFF" || bytes.toString("ascii", 8, 12) !== "WAVE") throw new Error("not a WAV file");
  let at = 12, format = null, data = null;
  while (at + 8 <= bytes.length) {
    const id = bytes.toString("ascii", at, at + 4), size = bytes.readUInt32LE(at + 4);
    if (id === "fmt ") format = { channels: bytes.readUInt16LE(at + 10), rate: bytes.readUInt32LE(at + 12), bits: bytes.readUInt16LE(at + 22) };
    if (id === "data") data = bytes.subarray(at + 8, at + 8 + size);
    at += 8 + size + (size & 1);
  }
  if (!format || !data || format.channels !== 1 || format.rate !== RATE || format.bits !== 16) throw new Error("sounds must be mono 16-bit 48 kHz WAV");
  const samples = new Float32Array(data.length / 2);
  let peak = 0;
  for (let i = 0; i < samples.length; i++) { samples[i] = data.readInt16LE(i * 2) / 32768; peak = Math.max(peak, Math.abs(samples[i])); }
  return samples.map((v) => v / (peak || 1));
}

let cached = null;
/** The sample bank: { key, space, enter, backspace, press, release }, each a list of sounds. */
export function loadBank(dir = BANK_DIR) {
  if (cached && dir === BANK_DIR) return cached;
  const files = readdirSync(dir).filter((file) => file.endsWith(".wav")).sort();
  const group = (prefix) => files.filter((file) => file.startsWith(prefix)).map((file) => readWav(readFileSync(dir + file)));
  const bank = { key: group("key-"), space: group("space-"), enter: group("enter-"), backspace: group("backspace-"), press: group("click-press-"), release: group("click-release-") };
  for (const [name, list] of Object.entries(bank)) if (!list.length) throw new Error(`sounds/: no ${name} samples`);
  if (dir === BANK_DIR) cached = bank;
  return bank;
}

/** Add `sample` at `at` seconds, `rate` times as fast (a touch higher or lower), at `gain`. */
function place(out, sample, at, gain, rate = 1) {
  const start = Math.round(at * RATE), length = Math.floor(sample.length / rate);
  for (let i = 0; i < length && start + i < out.length; i++) {
    if (start + i < 0) continue;
    const p = i * rate, j = Math.floor(p), f = p - j;
    out[start + i] += ((sample[j] ?? 0) * (1 - f) + (sample[j + 1] ?? 0) * f) * gain;
  }
}

const db = (value) => 10 ** (value / 20);

/** The sounds of a film as samples. `sounds` is [{ t, kind: "key" | "click", key? }] in film time. */
export function mixSamples(sounds, duration, seed = 7, bank = loadBank()) {
  const out = new Float32Array(Math.ceil(duration * RATE));
  const random = noise(seed);
  const last = {};
  // Draw a variant at random, but not the one just played.
  const pick = (name) => {
    const list = bank[name];
    let index = Math.floor(random() * list.length);
    if (list.length > 1 && index === last[name]) index = (index + 1 + Math.floor(random() * (list.length - 1))) % list.length;
    last[name] = index;
    return list[index];
  };
  let previousKey = -Infinity;
  for (const sound of [...sounds].sort((a, b) => a.t - b.t)) {
    const spread = (dB) => db((random() * 2 - 1) * dB);
    if (sound.kind === "click") {
      place(out, pick("press"), sound.t, db(LEVELS.press) * spread(1.5), 0.98 + random() * 0.04);
      // A finger lets go of the button about a tenth of a second later.
      place(out, pick("release"), sound.t + 0.075 + random() * 0.045, db(LEVELS.release) * spread(1.5), 0.98 + random() * 0.04);
      continue;
    }
    const name = ["space", "enter", "backspace"].includes(sound.key) ? sound.key : "key";
    const light = sound.t - previousKey < FAST ? db(LIGHTER) : 1;
    previousKey = sound.t;
    place(out, pick(name), sound.t, db(LEVELS[name]) * spread(2) * light, 0.96 + random() * 0.08);
  }
  return out;
}

/** Samples as mono 16-bit WAV bytes. */
export function wavBytes(samples) {
  const data = Buffer.alloc(44 + samples.length * 2);
  data.write("RIFF", 0); data.writeUInt32LE(36 + samples.length * 2, 4); data.write("WAVEfmt ", 8);
  data.writeUInt32LE(16, 16); data.writeUInt16LE(1, 20); data.writeUInt16LE(1, 22);
  data.writeUInt32LE(RATE, 24); data.writeUInt32LE(RATE * 2, 28); data.writeUInt16LE(2, 32); data.writeUInt16LE(16, 34);
  data.write("data", 36); data.writeUInt32LE(samples.length * 2, 40);
  for (let i = 0; i < samples.length; i++) data.writeInt16LE(Math.round(Math.max(-1, Math.min(1, samples[i])) * 32767), 44 + i * 2);
  return data;
}

/** The sounds of a film as mono 16-bit WAV bytes. `sounds` is [{ t, kind, key? }] in film time. */
export function mixSounds(sounds, duration, seed = 7) {
  return wavBytes(mixSamples(sounds, duration, seed));
}
