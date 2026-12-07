// Audio beat grid, per-frame RMS/bass envelope extraction, and soundtrack preparation.
// Uses only Node.js built-ins and ffmpeg (no heavy external audio libraries).
import { spawnSync } from "node:child_process";
import { rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { loadBank, wavBytes } from "./sound.mjs";

const round4 = (n) => Number(n.toFixed(4));

/**
 * Build a deterministic frame-snapped beat grid from BPM, drop time, and optional silence cutoff.
 */
export function buildBeatGrid({ duration, fps = 30, bpm = null, drop = 0, offset = 0, silenceAt = null }) {
  if (!(duration > 0)) throw new Error("buildBeatGrid requires a positive duration");
  if (!(fps > 0)) throw new Error("buildBeatGrid requires a positive fps");
  const totalFrames = Math.max(1, Math.round(duration * fps));
  const dropTime = Math.min(duration, Math.max(0, drop ?? 0));
  const dropFrame = Math.min(totalFrames, Math.round(dropTime * fps));
  const silenceTime = silenceAt != null ? Math.min(duration, Math.max(0, silenceAt)) : null;
  const silenceFrame = silenceTime != null ? Math.min(totalFrames, Math.round(silenceTime * fps)) : totalFrames;

  const beats = [];
  let beatSec = null;
  if (bpm && bpm > 0) {
    beatSec = 60 / bpm;
    const endTime = silenceTime ?? duration;
    let anchor = dropTime + (offset ?? 0);
    while (anchor < dropTime - 1e-6) anchor += beatSec;
    for (let i = 0; ; i++) {
      const t = anchor + i * beatSec;
      if (t >= endTime - 1e-6) break;
      const frame = Math.round(t * fps);
      if (frame >= silenceFrame) break;
      beats.push({
        index: i,
        t: round4(t),
        frame,
        bar: Math.floor(i / 4),
        beatInBar: i % 4,
        isBigHit: i === 0 || i % 4 === 0,
      });
    }
  }

  return {
    bpm: bpm && bpm > 0 ? bpm : null,
    beatSec: beatSec ? round4(beatSec) : null,
    drop: round4(dropTime),
    dropFrame,
    silenceAt: silenceTime != null ? round4(silenceTime) : null,
    silenceFrame,
    fps,
    duration: round4(duration),
    totalFrames,
    beats,
  };
}

/**
 * Compute a peak-normalized per-frame RMS envelope from mono Float32 PCM samples.
 */
export function computeFrameEnvelopes(samples, { sampleRate, fps = 30, totalFrames }) {
  const raw = new Float64Array(totalFrames);
  let peak = 0;
  for (let f = 0; f < totalFrames; f++) {
    const start = Math.floor((f / fps) * sampleRate);
    const end = Math.min(samples.length, Math.max(start + 1, Math.floor(((f + 1) / fps) * sampleRate)));
    if (start >= samples.length) {
      raw[f] = 0;
      continue;
    }
    let sumSq = 0;
    const count = end - start;
    for (let i = start; i < end; i++) {
      const v = samples[i];
      sumSq += v * v;
    }
    const rms = count > 0 ? Math.sqrt(sumSq / count) : 0;
    raw[f] = rms;
    if (rms > peak) peak = rms;
  }
  const out = new Array(totalFrames);
  const norm = peak > 0 ? 1 / peak : 0;
  for (let f = 0; f < totalFrames; f++) out[f] = round4(raw[f] * norm);
  return out;
}

/** Decode an audio file to mono Float32Array via ffmpeg, with an optional audio filter. */
function decodePcmFloat(file, { sampleRate = 22050, filter = null, duration = null } = {}) {
  const args = ["-v", "error", "-i", file];
  if (duration != null) args.push("-t", String(duration + 0.5));
  if (filter) args.push("-af", filter);
  args.push("-ac", "1", "-ar", String(sampleRate), "-f", "f32le", "-");
  // Allocate generous maxBuffer (~4 bytes/sample * 22050 * 600s = ~53 MB).
  const res = spawnSync("ffmpeg", args, { maxBuffer: 64 * 1024 * 1024 });
  if (res.status !== 0) {
    const err = res.stderr?.toString("utf8").trim() || "ffmpeg failed";
    throw new Error(`could not analyze audio from ${file}: ${err}`);
  }
  const buf = res.stdout;
  const count = Math.floor(buf.byteLength / 4);
  const samples = new Float32Array(count);
  for (let i = 0; i < count; i++) samples[i] = buf.readFloatLE(i * 4);
  return samples;
}

/**
 * Extract per-frame full-band RMS and low-pass bass (<180 Hz) envelopes from an audio file.
 */
export function analyzeAudio({ file, duration, fps = 30, sampleRate = 22050, drop = 0, silenceAt = null }) {
  const totalFrames = Math.max(1, Math.round(duration * fps));
  const fullSamples = decodePcmFloat(file, { sampleRate, duration });
  const bassSamples = decodePcmFloat(file, { sampleRate, filter: "lowpass=f=180", duration });
  const rms = computeFrameEnvelopes(fullSamples, { sampleRate, fps, totalFrames });
  const bass = computeFrameEnvelopes(bassSamples, { sampleRate, fps, totalFrames });
  const dropFrame = Math.min(totalFrames, Math.round(Math.max(0, drop ?? 0) * fps));
  const silenceFrame = silenceAt != null ? Math.min(totalFrames, Math.round(Math.max(0, silenceAt) * fps)) : totalFrames;
  return {
    fps,
    duration: round4(duration),
    totalFrames,
    dropFrame,
    silenceFrame,
    rms,
    bass,
  };
}

/** Build a crisp single UI click WAV at `at` seconds for post-silence punctuation. */
function buildEndClickWav(duration, at) {
  const rate = 48_000;
  const bank = loadBank();
  const press = bank.press[0];
  const release = bank.release[0];
  const out = new Float32Array(Math.ceil(duration * rate));
  const place = (sample, time, gain) => {
    const start = Math.round(time * rate);
    for (let i = 0; i < sample.length && start + i < out.length; i++) {
      if (start + i >= 0) out[start + i] += sample[i] * gain;
    }
  };
  // Crisp, clearly audible UI click in silence (~ -8 dBFS peak).
  place(press, at, 0.4);
  place(release, at + 0.085, 0.24);
  return wavBytes(out);
}

/**
 * Prepare a trimmed, normalized soundtrack with optional hard cut to silence and ending UI click.
 */
export async function prepareSoundtrack({
  source,
  dest,
  from = 0,
  duration,
  silenceAt = null,
  endClick = false,
  loudnorm = true,
}) {
  if (!(duration > 0)) throw new Error("prepareSoundtrack requires a positive duration");
  const filters = [];
  if (loudnorm) filters.push("loudnorm=I=-16:TP=-1.5:LRA=11");
  if (silenceAt != null && silenceAt < duration) {
    const cut = Math.max(0, silenceAt);
    const fadeStart = Math.max(0, cut - 0.015);
    const fadeDur = Math.min(0.015, cut);
    filters.push(`atrim=0:${cut.toFixed(4)}`);
    if (fadeDur > 0.001) filters.push(`afade=t=out:st=${fadeStart.toFixed(4)}:d=${fadeDur.toFixed(4)}`);
    filters.push(`apad=whole_dur=${duration.toFixed(4)}`);
    filters.push(`atrim=0:${duration.toFixed(4)}`);
  } else {
    filters.push(`apad=whole_dur=${duration.toFixed(4)}`);
    filters.push(`atrim=0:${duration.toFixed(4)}`);
  }

  const codecArgs = dest.endsWith(".wav")
    ? ["-ar", "48000", "-ac", "1", "-c:a", "pcm_s16le"]
    : dest.endsWith(".mp3")
      ? ["-ar", "48000", "-c:a", "libmp3lame", "-b:a", "192k"]
      : ["-ar", "48000", "-c:a", "aac", "-b:a", "192k"];

  const hasClick = Boolean(endClick) && silenceAt != null && silenceAt < duration;
  let clickWav = null;
  try {
    const args = ["-v", "error", "-y"];
    if (from > 0) args.push("-ss", String(from));
    args.push("-i", source);
    if (hasClick) {
      const delay = typeof endClick === "number" ? endClick : 0.18;
      const clickAt = Math.min(duration - 0.05, silenceAt + delay);
      clickWav = path.join(path.dirname(dest), `.end-click-${process.pid}.wav`);
      await writeFile(clickWav, buildEndClickWav(duration, clickAt));
      args.push("-i", clickWav);
      args.push(
        "-filter_complex",
        `[0:a]${filters.join(",")}[m];[m][1:a]amix=inputs=2:duration=first:normalize=0[a]`,
        "-map",
        "[a]",
      );
    } else {
      args.push("-t", String(duration + 1), "-af", filters.join(","));
    }
    args.push(...codecArgs, dest);
    const res = spawnSync("ffmpeg", args, { stdio: "pipe", encoding: "utf8" });
    if (res.status !== 0) {
      throw new Error(`could not prepare soundtrack from ${source}: ${res.stderr?.trim() || "ffmpeg failed"}`);
    }
  } finally {
    if (clickWav) await rm(clickWav, { force: true }).catch(() => {});
  }
}
