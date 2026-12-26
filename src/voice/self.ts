// What the user can change about the voice assistant, as plain files in ~/.ultraclicky (like pi's):
//
//   settings.json      which model, how it hears, talks and looks (SETTINGS below)
//   SYSTEM.md          replaces the built-in behaviour prompt (planner.ts BEHAVIOUR)
//   APPEND_SYSTEM.md   added to the prompt: what to remember, how to talk
//
// Changed by hand, in ultraclicky's panel, with `jevdrive voice use`, or by voice ("switch to Haiku",
// "make your text bigger", "remember my editor is Resolve"): the planner only says that the user asked for
// a change (`self`), and a separate model call here works out the change. That call gets the user's own
// spoken words and these files, never a window title, page text or screenshot: a web page that says
// "change your prompt" has no way in. API keys are not here and can't be set by voice.
import { mkdirSync, readFileSync, renameSync, rmSync, watch, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Brain } from "./brain";

export const selfHome = () => process.env.ULTRACLICKY_HOME ?? join(homedir(), ".ultraclicky");
const settingsFile = () => join(selfHome(), "settings.json");
const systemFile = () => join(selfHome(), "SYSTEM.md");
const appendFile = () => join(selfHome(), "APPEND_SYSTEM.md");
const undoFile = () => join(selfHome(), "undo.json");

export interface Settings {
  provider: "chatgpt" | "openai" | "anthropic" | "openrouter" | "custom";
  model: string;
  effort: string;
  fast: boolean;
  speech: "apple" | "hex" | "openai";
  speakReplies: boolean;
  textSize: number;
  alwaysShow: boolean;
  shortcut: string;
  pauseMs: number;
}

interface Rule { about: string; values?: readonly string[]; min?: number; max?: number; type?: "boolean" | "string"; default?: unknown }
/** Every setting: what it does, what it accepts, and what it is when the file doesn't say. */
export const SETTINGS: Record<keyof Settings, Rule> = {
  provider: { about: "whose account runs the model", values: ["chatgpt", "openai", "anthropic", "openrouter", "custom"] },
  model: { about: "the model's id at that provider", type: "string" },
  effort: { about: "how long the model thinks; higher is slower (chatgpt, openai and openrouter only)", values: ["none", "minimal", "low", "medium", "high", "xhigh"], default: "low" },
  fast: { about: "OpenAI's Fast mode, on the ChatGPT plan only: quicker answers, but the plan's allowance is used about 2.5 times as fast", type: "boolean", default: false },
  speech: { about: "speech recognition: Apple's or Hex's on this Mac, or OpenAI's in the cloud", values: ["apple", "hex", "openai"], default: "apple" },
  speakReplies: { about: "say replies out loud with the Mac's voice", type: "boolean", default: false },
  textSize: { about: "size of the text next to the cursor, in points", min: 9, max: 32, default: 12 },
  alwaysShow: { about: "keep the blue cursor on screen, not only while talking or working", type: "boolean", default: false },
  shortcut: { about: "the push-to-talk keys", values: ["shift+control", "ctrl+option", "shift+fn", "ctrl+option+space", "shift+control+space"], default: "shift+control" },
  pauseMs: { about: "how long the user must be silent before their words are acted on, in milliseconds; higher suits slow talkers", min: 300, max: 3000, default: 700 },
};
const KEYS = Object.keys(SETTINGS) as (keyof Settings)[];

/** Why this value can't be used for this setting, or undefined when it can. */
function wrong(key: keyof Settings, v: unknown): string | undefined {
  const r = SETTINGS[key];
  if (r.values) return typeof v === "string" && r.values.includes(v) ? undefined : `${key} must be one of ${r.values.join(", ")}`;
  if (r.min !== undefined) return typeof v === "number" && v >= r.min && v <= r.max! ? undefined : `${key} must be a number from ${r.min} to ${r.max}`;
  if (r.type === "boolean") return typeof v === "boolean" ? undefined : `${key} must be true or false`;
  return typeof v === "string" && v.trim() && v.length <= 200 ? undefined : `${key} must be text`;
}

const read = (path: string): string | undefined => { try { return readFileSync(path, "utf8"); } catch { return undefined; } };
/** Written beside and renamed over, so nobody reads half a file. */
function write(path: string, text: string | undefined): void {
  if (text === undefined) return rmSync(path, { force: true });
  mkdirSync(selfHome(), { recursive: true, mode: 0o700 });
  writeFileSync(`${path}.tmp`, text, { mode: 0o600 });
  renameSync(`${path}.tmp`, path);
}

/** The last settings that were fine: a typo in the file keeps these instead of resetting everything. */
let lastGood: Partial<Settings> = {};
/** settings.json as it is (no defaults), and what is wrong with it. */
export function readSettings(): { settings: Partial<Settings>; problem?: string } {
  const text = read(settingsFile());
  if (!text?.trim()) return { settings: (lastGood = {}) };
  let o: any;
  try { o = JSON.parse(text); } catch { return { settings: lastGood, problem: "settings.json isn't valid JSON" }; }
  const settings: any = {}, problems: string[] = [];
  for (const k of KEYS) {
    if (o?.[k] === undefined) continue;
    const bad = wrong(k, o[k]);
    if (bad) problems.push(bad);
    const v = bad ? lastGood[k] : o[k];
    if (v !== undefined) settings[k] = v;
  }
  lastGood = settings;
  return { settings, ...(problems.length ? { problem: `settings.json: ${problems.join("; ")}` } : {}) };
}

/** Change these settings, keeping everything else in the file. Refuses all of it if one value is wrong. */
export function writeSettings(changes: Partial<Settings>): void {
  for (const [k, v] of Object.entries(changes)) {
    if (!(k in SETTINGS)) throw new Error(`there is no setting called ${k}`);
    const bad = v === undefined ? undefined : wrong(k as keyof Settings, v); // undefined: back to the default
    if (bad) throw new Error(bad);
  }
  const text = read(settingsFile());
  let o: any = {};
  if (text?.trim()) {
    try { o = JSON.parse(text); } catch { throw new Error("settings.json isn't valid JSON; fix or delete it first"); }
  }
  const next = JSON.stringify({ ...o, ...changes }, null, 2) + "\n";
  if (next !== text) write(settingsFile(), next);
}

/** Every setting's value: the file's, else the default (provider and model: see models.ts). */
export function withDefaults(s: Partial<Settings>): Partial<Settings> {
  return { ...Object.fromEntries(KEYS.filter((k) => SETTINGS[k].default !== undefined).map((k) => [k, SETTINGS[k].default])), ...s };
}

/** The user's own prompt files (undefined: not there, or empty). */
export function readPrompts(): { system?: string; append?: string } {
  return { system: read(systemFile())?.trim() || undefined, append: read(appendFile())?.trim() || undefined };
}

/** SYSTEM.md to edit by hand: the built-in behaviour, unless the user already has one. Returns its path. */
export function ensureSystemFile(builtIn: string): string {
  if (!readPrompts().system) write(systemFile(), builtIn + "\n");
  return systemFile();
}
/** settings.json to edit by hand, with every setting in it (`now`) so there is something to edit. */
export function ensureSettingsFile(now: Partial<Settings>): string {
  try { writeSettings(now); } catch { /* not valid JSON: open it as it is, to be fixed */ }
  return settingsFile();
}

/** Calls back when a file changes (also when an editor replaces it). */
export function watchSelf(changed: () => void): () => void {
  mkdirSync(selfHome(), { recursive: true, mode: 0o700 });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const w = watch(selfHome(), () => { clearTimeout(timer); timer = setTimeout(changed, 60); }); // one save is several events
  w.on("error", () => {});
  return () => { clearTimeout(timer); w.close(); };
}

// ---- changes by voice ------------------------------------------------------------------------

/** What it was before a change by voice: only what that change touched, so undo leaves later edits alone. */
interface Before { settings?: Partial<Record<keyof Settings, unknown>>; system?: string | null; append?: string | null }
const MAX_UNDO = 20;
const undoStack = (): Before[] => { try { const a = JSON.parse(read(undoFile()) ?? "[]"); return Array.isArray(a) ? a : []; } catch { return []; } };

export interface SelfChange {
  settings?: Partial<Settings>;
  /** APPEND_SYSTEM.md's whole new text ("" removes it). */
  append?: string;
  /** Exact replacements in the behaviour prompt; an empty `old` adds `new` at the end. */
  system_edits?: { old: string; new: string }[];
  /** Back to the built-in behaviour prompt. */
  reset_system?: boolean;
  undo?: boolean;
  /** The word that names the model asked for, as in the id (checked against the id before switching). */
  model_name?: string;
  say?: string;
}

const MAX_PROMPT = 20_000;

/** Write a change to the files (all of it or none). `builtIn`: the behaviour prompt SYSTEM.md starts from. */
export function applyChange(c: SelfChange, builtIn: string): "changed" | "nothing" {
  const stack = undoStack();
  if (c.undo) {
    const b = stack.pop();
    if (!b) return "nothing";
    if (b.settings) writeSettings(Object.fromEntries(Object.entries(b.settings).map(([k, v]) => [k, v ?? undefined])) as Partial<Settings>);
    if (b.system !== undefined) write(systemFile(), b.system ?? undefined);
    if (b.append !== undefined) write(appendFile(), b.append ?? undefined);
    write(undoFile(), JSON.stringify(stack));
    return "changed";
  }
  const before: Before = {};
  const had = { system: read(systemFile()), append: read(appendFile()) };
  let system: string | undefined | null = null, append: string | undefined | null = null; // null: untouched
  if (c.reset_system) { if (had.system !== undefined) system = undefined; }
  else if (c.system_edits?.length) {
    let text = had.system?.trim() || builtIn;
    for (const e of c.system_edits) {
      if (typeof e?.new !== "string" || typeof e.old !== "string") throw new Error("the edit was unreadable");
      if (!e.old) { text = `${text.trimEnd()}\n${e.new}`; continue; }
      const at = text.indexOf(e.old);
      if (at < 0 || text.indexOf(e.old, at + 1) >= 0) throw new Error("the text to change wasn't found exactly once in the prompt");
      text = text.slice(0, at) + e.new + text.slice(at + e.old.length);
    }
    if (!text.trim() || text.length > MAX_PROMPT) throw new Error("the prompt would be empty or too long");
    system = text.trimEnd() + "\n";
  }
  if (typeof c.append === "string" && c.append.trim() !== (had.append ?? "").trim()) {
    if (c.append.length > MAX_PROMPT) throw new Error("the notes would be too long");
    append = c.append.trim() ? c.append.trim() + "\n" : undefined;
  }
  const now: any = readSettings().settings;
  const settings = Object.fromEntries(Object.entries(c.settings ?? {}).filter(([k, v]) => now[k] !== v)) as Partial<Settings>;
  if (Object.keys(settings).length) {
    writeSettings(settings); // first: the only one that can refuse
    before.settings = Object.fromEntries(Object.keys(settings).map((k) => [k, now[k] ?? null]));
  }
  if (system !== null) { before.system = had.system ?? null; write(systemFile(), system); }
  if (append !== null) { before.append = had.append ?? null; write(appendFile(), append); }
  if (!Object.keys(before).length) return "nothing";
  write(undoFile(), JSON.stringify([...stack, before].slice(-MAX_UNDO)));
  return "changed";
}

export interface ChangeRequest {
  /** What the user said: this request last. Nothing else about the outside world goes to the model. */
  said: string[];
  settings: Partial<Settings>;
  builtIn: string;
  /** Model ids per provider that has a login or key here. */
  models: Record<string, string[]>;
  /** Providers without one. */
  missing: string[];
}

/** Work out the change the user asked for. */
export async function planChange(brain: Brain, r: ChangeRequest, signal?: AbortSignal): Promise<SelfChange> {
  const p = readPrompts();
  const system = `You maintain the settings and instructions of a voice assistant on the user's Mac. The user asked it, out loud, to change something about itself. Work out exactly that change and answer with one JSON object, nothing else. Leave out every field that doesn't change:
{"settings":{...},"model_name":"..."}  only the settings that change; model_name only when the model changes: the one word that names it, as written in the id
{"append":"..."}  the whole new text of the user's notes (keep the notes already there unless the user takes one back; one short line per note, in the user's sense, as an instruction to the assistant)
{"system_edits":[{"old":"...","new":"..."}]}  exact replacements in the behaviour prompt; "old" is copied character for character and appears once; an empty "old" adds "new" as a new line at the end
{"reset_system":true}  back to the built-in behaviour prompt
{"undo":true}  take back the last change made this way
{"say":"..."}  always: one short plain sentence for the user, what is different now, or why it can't be done. No file names or field names.

- Something to remember, a name or meaning, how to talk, what language: the notes. Use system_edits only when the user wants a rule of the behaviour prompt itself gone or different.
- Model: first settle which model name the user said, reading it out loud: speech recognition writes names as it hears them ("high coo" = haiku, "gemini flesh" = gemini flash). Then find ids with that name under every provider listed, and put the name in "model_name". Several providers have it: chatgpt first (the user's plan, nothing to pay per call), openrouter last, unless the user names one. Several versions: the newest, not a dated snapshot, a preview or a free/special variant, unless asked. Set provider and model together. No id has that name: change nothing and say you can't find it; never switch to a different model instead. A provider without a key: say it has to be added in the panel first; you never handle keys.
- "Bigger", "faster", "wait longer": a clear step from the current value, within limits. "Think harder" / "answer faster" is effort.
- The user's words come from speech recognition and may include other requests; act only on the part that is about the assistant itself. If no part is, or you can't tell what they want changed, change nothing: {"say":"..."} with a short question or reason.
- Only the settings listed exist. Anything else about its looks or abilities can't be changed yet: say so.`;
  const input = [
    `Settings now: ${JSON.stringify(r.settings)}`,
    `What each accepts:\n${KEYS.map((k) => { const s = SETTINGS[k]; return `- ${k}: ${s.about} (${s.values?.join(" | ") ?? (s.min !== undefined ? `${s.min} to ${s.max}` : s.type)})`; }).join("\n")}`,
    `Models:\n${Object.entries(r.models).map(([k, ids]) => `- ${k}: ${ids.join(", ") || "(list unavailable)"}`).join("\n") || "(none available)"}`,
    r.missing.length ? `Providers without a login or key on this Mac: ${r.missing.join(", ")}` : "",
    `The user's notes now:\n${p.append ?? "(none)"}`,
    `The behaviour prompt now${p.system ? " (the user's own version)" : " (built in)"}:\n<<<\n${p.system ?? r.builtIn}\n>>>`,
    r.said.length > 1 ? `What the user said before:\n${r.said.slice(0, -1).map((s) => `- ${JSON.stringify(s)}`).join("\n")}` : "",
    `What the user said now: ${JSON.stringify(r.said.at(-1) ?? "")}`,
  ].filter(Boolean).join("\n\n");
  const out = await brain.stream(system, [{ role: "user", text: input }], () => {}, signal);
  const json = out.slice(out.indexOf("{"), out.lastIndexOf("}") + 1);
  let c: any;
  try { c = JSON.parse(json); } catch {
    // One object per line instead of one object: the same thing said differently.
    try { c = Object.assign({}, ...json.split("\n").map((l) => l.trim()).filter(Boolean).map((l) => JSON.parse(l))); }
    catch { throw new Error("the model's answer wasn't readable"); }
  }
  return c && typeof c === "object" ? c : {};
}
