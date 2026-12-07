import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { analyzeAudio, buildBeatGrid, computeFrameEnvelopes, prepareSoundtrack } from "../src/audio-beats.mjs";
import { filmOptions } from "../src/film.mjs";
import { planThemeCues } from "../src/montage.mjs";
import { loadScreenplay } from "../src/screenplay.mjs";
import { wavBytes } from "../src/sound.mjs";
import { THEME_ORDER, themeMeta } from "../src/themes.mjs";

const actions = {
  say: { summary: "", args: { value: { type: "text", required: true } }, run: () => {} },
};
const app = { defaultVault: "demo-notes" };

async function load(yaml) {
  const root = await mkdtemp(path.join(os.tmpdir(), "demo-studio-sp-"));
  const dir = path.join(root, "demo");
  await mkdir(dir);
  await writeFile(path.join(dir, "screenplay.yaml"), yaml);
  try {
    return await loadScreenplay(path.join(dir, "screenplay.yaml"), { actions, app, omakaseRoot: "/app" });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test("buildBeatGrid generates frame-snapped beats between drop and silence", () => {
  const grid = buildBeatGrid({ duration: 14.5, fps: 30, bpm: 180, drop: 3.633, silenceAt: 13.0 });
  assert.equal(grid.fps, 30);
  assert.equal(grid.totalFrames, 435);
  assert.equal(grid.dropFrame, 109);
  assert.equal(grid.silenceFrame, 390);
  assert.equal(grid.beatSec, 0.3333);
  assert.ok(grid.beats.length >= 28);
  assert.equal(grid.beats[0].frame, 109);
  assert.equal(grid.beats[0].isBigHit, true);
  assert.equal(grid.beats[1].isBigHit, false);
  assert.equal(grid.beats[4].isBigHit, true);
  assert.ok(grid.beats.every((b) => b.frame >= 109 && b.frame < 390));
});

test("computeFrameEnvelopes normalizes per-frame RMS to [0, 1]", () => {
  const sampleRate = 1000;
  const fps = 10;
  const totalFrames = 10;
  const samples = new Float32Array(sampleRate);
  // Frame 2 (200..300) at amplitude 0.25, frame 5 (500..600) at amplitude 0.5
  for (let i = 200; i < 300; i++) samples[i] = 0.25;
  for (let i = 500; i < 600; i++) samples[i] = 0.5;
  const env = computeFrameEnvelopes(samples, { sampleRate, fps, totalFrames });
  assert.equal(env.length, 10);
  assert.equal(env[0], 0);
  assert.equal(env[2], 0.5);
  assert.equal(env[5], 1);
  assert.equal(env[9], 0);
});

test("prepareSoundtrack trims, cuts to silence, adds end click, and analyzeAudio captures bass + silence", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "demo-audio-test-"));
  try {
    // Generate 4 seconds of 90 Hz bass tone at 48 kHz
    const rate = 48_000;
    const raw = new Float32Array(rate * 4);
    for (let i = 0; i < raw.length; i++) raw[i] = 0.5 * Math.sin((2 * Math.PI * 90 * i) / rate);
    const src = path.join(dir, "tone.wav");
    const dest = path.join(dir, "out.m4a");
    await writeFile(src, wavBytes(raw));

    await prepareSoundtrack({
      source: src,
      dest,
      from: 0.5,
      duration: 3.0,
      silenceAt: 2.0,
      endClick: 0.2,
      loudnorm: false,
    });

    const data = analyzeAudio({ file: dest, duration: 3.0, fps: 30, drop: 0.5, silenceAt: 2.0 });
    assert.equal(data.totalFrames, 90);
    assert.equal(data.rms.length, 90);
    assert.equal(data.bass.length, 90);
    assert.equal(data.dropFrame, 15);
    assert.equal(data.silenceFrame, 60);
    // Strong bass energy during the tone (frame 30 = 1.0s)
    assert.ok(data.bass[30] > 0.5, `expected strong bass at frame 30, got ${data.bass[30]}`);
    // Silence after 2.0s (frame 75 = 2.5s, well after click at 2.2s)
    assert.ok(data.rms[75] < 0.02, `expected silence at frame 75, got ${data.rms[75]}`);
    // End click around 2.2s (frames 65..69)
    const clickWindow = data.rms.slice(64, 71);
    assert.ok(Math.max(...clickWindow) > 0.05, `expected click spike after silence, got ${clickWindow}`);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("planThemeCues covers [0, totalFrames) contiguously across intro, drop, and outro", () => {
  const beatGrid = buildBeatGrid({ duration: 14.5, fps: 30, bpm: 180, drop: 3.633, silenceAt: 13.0 });
  const cues = planThemeCues({
    themeDrop: { intro: "daylight", sequence: "all", cadence: 1, outro: "daylight" },
    duration: 14.5,
    fps: 30,
    beatGrid,
  });

  assert.equal(cues[0].phase, "intro");
  assert.equal(cues[0].theme, "daylight");
  assert.equal(cues[0].startFrame, 0);
  assert.equal(cues[0].endFrame, 109);

  assert.equal(cues.at(-1).phase, "outro");
  assert.equal(cues.at(-1).theme, "daylight");
  assert.equal(cues.at(-1).startFrame, 390);
  assert.equal(cues.at(-1).endFrame, 435);

  // Contiguous coverage with zero gaps or overlaps
  for (let i = 1; i < cues.length; i++) {
    assert.equal(cues[i].startFrame, cues[i - 1].endFrame);
  }
  const dropCues = cues.filter((c) => c.phase === "drop");
  assert.equal(dropCues[0].theme, THEME_ORDER[0]);
  assert.equal(dropCues[1].theme, THEME_ORDER[1]);
  assert.equal(dropCues[0].label, themeMeta(THEME_ORDER[0]).label);

  // Custom sequence + cadence: 2 beats per cut
  const custom = planThemeCues({
    themeDrop: { intro: "lumon", sequence: ["retro-82", "osaka-jade"], cadence: 2, outro: "matte-black" },
    duration: 14.5,
    fps: 30,
    beatGrid,
  });
  const customDrops = custom.filter((c) => c.phase === "drop");
  assert.equal(customDrops[0].theme, "retro-82");
  assert.equal(customDrops[1].theme, "osaka-jade");
  assert.equal(customDrops[0].endFrame - customDrops[0].startFrame, 20);
  assert.equal(custom.at(-1).theme, "matte-black");
});

test("screenplay validates studio stage, mascot, music, and theme_drop configs", async () => {
  const play = await load(`
film:
  stage: studio
  mascot: sushi
  fps: 30
  music:
    track: out/audio/the-rebel-path.mp3
    from: 106.5s
    duration: 14.5s
    drop: 3.633s
    bpm: 180
    silence_at: 13s
    end_click: true
    volume: 0.9
  theme_drop:
    intro: daylight
    sequence: all
    cadence: 1
    outro: daylight
    source: films
scenes:
  - name: a
    steps: [{ say: hi }]
`);

  assert.equal(play.film.stage, "studio");
  assert.equal(play.film.mascot, "sushi");
  assert.equal(play.film.fps, 30);
  assert.equal(play.film.music.from, 106.5);
  assert.equal(play.film.music.duration, 14.5);
  assert.equal(play.film.music.drop, 3.633);
  assert.equal(play.film.music.bpm, 180);
  assert.equal(play.film.music.silence_at, 13);
  assert.equal(play.film.music.end_click, true);
  assert.deepEqual(play.film.theme_drop, {
    intro: "daylight",
    sequence: "all",
    cadence: 1,
    outro: "daylight",
    source: "films",
  });

  // Studio defaults intro/outro to none; full defaults to logo/fade
  const studioOpts = filmOptions(play.film);
  assert.equal(studioOpts.stage, "studio");
  assert.equal(studioOpts.logo, 0);
  assert.equal(studioOpts.outro, false);
  const fullOpts = filmOptions({});
  assert.equal(fullOpts.stage, undefined);
  assert.equal(fullOpts.logo, 2.6);
  assert.equal(fullOpts.outro, true);

  // Reject invalid studio configs
  const bad = async (yaml, pattern) => assert.rejects(load(yaml), pattern);
  await bad("film: { stage: cinema }\nscenes: [{ name: a, steps: [{ say: hi }] }]\n", /film\.stage must be full or studio/);
  await bad("film: { mascot: cat }\nscenes: [{ name: a, steps: [{ say: hi }] }]\n", /film\.mascot must be none or sushi/);
  await bad("film: { music: { bpm: 120 } }\nscenes: [{ name: a, steps: [{ say: hi }] }]\n", /film\.music\.track/);
  await bad("film: { music: { track: a.mp3, from: 10s, to: 5s } }\nscenes: [{ name: a, steps: [{ say: hi }] }]\n", /greater than film\.music\.from/);
  await bad("film: { music: { track: a.mp3, to: 10s, duration: 5s } }\nscenes: [{ name: a, steps: [{ say: hi }] }]\n", /both "to" and "duration"/);
  await bad("film: { music: { track: a.mp3, bpm: 999 } }\nscenes: [{ name: a, steps: [{ say: hi }] }]\n", /film\.music\.bpm/);
  await bad("film: { theme_drop: { cadence: 0 } }\nscenes: [{ name: a, steps: [{ say: hi }] }]\n", /film\.theme_drop\.cadence/);
  await bad("film: { theme_drop: { sequence: [] } }\nscenes: [{ name: a, steps: [{ say: hi }] }]\n", /film\.theme_drop\.sequence/);
});
