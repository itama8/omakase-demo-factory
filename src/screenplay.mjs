// A screenplay is a YAML file of scenes, each a list of steps. A step names
// one action from the vocabulary and gives its arguments. This module reads
// a screenplay, rejects anything the vocabulary does not know, and compiles
// it into a scenario the recorder can perform.
import { readFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { parse } from "yaml";

/** "800ms", "1.2s", or a bare number of seconds, as seconds. */
export function seconds(value, what = "duration") {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  const match = typeof value === "string" && value.trim().match(/^(-?\d+(?:\.\d+)?)\s*(ms|s)$/);
  if (!match) throw new Error(`${what} must look like 800ms or 1.2s; got ${JSON.stringify(value)}`);
  return Number(match[1]) / (match[2] === "ms" ? 1000 : 1);
}

const STEP_KEYS = new Set(["id", "custom"]);

function readArgs(action, name, step, where) {
  const args = {};
  for (const [key, spec] of Object.entries(action.args)) {
    const raw = key === "value" ? step[name] : step[key];
    if (raw === undefined || raw === null) {
      if (spec.required) throw new Error(`${where}: "${name}" needs ${key === "value" ? "a value" : `"${key}"`}${spec.doc ? ` (${spec.doc})` : ""}`);
      if (spec.default !== undefined) args[key] = spec.default;
      continue;
    }
    const label = `${where}: ${key === "value" ? name : `${name}.${key}`}`;
    if (spec.type === "duration") args[key] = seconds(raw, label) * (key === "value" ? 1000 : 1);
    else if (spec.type === "number") { if (typeof raw !== "number" || !Number.isFinite(raw)) throw new Error(`${label} must be a finite number; got ${JSON.stringify(raw)}`); args[key] = raw; }
    else if (spec.type === "enum") { if (!spec.values.includes(String(raw))) throw new Error(`${label} must be one of ${spec.values.join(", ")}; got ${JSON.stringify(raw)}`); args[key] = String(raw); }
    // YAML block text ends with a line break that nobody meant to type.
    else args[key] = String(raw).replace(/\n$/, "");
  }
  for (const key of Object.keys(step)) {
    if (key !== name && !STEP_KEYS.has(key) && !(key in action.args)) throw new Error(`${where}: "${name}" has no "${key}". It takes: ${Object.keys(action.args).filter((arg) => arg !== "value").join(", ") || "nothing else"}`);
  }
  return args;
}

function compileSteps(steps, { actions, where, scene, setup, dir }) {
  if (!Array.isArray(steps)) throw new Error(`${where} must be a list of steps`);
  const seen = new Map();
  return steps.map((raw, index) => {
    const at = `${where}, step ${index + 1}`;
    // An action that needs no value can be named on its own: "- citation".
    const step = typeof raw === "string" && raw in actions ? { [raw]: null } : raw;
    if (!step || typeof step !== "object" || Array.isArray(step)) throw new Error(`${at} must be a mapping such as "- pause: 1s"`);
    const name = Object.keys(step).find((key) => key === "custom" || key in actions);
    if (!name) throw new Error(`${at}: no known action in {${Object.keys(step).join(", ")}}. Known: ${Object.keys(actions).join(", ")}, custom`);
    const other = Object.keys(step).find((key) => key !== name && (key === "custom" || key in actions) && !(name !== "custom" && key in actions[name].args));
    if (other) throw new Error(`${at} names two actions, "${name}" and "${other}". Use one step for each.`);
    // A step is addressed as scene/id. The id defaults to the action's name,
    // numbered when a scene uses the same action more than once.
    const base = step.id ?? name;
    const count = (seen.get(base) ?? 0) + 1;
    seen.set(base, count);
    if (step.id && count > 1) throw new Error(`${at}: id "${step.id}" is used twice in ${scene ?? "setup"}`);
    const id = `${scene ? `${scene}/` : ""}${count > 1 ? `${base}-${count}` : base}`;

    if (name === "custom") {
      // The escape hatch: "custom: file.mjs#name" calls an exported
      // function(stage, step) from a file beside the screenplay.
      const [file, exported = "default"] = String(step.custom).split("#");
      return { id, name, run: async (stage) => {
        const module = await import(pathToFileURL(path.resolve(dir, file)).href);
        if (typeof module[exported] !== "function") throw new Error(`${at}: ${file} does not export a function "${exported}"`);
        return module[exported](stage, step);
      } };
    }
    const action = actions[name];
    if (action.setupOnly && !setup) throw new Error(`${at}: "${name}" only works in setup, before the camera rolls`);
    const args = readArgs(action, name, step, at);
    return { id, name, run: (stage) => action.run(stage, args) };
  });
}

/** Read and validate a screenplay. Throws with the place and the fix on any mistake. */
export async function loadScreenplay(file, { actions, app, omakaseRoot }) {
  const dir = path.dirname(file);
  const doc = parse(await readFile(file, "utf8"));
  if (!doc || typeof doc !== "object") throw new Error(`${file} is empty`);
  const known = new Set(["title", "vault", "music", "seed", "sushi", "appearance", "capture", "sfx", "film", "setup", "scenes"]);
  for (const key of Object.keys(doc)) if (!known.has(key)) throw new Error(`${file}: unknown key "${key}". Known: ${[...known].join(", ")}`);
  if (!Array.isArray(doc.scenes) || !doc.scenes.length) throw new Error(`${file}: needs at least one scene`);

  const names = new Set();
  const scenes = doc.scenes.map((scene, index) => {
    if (!scene?.name || !/^[a-z0-9-]+$/.test(scene.name)) throw new Error(`${file}: scene ${index + 1} needs a name of lowercase letters, digits, and dashes`);
    if (names.has(scene.name)) throw new Error(`${file}: two scenes are named "${scene.name}"`);
    names.add(scene.name);
    return { name: scene.name, steps: compileSteps(scene.steps, { actions, where: `scene "${scene.name}"`, scene: scene.name, dir }) };
  });
  const setup = compileSteps(doc.setup ?? [], { actions, where: "setup", setup: true, dir });
  const name = path.basename(dir);
  // "capture: { fps: 60, scale: 2 }" sets how the take is filmed. The window
  // is 1280x720; scale 3 records it at 3840x2160, which stays sharp to a 2x zoom.
  const capture = doc.capture ?? {};
  if (typeof capture !== "object" || Array.isArray(capture) || Object.keys(capture).some((key) => !["fps", "scale", "window"].includes(key))) throw new Error(`${file}: capture takes fps, scale and window`);
  const window = capture.window ?? [1280, 720];
  if (!Array.isArray(window) || window.length !== 2 || !window.every((n) => Number.isInteger(n) && n >= 640 && n <= 2560)) throw new Error(`${file}: capture.window must be [width, height] in pixels, each between 640 and 2560`);
  // The film, separate from the take: what goes around it and how the camera behaves.
  const rawFilm = doc.film ?? {};
  const FILM = { intro: ["logo", "none"], outro: ["fade", "none"], camera: ["auto", "still"], stage: ["full", "studio"], mascot: ["none", "sushi"] };
  const FILM_KEYS = new Set([...Object.keys(FILM), "slug", "poster", "fps", "music", "theme_drop"]);
  if (typeof rawFilm !== "object" || Array.isArray(rawFilm)) throw new Error(`${file}: film takes ${[...FILM_KEYS].join(", ")}`);
  const film = {};
  const SLUG_RE = /^[a-z0-9][a-z0-9-]*$/;
  for (const [key, value] of Object.entries(rawFilm)) {
    if (!FILM_KEYS.has(key)) throw new Error(`${file}: film has no "${key}". It takes ${[...FILM_KEYS].join(", ")}`);
    if (FILM[key]) {
      if (!FILM[key].includes(value)) throw new Error(`${file}: film.${key} must be ${FILM[key].join(" or ")}`);
      film[key] = value;
    } else if (key === "slug") {
      if (!SLUG_RE.test(String(value))) throw new Error(`${file}: film.slug names output files; use lowercase letters, digits and dashes`);
      film.slug = String(value);
    } else if (key === "poster") {
      if (!(typeof value === "number" && value >= 0)) throw new Error(`${file}: film.poster is the poster frame's time in seconds`);
      film.poster = value;
    } else if (key === "fps") {
      if (![24, 25, 30, 50, 60].includes(value)) throw new Error(`${file}: film.fps must be 24, 25, 30, 50 or 60`);
      film.fps = value;
    } else if (key === "music") {
      if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`${file}: film.music must be a mapping with "track" and optional timing keys`);
      const MUSIC_KEYS = new Set(["track", "from", "to", "duration", "drop", "bpm", "offset", "silence_at", "end_click", "volume", "loudnorm"]);
      for (const mk of Object.keys(value)) if (!MUSIC_KEYS.has(mk)) throw new Error(`${file}: film.music has no "${mk}". Known: ${[...MUSIC_KEYS].join(", ")}`);
      if (typeof value.track !== "string" || !value.track.trim()) throw new Error(`${file}: film.music.track must be a non-empty file path`);
      const m = { track: value.track.trim() };
      if (value.from !== undefined) { m.from = seconds(value.from, `${file}: film.music.from`); if (m.from < 0) throw new Error(`${file}: film.music.from must be >= 0`); }
      if (value.to !== undefined) { m.to = seconds(value.to, `${file}: film.music.to`); if (m.to <= (m.from ?? 0)) throw new Error(`${file}: film.music.to must be greater than film.music.from`); }
      if (value.duration !== undefined) {
        if (value.to !== undefined) throw new Error(`${file}: film.music cannot set both "to" and "duration"`);
        m.duration = seconds(value.duration, `${file}: film.music.duration`);
        if (!(m.duration > 0)) throw new Error(`${file}: film.music.duration must be > 0`);
      }
      if (value.drop !== undefined) { m.drop = seconds(value.drop, `${file}: film.music.drop`); if (m.drop < 0) throw new Error(`${file}: film.music.drop must be >= 0`); }
      if (value.bpm !== undefined) { if (typeof value.bpm !== "number" || !Number.isFinite(value.bpm) || value.bpm <= 0 || value.bpm > 400) throw new Error(`${file}: film.music.bpm must be a number between 1 and 400`); m.bpm = value.bpm; }
      if (value.offset !== undefined) m.offset = seconds(value.offset, `${file}: film.music.offset`);
      if (value.silence_at !== undefined) { m.silence_at = seconds(value.silence_at, `${file}: film.music.silence_at`); if (m.silence_at < 0) throw new Error(`${file}: film.music.silence_at must be >= 0`); }
      if (value.end_click !== undefined) {
        if (typeof value.end_click === "boolean") m.end_click = value.end_click;
        else { m.end_click = seconds(value.end_click, `${file}: film.music.end_click`); if (m.end_click < 0) throw new Error(`${file}: film.music.end_click must be >= 0`); }
      }
      if (value.volume !== undefined) { if (typeof value.volume !== "number" || !Number.isFinite(value.volume) || value.volume < 0 || value.volume > 1) throw new Error(`${file}: film.music.volume must be between 0 and 1`); m.volume = value.volume; }
      if (value.loudnorm !== undefined) { if (typeof value.loudnorm !== "boolean") throw new Error(`${file}: film.music.loudnorm must be true or false`); m.loudnorm = value.loudnorm; }
      film.music = m;
    } else if (key === "theme_drop") {
      if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`${file}: film.theme_drop must be a mapping`);
      const TD_KEYS = new Set(["intro", "outro", "sequence", "cadence", "source"]);
      for (const tk of Object.keys(value)) if (!TD_KEYS.has(tk)) throw new Error(`${file}: film.theme_drop has no "${tk}". Known: ${[...TD_KEYS].join(", ")}`);
      const td = {};
      if (value.intro !== undefined) { if (!SLUG_RE.test(String(value.intro))) throw new Error(`${file}: film.theme_drop.intro must be a theme slug`); td.intro = String(value.intro); }
      if (value.outro !== undefined) { if (!SLUG_RE.test(String(value.outro))) throw new Error(`${file}: film.theme_drop.outro must be a theme slug`); td.outro = String(value.outro); }
      if (value.sequence !== undefined) {
        if (value.sequence === "all") td.sequence = "all";
        else if (Array.isArray(value.sequence) && value.sequence.length && value.sequence.every((s) => SLUG_RE.test(String(s)))) td.sequence = value.sequence.map(String);
        else throw new Error(`${file}: film.theme_drop.sequence must be "all" or a non-empty list of theme slugs`);
      }
      if (value.cadence !== undefined) { if (typeof value.cadence !== "number" || !Number.isFinite(value.cadence) || !(value.cadence > 0)) throw new Error(`${file}: film.theme_drop.cadence must be a positive number`); td.cadence = value.cadence; }
      if (value.source !== undefined) { if (!["auto", "films", "luts"].includes(value.source)) throw new Error(`${file}: film.theme_drop.source must be auto, films or luts`); td.source = value.source; }
      film.theme_drop = td;
    }
  }
  if (capture.fps !== undefined && ![24, 25, 30, 50, 60].includes(capture.fps)) throw new Error(`${file}: capture.fps must be 24, 25, 30, 50 or 60`);
  if (capture.scale !== undefined && ![1, 1.5, 2, 3].includes(capture.scale)) throw new Error(`${file}: capture.scale must be 1, 1.5, 2 or 3`);
  if (doc.sfx !== undefined && typeof doc.sfx !== "boolean") throw new Error(`${file}: sfx must be true or false`);
  // "sushi: replies.mjs" scripts the model: `respond(request, { count, rest })`
  // returns a reply for the fake provider, and an optional `setup(profile)`
  // runs before launch. The same module is what `custom` steps import.
  let sushi = null;
  if (doc.appearance && (typeof doc.appearance !== "object" || Array.isArray(doc.appearance) || Object.entries(doc.appearance).some(([key, value]) => !["theme", "font"].includes(key) || typeof value !== "string"))) throw new Error(`${file}: appearance takes theme and font strings`);
  if (doc.sushi && doc.sushi !== "live" && doc.sushi !== "gemini") {
    sushi = await import(pathToFileURL(path.resolve(dir, String(doc.sushi))).href);
    if (typeof sushi.respond !== "function") throw new Error(`${file}: ${doc.sushi} must export respond(request, helpers)`);
  }

  return {
    name,
    title: doc.title ?? name,
    music: doc.music ? path.resolve(omakaseRoot, doc.music) : null,
    seed: doc.seed ?? 7,
    capture: { fps: capture.fps ?? 60, scale: capture.scale ?? 2, width: window[0], height: window[1] },
    film,
    sfx: doc.sfx ?? false,
    scenes: scenes.map((scene) => scene.name),
    spans: scenes.flatMap((scene) => [scene.name, ...scene.steps.map((step) => step.id)]),
    scenario: {
      name,
      dir,
      appearance: doc.appearance,
      liveProvider: doc.sushi === "live",
      // "sushi: gemini" signs the throwaway profile in with a Gemini key from the environment.
      geminiKey: doc.sushi === "gemini",
      voiceFixture: [...setup, ...scenes.flatMap((scene) => scene.steps)].some((step) => step.name === "dictation"),
      vault: path.resolve(omakaseRoot, doc.vault ?? app.defaultVault),
      sushi,
      action(name, stage, args) {
        if (!actions[name]) throw new Error(`Unknown action ${name}`);
        return actions[name].run(stage, args);
      },
      async prepare(stage) { for (const step of setup) await step.run(stage); },
      /** Every scene, or only the scenes before one, or only that one. */
      async perform(stage, { before, only } = {}) {
        const at = scenes.findIndex((scene) => scene.name === (before ?? only));
        if ((before ?? only) && at < 0) throw new Error(`No scene named "${before ?? only}". Scenes: ${scenes.map((scene) => scene.name).join(", ")}`);
        for (const scene of before ? scenes.slice(0, at) : only ? [scenes[at]] : scenes) {
          await stage.span(scene.name, async () => {
            for (const step of scene.steps) await stage.span(step.id, () => step.run(stage));
          });
        }
      }
    }
  };
}
