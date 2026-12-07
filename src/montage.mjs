// Multi-theme beat splicer: plans beat-locked theme cues and splices pixel-aligned
// theme variants (from out/<name>/films/ or LUT-recoloured takes) into one composite video.
import { spawnSync } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { mkdir, readdir } from "node:fs/promises";
import path from "node:path";
import { BASE_THEME, ensureLuts, recolourTake, THEME_ORDER, themeMeta } from "./themes.mjs";

const round4 = (n) => Number(n.toFixed(4));

/**
 * Plan frame-accurate theme cues across intro, beat-locked drop, and outro phases.
 */
export function planThemeCues({ themeDrop = {}, duration, fps = 30, beatGrid = null, availableThemes = null }) {
  if (!(duration > 0)) throw new Error("planThemeCues requires a positive duration");
  if (!(fps > 0)) throw new Error("planThemeCues requires a positive fps");
  const totalFrames = Math.max(1, Math.round(duration * fps));
  const dropFrame = beatGrid ? Math.min(totalFrames, Math.max(0, beatGrid.dropFrame)) : 0;
  const silenceFrame = beatGrid ? Math.min(totalFrames, Math.max(dropFrame, beatGrid.silenceFrame)) : totalFrames;

  const defaultOrder = availableThemes?.length
    ? [...THEME_ORDER.filter((t) => availableThemes.includes(t)), ...availableThemes.filter((t) => !THEME_ORDER.includes(t))]
    : THEME_ORDER;

  const introSlug = themeDrop.intro ?? defaultOrder[0] ?? "daylight";
  const outroSlug = themeDrop.outro ?? introSlug;
  const sequence =
    themeDrop.sequence === "all" || !themeDrop.sequence
      ? defaultOrder
      : Array.isArray(themeDrop.sequence) && themeDrop.sequence.length
        ? themeDrop.sequence
        : defaultOrder;
  const cadence = themeDrop.cadence ?? 1;
  if (!(cadence > 0)) throw new Error("theme_drop.cadence must be a positive number");

  const makeCue = (slug, startFrame, endFrame, phase) => {
    const meta = themeMeta(slug);
    return {
      t: round4(startFrame / fps),
      end: round4(endFrame / fps),
      startFrame,
      endFrame,
      theme: meta.slug,
      slug: meta.slug,
      label: meta.label,
      accent: meta.accent,
      bg: meta.bg,
      phase,
    };
  };

  const cues = [];
  if (dropFrame > 0) {
    cues.push(makeCue(introSlug, 0, dropFrame, "intro"));
  }

  if (silenceFrame > dropFrame) {
    const stepSec = beatGrid?.beatSec ? beatGrid.beatSec * cadence : cadence;
    const anchor = beatGrid?.beats?.[0]?.t ?? beatGrid?.drop ?? dropFrame / fps;
    let cursor = dropFrame;
    for (let i = 0; cursor < silenceFrame; i++) {
      const nextTime = anchor + (i + 1) * stepSec;
      const nextFrame = Math.min(silenceFrame, Math.max(cursor + 1, Math.round(nextTime * fps)));
      const slug = sequence[i % sequence.length];
      cues.push(makeCue(slug, cursor, nextFrame, "drop"));
      cursor = nextFrame;
    }
  }

  if (silenceFrame < totalFrames) {
    cues.push(makeCue(outroSlug, silenceFrame, totalFrames, "outro"));
  }

  return cues;
}

/** Discover pre-rendered theme videos in `out/<name>/films/`. */
export async function discoverFilmThemes(filmsDir, slug = null) {
  const map = new Map();
  if (!existsSync(filmsDir)) return map;
  const files = (await readdir(filmsDir)).filter((f) => f.endsWith(".mp4")).sort();
  for (const file of files) {
    if (slug && file.endsWith(`-${slug}.mp4`)) {
      const theme = file.slice(0, -(slug.length + 5));
      if (theme) map.set(theme, path.join(filmsDir, file));
    }
  }
  if (!map.size) {
    for (const file of files) {
      const match = THEME_ORDER.find((theme) => file.startsWith(`${theme}-`));
      if (match && !map.has(match)) map.set(match, path.join(filmsDir, file));
    }
  }
  return map;
}

/** Probe a video file's width and height. */
function probeSize(file) {
  const out = spawnSync(
    "ffprobe",
    ["-v", "error", "-select_streams", "v:0", "-show_entries", "stream=width,height", "-of", "csv=p=0", file],
    { encoding: "utf8" },
  ).stdout.trim();
  const [width, height] = out.split(",").map(Number);
  if (!width || !height) throw new Error(`could not probe video dimensions of ${file}`);
  return { width, height };
}

/** Assemble edited `film.pieces` from a raw take into one film-time base video for LUT recolouring. */
function assembleBaseVideo({ source, pieces, outFile, fps, width, height }) {
  const parts = [];
  const concatInputs = [];
  pieces.forEach((piece, i) => {
    const rate = piece.rate ?? 1;
    parts.push(`[0:v]trim=start=${piece.a.toFixed(4)}:end=${piece.b.toFixed(4)},setpts=(PTS-STARTPTS)/${rate}[p${i}]`);
    concatInputs.push(`[p${i}]`);
  });
  const graph = `${parts.join(";")};${concatInputs.join("")}concat=n=${pieces.length}:v=1:a=0,fps=${fps},scale=${width}:${height}:flags=lanczos,setsar=1[v]`;
  const res = spawnSync(
    "ffmpeg",
    ["-v", "error", "-y", "-i", source, "-filter_complex", graph, "-map", "[v]", "-c:v", "libx264", "-preset", "veryfast", "-crf", "14", "-pix_fmt", "yuv420p", "-g", String(fps), "-an", outFile],
    { stdio: "pipe", encoding: "utf8" },
  );
  if (res.status !== 0) throw new Error(`could not assemble base video for theme montage: ${res.stderr?.trim() || "ffmpeg failed"}`);
}

/**
 * Resolve every theme needed by `cues` to a pixel-aligned MP4 video file, preferring
 * existing renders in `out/<name>/films/` and falling back to LUT recolouring.
 */
export async function resolveThemeSources({
  cues,
  outDir,
  slug = null,
  take,
  pieces,
  sourceVideo,
  sourceMode = "auto",
  lutsDir,
  refsDir,
  fps = 30,
  width = 1440,
  height = 856,
}) {
  const needed = [...new Set(cues.map((c) => c.theme))];
  const sources = sourceMode === "luts" ? new Map() : await discoverFilmThemes(path.join(outDir, "films"), slug);
  const missing = needed.filter((theme) => !sources.has(theme));
  if (!missing.length) return sources;

  if (sourceMode === "films") {
    throw new Error(`theme_drop.source is "films", but missing rendered theme(s) in ${path.join(outDir, "films")}: ${missing.join(", ")}`);
  }

  // Fallback: LUT-recolour an assembled film-time copy of the take into out/<name>/themes-cache/.
  const cacheDir = path.join(outDir, "themes-cache");
  await mkdir(cacheDir, { recursive: true });
  const baseFile = path.join(cacheDir, `_base-${width}x${height}-${fps}fps.mp4`);
  const sourceMtime = statSync(sourceVideo).mtimeMs;
  if (!existsSync(baseFile) || statSync(baseFile).mtimeMs < sourceMtime) {
    assembleBaseVideo({ source: sourceVideo, pieces, outFile: baseFile, fps, width, height });
  }

  const nonBase = missing.filter((t) => t !== BASE_THEME);
  if (nonBase.length) await ensureLuts(refsDir, lutsDir, nonBase);

  for (const theme of missing) {
    if (theme === BASE_THEME) {
      sources.set(theme, baseFile);
      continue;
    }
    const themedFile = path.join(cacheDir, `${theme}-${width}x${height}-${fps}fps.mp4`);
    if (!existsSync(themedFile) || statSync(themedFile).mtimeMs < statSync(baseFile).mtimeMs) {
      // Base video is already in film time and scaled to (width, height).
      const filmTake = { ...take, fps, beats: [], window: { width, height, scale: 1 } };
      await recolourTake({ source: baseFile, file: themedFile, theme, take: filmTake, luts: lutsDir });
    }
    sources.set(theme, themedFile);
  }
  return sources;
}

/**
 * Splice pixel-aligned theme variant MP4s onto the cue frame grid into one composite MP4.
 */
export function spliceThemeMontage({ cues, themeSources, outFile, fps = 30, width = null, height = null }) {
  if (!cues.length) throw new Error("spliceThemeMontage requires at least one theme cue");
  const uniqueThemes = [...new Set(cues.map((c) => c.theme))];
  const inputIndex = new Map();
  const inputArgs = [];
  uniqueThemes.forEach((theme, idx) => {
    const file = themeSources.get(theme);
    if (!file || !existsSync(file)) throw new Error(`missing theme video for "${theme}"`);
    inputIndex.set(theme, idx);
    inputArgs.push("-i", file);
  });

  const firstSize = width && height ? { width, height } : probeSize(themeSources.get(uniqueThemes[0]));
  const W = firstSize.width;
  const H = firstSize.height;

  // Count how many times each unique theme input is referenced so we can split cleanly.
  const counts = new Map();
  for (const cue of cues) counts.set(cue.theme, (counts.get(cue.theme) ?? 0) + 1);

  const filterParts = [];
  const used = new Map();
  uniqueThemes.forEach((theme, idx) => {
    const n = counts.get(theme);
    const norm = `[${idx}:v]fps=${fps},scale=${W}:${H}:flags=lanczos,setsar=1,tpad=stop_mode=clone:stop_duration=30`;
    if (n === 1) {
      filterParts.push(`${norm}[t${idx}_0]`);
    } else {
      const outs = Array.from({ length: n }, (_, k) => `[t${idx}_${k}]`).join("");
      filterParts.push(`${norm},split=${n}${outs}`);
    }
    used.set(theme, 0);
  });

  const segLabels = [];
  cues.forEach((cue, i) => {
    const idx = inputIndex.get(cue.theme);
    const slot = used.get(cue.theme);
    used.set(cue.theme, slot + 1);
    filterParts.push(`[t${idx}_${slot}]trim=start_frame=${cue.startFrame}:end_frame=${cue.endFrame},setpts=PTS-STARTPTS[c${i}]`);
    segLabels.push(`[c${i}]`);
  });

  filterParts.push(`${segLabels.join("")}concat=n=${cues.length}:v=1:a=0[v]`);

  const args = [
    "-v",
    "error",
    "-y",
    ...inputArgs,
    "-filter_complex",
    filterParts.join(";"),
    "-map",
    "[v]",
    "-c:v",
    "libx264",
    "-preset",
    "veryfast",
    "-crf",
    "14",
    "-pix_fmt",
    "yuv420p",
    "-g",
    String(fps),
    "-movflags",
    "+faststart",
    "-an",
    outFile,
  ];
  const res = spawnSync("ffmpeg", args, { stdio: "pipe", encoding: "utf8" });
  if (res.status !== 0) {
    throw new Error(`could not splice theme montage: ${res.stderr?.trim() || "ffmpeg failed"}`);
  }
  return { width: W, height: H, cues: cues.length, themes: uniqueThemes.length };
}
