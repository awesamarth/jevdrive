// The loop: observe → check success → ask Jev → act. Model-only completion is resumable.
//
// A run's whole state lives in its run folder (run.json + steps.jsonl + screenshots), so a run can be
// resumed or stopped from a different process than the one that started it (CLI and MCP alike).
// Live surfaces (open windows, browser tabs) are also cached in-process, so an MCP server resumes
// exactly where it stopped; a new process reattaches or reopens from the persisted SurfaceRef.
import { appendFile, mkdir, readdir, rm } from "node:fs/promises";
import { readJson, remove, sleep, write } from "../util/rt";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { decide, JEV_MODEL, type Decision } from "../decide/jev";
import { decideNext } from "../decide/completion";
import { CLICK, decideVision, VISION_MODEL } from "../decide/vision";
import { fingerprint, volatileShapes } from "./progress";
import { describeSuccess, normalizeSuccess, successMatches, type SuccessCondition } from "./success";
import { acquireAppLock, acquireRunLock } from "./lock";
import { NativeSurface } from "../surface/native";
import { BrowserSurface, NeedsUserError } from "../surface/browser";
import { PAGE_LOAD_BUDGET_MS, type BrowserMode, type Frame, type Observation, type Surface, type SurfaceRef } from "../surface/types";
import type { Candidate } from "../candidates/tree";
import { resolveBrowser } from "../surface/browsers";
import { shortRole, visibleText } from "../candidates/tree";
import { askAgain } from "../decide/again";

export type StopReason =
  | "done" // caller's condition matched the current observation
  | "not_typed" // the text to type was not typed, and no place for it was found
  | "model_complete" // model thinks it is done, but no condition was verified
  | "inputs_unused" // the success condition matched, but some caller inputs were never typed
  | "already_pressed" // the command worked, and the goal asks for it no more times than it was pressed
  | "completion_uncertain" // Jev cannot confidently stop or gives conflicting signals
  | "low_confidence" // Jev's top pick is below minConfidence
  | "model_abstained" // Jev picked "none of these" (often: the next step needs typed text)
  | "no_progress" // actions stopped changing the window, or it cycled back to an earlier state
  | "step_budget"
  | "action_failed"
  | "needs_user" // something only the user can do first (a macOS permission, a browser prompt); see error
  | "secret_entered" // caller-only continuation; do not read the current UI into a model
  | "stopped" // the caller asked to stop
  | "error";

export type RunStatus = "running" | "done" | "unverified" | "handoff" | "stopped" | "error";

export interface RunOptions {
  maxSteps: number; // per run_task / resume call
  minConfidence: number;
  /** "auto": when the window's tree offers nothing to click, decide from a screenshot. */
  vision: "auto" | "off";
}

export interface StepLog {
  step: number;
  snapshot_id: string;
  candidates: number;
  decision: Omit<Decision, "probabilities"> & { top: [string, number][]; vision?: { box: unknown; box_confidence: number | null } };
  action?: { candidate: string; kind: string; ok: boolean; message?: string; cua_ms: number; at?: [number, number] };
  changed?: boolean;
  /** The page changed by itself while Jev decided this step (still loading). */
  page_loading?: true;
}

export interface TopCandidate {
  id: string;
  p: number;
  /** Native apps: how the caller can target this element with its own cua-driver run_steps. */
  target?: { role: string; name: string };
}

/** Persisted as <run_dir>/run.json. */
export interface RunRecord {
  run_id: string;
  model: string;
  goal: string;
  app: string;
  /** Optional window title substring the caller asked for; otherwise the app's frontmost window. */
  window_hint?: string;
  surface?: SurfaceRef;
  success?: SuccessCondition;
  inputs?: RunInput[];
  /** Indexes into `inputs` already typed (each is typed at most once). */
  inputs_used?: number[];
  /** A corrective resume must stay on the original surface, including after an error. */
  require_original?: true;
  status: RunStatus;
  reason?: StopReason;
  error?: string;
  options: RunOptions;
  /** Path into a browser menu, retained across resume so a dismissed selection isn't replayed. */
  menuPath?: { url: string; ids: string[]; dismissed: boolean };
  /** Commands (buttons, menu items) that were pressed and changed something: none is pressed again unless the goal asks for it. */
  pressed?: Record<string, { label: string; count: number; change: string; step: number; openers: string[] }>;
  history: string[]; // what has been done so far, in plain words; also sent to Jev
  steps: StepLog[];
  snapshot_id?: string;
  top_candidates: TopCandidate[];
  screenshot?: string;
  /** Secret input was attempted. This run cannot resume through the model. */
  secret_entry?: true;
  /** What the window shows at the end (native: visible text; browser: page title, URL, headings). */
  final_view?: string[];
  /** Text fields visible at the end, for `resume` with `type`. Empty: nothing to type into. */
  editable_fields?: string[];
  totals: { steps: number; jev_ms: number; cua_ms: number; wall_ms: number; input_tokens: number; cost_usd: number };
  created_at: string;
  updated_at: string;
  run_dir: string;
}


/** A menu this likely is opened to read its items even when Jev is unsure (reading chooses nothing). */
/** How sure Jev must be of the press after this one to make it without asking again. */
const FOLLOW_UP_CONFIDENCE = 0.9;
const MENU_GUESS = 0.15;

/** How sure Jev must be of how often the goal needs a command to call it finished rather than uncertain. */
const SURE_OF_COUNT = 0.9;

/** Below this, a click placed from a screenshot is not made (see visionStep). */
const MIN_BOX_CONFIDENCE = 0.5;

export const DEFAULT_OPTIONS: RunOptions = { maxSteps: 12, minConfidence: 0.35, vision: "auto" };

export function resolveRunOptions(overrides?: Partial<RunOptions>, previous?: Partial<RunOptions>): RunOptions {
  const maxSteps = overrides?.maxSteps ?? previous?.maxSteps ?? DEFAULT_OPTIONS.maxSteps;
  if (!Number.isInteger(maxSteps) || maxSteps < 1 || maxSteps > 50) throw new Error("max steps must be an integer from 1 to 50");
  return {
    maxSteps,
    minConfidence: overrides?.minConfidence ?? previous?.minConfidence ?? DEFAULT_OPTIONS.minConfidence,
    vision: overrides?.vision ?? previous?.vision ?? DEFAULT_OPTIONS.vision,
  };
}

export function runsDir(): string {
  return process.env.JEVDRIVE_RUNS_DIR ?? join(homedir(), ".jevdrive", "runs");
}

// Different log directories still drive the same desktop and must see the same locks.
export const locksDir = () => join(homedir(), ".jevdrive", "locks");

/** Delete finished runs older than `olderThanMs`. Running runs are kept. */
export async function cleanRuns(olderThanMs: number): Promise<{ removed: string[]; kept: number }> {
  const removed: string[] = [];
  let kept = 0;
  if (!existsSync(runsDir())) return { removed, kept };
  const cutoff = Date.now() - olderThanMs;
  for (const id of await readdir(runsDir())) {
    const r: RunRecord | undefined = await readJson(join(runsDir(), id, "run.json")).catch(() => undefined);
    const updated = r ? Date.parse(r.updated_at) : 0;
    if (r?.status === "running" || updated > cutoff) {
      kept++;
      continue;
    }
    await rm(join(runsDir(), id), { recursive: true, force: true });
    removed.push(id);
  }
  return { removed, kept };
}

const runDirOf = (runId: string) => {
  if (!/^[\w-]+$/.test(runId)) throw new Error(`invalid run_id: ${runId}`);
  return join(runsDir(), runId);
};

async function save(r: RunRecord): Promise<void> {
  r.updated_at = new Date().toISOString();
  await write(join(r.run_dir, "run.json"), JSON.stringify(r, null, 2));
}

export async function loadRun(runId: string): Promise<RunRecord> {
  const path = join(runDirOf(runId), "run.json");
  if (!existsSync(path)) throw new Error(`unknown run_id: ${runId}`);
  return readJson(path);
}

export async function listRuns(limit = 10): Promise<string[]> {
  if (!existsSync(runsDir())) return [];
  return (await readdir(runsDir())).sort().reverse().slice(0, limit);
}

/** Ask a running run to stop; it checks for this before each step. */
export async function requestStop(runId: string): Promise<void> {
  await loadRun(runId);
  await write(join(runDirOf(runId), "STOP"), new Date().toISOString());
}

// Top picks with non-trivial probability (always at least the first).
const topOf = (p: Record<string, number>, n = 5) =>
  (Object.entries(p).sort((a, b) => b[1] - a[1]) as [string, number][])
    .slice(0, n)
    .filter(([, v], i) => i === 0 || v >= 0.01);

// Surfaces opened by this process, by run id.
const live = new Map<string, Surface>();

export interface StartInput {
  goal: string;
  /** Native app name or bundle id; or a Chromium browser (Chrome, Brave, Edge, ...) for browser runs. */
  app?: string;
  window?: string;
  /** Browser runs: start at this URL. */
  url?: string;
  /** With a URL, use "current" only on explicit request. Implies browser "mine". */
  tab?: "new" | "current";
  /** Browser runs: "mine" (your browser with its logins; default when `app` names a browser) or "isolated"
   * (fresh profile; default with a url and no browser named). */
  browser?: BrowserMode;
  success?: SuccessCondition;
  /** Text the task needs (search terms, form values). Offered to Jev as "type this into that field" once a field is visible. */
  inputs?: RunInput[];
  options?: Partial<RunOptions>;
}

export interface RunInput {
  text: string;
  /** Visible field name; omit to let Jev pick among the visible fields. */
  field?: string;
  /** Press Enter after typing. Omit to let Jev choose. */
  submit?: boolean;
}

const MAX_INPUTS = 10;
const QUIET_AFTER_NAV_MS = 1000;
/** A URL without its fragment: links within one page share it. */
const pageOf = (url?: string) => (url ?? "").replace(/#.*$/, "");

/** A control that does something, as opposed to an item that is opened or selected (a row, a link): pressing one again does it again. */
const isCommand = (c: Candidate) => c.kind === "menu" ? c.path!.length > 1 : c.kind === "click" && /^(button|menuitem|menuitemcheckbox|menuitemradio)$/.test(shortRole(c.role));
const wordsOf = (s: string) => s.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
/** "Delete" and "Delete Note": one name is the start of the other. */
const sameCommand = (a: string, b: string) => {
  const p: string[] = wordsOf(a), q: string[] = wordsOf(b);
  const [x, y] = p.length <= q.length ? [p, q] : [q, p];
  return a === b || (x.length > 0 && x.every((w, i) => w === y[i]));
};
const commandKey = (c: Candidate) => c.kind === "menu" ? `menu:${c.path!.join(" > ")}` : `${shortRole(c.role)}:${c.label}`;

const isMenuItem = (c: Candidate) => /^menuitem(checkbox|radio)?$/.test(c.role);

/** A menu can disappear before the server acknowledges a selection. Track the controls that
 * led into it, not the fingerprint of the entire page (unrelated content keeps changing). */
function trackMenu(r: RunRecord, before: Observation, c: Candidate, after: Observation) {
  const previous = r.menuPath;
  if (!before.url || before.url !== after.url) { delete r.menuPath; return; }
  if (c.kind !== "click") return;
  const appeared = after.candidates.some(item => isMenuItem(item) && !before.candidates.some(old => old.id === item.id));
  const dismissed = isMenuItem(c) && !after.candidates.some(item => item.id === c.id);
  if (!appeared && !dismissed) { delete r.menuPath; return; }
  const prefix = isMenuItem(c) && previous?.url === before.url && !previous.dismissed ? previous.ids : [];
  r.menuPath = { url: before.url, ids: [...prefix, c.id], dismissed: dismissed && !appeared };
}

/** Live progress for an in-process caller (the voice session). Optional; nothing changes without it. */
export interface RunHooks {
  /** The run exists (its id works with requestStop from here on). */
  onStart?(runId: string): void;
  /** Right before an action: what it is and, when the latest read knows, where (screen points, top-left origin). */
  onAction?(info: { step: number; kind: Candidate["kind"]; label: string; frame?: Frame }): void;
  /** The first press, already decided by the caller on an earlier read of this view (voice: while the user was
   * still pausing). Made when the fresh read still offers it. */
  decided?: { id: string; confidence: number };
  /** The caller watches the app itself (voice): no screenshot is saved when the run hands off. */
  noScreenshot?: boolean;
  /** Resolve a field from the locked, current observation, never cached coordinates. */
  inputField?(obs: Observation, slot: number): string | undefined;
  /** The inputs are what the user asked to have typed (voice), not text that may be needed: the goal can't be
   * complete while one is untyped. */
  mustType?: boolean;
  /** Optional in-process success condition, checked only after a successful action. */
  matchesAfter?(before: Observation, action: Candidate, after: Observation): boolean;
  /** After each step, what was done, in the words sent to Jev. */
  onStep?(info: { step: number; text: string }): void;
}

/** In-process extras: run on a surface the caller already holds (a tab it opened), and live progress. */
export interface RunExtras {
  surface?: Surface;
  hooks?: RunHooks;
}

/**
 * Typing options from the caller's unused inputs, for the fields visible now. Jev only chooses
 * where (and whether to press Enter); the text is always the caller's, typed at most once.
 */
function inputOptions(r: RunRecord, obs: Observation): Candidate[] {
  const out: Candidate[] = [];
  const fields = obs.fields ?? [];
  (r.inputs ?? []).forEach((input, slot) => {
    if (r.inputs_used?.includes(slot)) return;
    const want = input.field?.trim().toLowerCase();
    for (const field of fields) {
      if (want && field.toLowerCase() !== want) continue;
      for (const submit of input.submit === undefined ? [true, false] : [input.submit]) {
        out.push({
          id: `type:${slot}:${field}${submit ? ":enter" : ""}`, label: field, role: "textfield", kind: "type", index: -1,
          input: { slot, text: input.text, submit },
          description: `Type the caller-supplied text ${JSON.stringify(input.text)} into the text field ${JSON.stringify(field)}${submit ? " and press Enter" : ""}.`,
        });
      }
    }
  });
  return out;
}

/**
 * An unused caller input that names a field visible now. The caller already said where it goes, so it
 * is typed without asking Jev (Jev typed one of three named fields, then submitted the form).
 */
function namedInput(r: RunRecord, obs: Observation, resolve?: RunHooks["inputField"]): Candidate | undefined {
  const fields = obs.fields ?? [];
  for (const [slot, input] of (r.inputs ?? []).entries()) {
    if (r.inputs_used?.includes(slot)) continue;
    const name = input.field ?? resolve?.(obs, slot);
    if (!name) continue;
    const field = fields.find((f) => f.toLowerCase() === name.trim().toLowerCase());
    if (!field) continue;
    const submit = input.submit ?? false;
    return {
      id: `type:${slot}:${field}${submit ? ":enter" : ""}`, label: field, role: "textfield", kind: "type", index: -1,
      input: { slot, text: input.text, submit },
      description: `Type the caller-supplied text into the text field ${JSON.stringify(field)}.`,
    };
  }
  return undefined;
}

export async function startRun(input: StartInput, extras: RunExtras = {}): Promise<RunRecord> {
  if (input.tab !== undefined) {
    if (input.tab !== "current" && input.tab !== "new") throw new Error("tab must be new or current");
    if (!input.url || extras.surface) throw new Error("tab requires a URL and no pre-bound surface");
    if (input.tab === "current" && input.browser === "isolated") throw new Error("current tab requires browser mine");
  }
  const browserMode: BrowserMode | undefined =
    input.browser ?? (input.tab === "current" || resolveBrowser(input.app) ? "mine" : input.url ? "isolated" : undefined);
  if (!browserMode && !input.app) throw new Error("give an app (native runs) or a url / browser mode (browser runs)");
  const options = resolveRunOptions(input.options);
  const success = input.success && normalizeSuccess(input.success, browserMode !== undefined);
  const inputs = input.inputs?.length ? input.inputs : undefined;
  if (inputs && (inputs.length > MAX_INPUTS || inputs.some((i) => !i.text))) throw new Error(`inputs: 1 to ${MAX_INPUTS} entries, each with non-empty text`);

  const runId = `${new Date().toISOString().replace(/[:.]/g, "-")}-${Math.random().toString(36).slice(2, 6)}`;
  const runDir = runDirOf(runId);
  await mkdir(runDir, { recursive: true });
  const now = new Date().toISOString();
  const r: RunRecord = {
    run_id: runId,
    model: JEV_MODEL,
    goal: input.goal,
    app: browserMode ? (resolveBrowser(input.app)?.name ?? input.app ?? "browser") : input.app!,
    window_hint: input.window,
    success,
    ...(inputs ? { inputs, inputs_used: [] } : {}),
    status: "running",
    options,
    history: [],
    steps: [],
    top_candidates: [],
    totals: { steps: 0, jev_ms: 0, cua_ms: 0, wall_ms: 0, input_tokens: 0, cost_usd: 0 },
    created_at: now,
    updated_at: now,
    run_dir: runDir,
  };
  const releaseRun = await acquireRunLock(locksDir(), runId);
  try {
    await save(r);
    try { extras.hooks?.onStart?.(runId); } catch {}
    return await drive(r, async (claim) =>
      extras.surface ? extras.surface
      : browserMode
        ? BrowserSurface.open(browserMode, { url: input.url, tab: input.tab, windowTitle: input.window, browser: input.app, claim })
        : NativeSurface.open(input.app!, input.window),
    undefined, extras.hooks);
  } finally { await releaseRun(); }
}

export interface TypeInput {
  text: string;
  /** Field to type into: a candidate id or the field's visible name. Default: the focused / only field. */
  field?: string;
  /** Press Enter after typing. */
  submit?: boolean;
  /** Type only, then hand off permanently without a model read or screenshot of the result. */
  secret?: boolean;
}

export async function resumeRun(
  runId: string,
  opts: { guidance?: string; type?: TypeInput } = {},
  options?: Partial<RunOptions>,
): Promise<RunRecord> {
  runDirOf(runId); // validate before using the ID in a lock name
  const releaseRun = await acquireRunLock(locksDir(), runId);
  try {
    const r = await loadRun(runId);
    if (r.secret_entry) throw new Error("this run attempted secret input; clear any sensitive content from the UI before starting a new run");
    if (r.status === "running") throw new Error(`run ${runId} is still running`);
    if (r.status === "done" && r.success) throw new Error(`run ${runId} already met its success condition; start a new run_task for a new goal`);
    const corrective = r.status === "done" || r.status === "unverified";
    if (corrective && !opts.guidance?.trim()) throw new Error("this run reported completion; supply guidance describing what's still missing");
    if (corrective || r.reason === "completion_uncertain") r.require_original = true;
    r.options = resolveRunOptions(options, r.options);
    r.status = "running";
    r.reason = undefined;
    r.error = undefined;
    r.final_view = undefined;
    r.editable_fields = undefined;
    r.screenshot = undefined;
    r.snapshot_id = undefined;
    r.top_candidates = [];
    await remove(join(r.run_dir, "STOP")).catch(() => {});
    await save(r);

    return await drive(r, async (claim) => {
      let s = live.get(r.run_id);
      if (s && !(await s.alive())) s = undefined;
      if (s) return s;
      if (!r.surface) throw new Error("this run never opened a window; start a new run_task");
      if (r.surface.kind === "native") return NativeSurface.reopen(r.surface, r.window_hint, !!opts.type || !!r.require_original);
      // The user's own browser: reopen rebinds the original tab or refuses, never a replacement.
      if (r.surface.mode === "mine") return (await BrowserSurface.reopen(r.surface, claim)).surface;
      if (r.require_original) throw new Error("the original tab is unavailable; refusing to resume on a replacement");
      if (opts.type && r.surface.mode === "isolated") throw new Error("the original tab is gone; refusing to type into a fresh isolated tab");
      const re = await BrowserSurface.reopen(r.surface, claim);
      if (re.note) r.history.push(`(${re.note})`);
      return re.surface;
    }, async (s) => {
      if (opts.type) {
        if (opts.type.secret) {
          // Mark before even reading the field. A failed/partial type must not expose the result.
          r.secret_entry = true;
          r.final_view = undefined;
          r.top_candidates = [];
          r.screenshot = undefined;
          await save(r);
        }
        await s.observe(); // fresh field refs, under the app lock, not sent to Jev here
        if (existsSync(join(r.run_dir, "STOP"))) return "stopped";
        if (opts.type.secret) {
          await s.type(opts.type.text, opts.type);
          r.history.push(`the calling agent entered hidden text${opts.type.submit ? " and requested Enter" : ""}`);
          return "secret_entered";
        }
        const where = await s.type(opts.type.text, opts.type);
        r.history.push(`the calling agent typed ${JSON.stringify(opts.type.text)} into ${where}${opts.type.submit ? " and pressed Enter" : ""}`);
      }
      if (opts.guidance) r.pressed = {}; // the caller has looked and says what to do now
      r.history.push(opts.guidance ? `the calling agent says: ${opts.guidance}` : "the calling agent handed control back");
    });
  } finally { await releaseRun(); }
}

async function drive(
  r: RunRecord,
  open: (claim: (pid: number) => Promise<void>) => Promise<Surface>,
  prepare?: (surface: Surface) => Promise<"stopped" | "secret_entered" | void>,
  hooks?: RunHooks,
): Promise<RunRecord> {
  const started = performance.now();
  const log = (obj: unknown) => appendFile(join(r.run_dir, "steps.jsonl"), JSON.stringify(obj) + "\n");
  // Actions taken from each state seen in this drive. Coming back to an earlier state is not a cycle
  // (a playlist tick closes YouTube's dialog: the results page again, Dec 16); taking the same action
  // from it again is.
  const tried = new Map<string, Set<string>>();
  let volatile = new Set<string>();
  let release: (() => Promise<void>) | undefined;
  let surface: Surface | undefined;
  let stepsThisCall = 0;
  let lastObs: Observation | undefined;
  let preAction: Observation | undefined; // the view the last action was taken on
  const visionClicks: [number, number][] = []; // fractions of the window: no two presses in a row on one spot
  const visionPrev: { png?: Uint8Array; retried?: boolean } = {}; // screenshot before the last vision click
  let retriedStale = false;
  let openers: string[] = []; // menus opened on the way to the next command
  let lastPress: { id: string; before: string; after: string } | undefined; // the last press and the clickable elements around it // one fresh read + new decision per click when the element token went stale

  const timesWanted = async (p: NonNullable<RunRecord["pressed"]>[string], o: Observation, step: number) => {
    const shown = [...new Set(o.candidates.filter(isCommand).map((c) => c.label))].slice(0, 15);
    const a = await askAgain({ goal: r.goal, app: surface!.appName, title: o.title, history: r.history, label: p.label, change: p.change, pressed: p.count, justPressed: p.step === step - 1, shown });
    r.totals.jev_ms += a.ms;
    r.totals.input_tokens += a.inputTokens;
    await log({ step, repeat_of: p.label, pressed: p.count, ...a });
    return a;
  };

  /** The step before this one pressed a command that worked, and that press was all the goal asked for. */
  const finishedBy = async (o: Observation, step: number) => {
    const last = Object.values(r.pressed ?? {}).find((p) => p.step === step - 1);
    if (!last || r.success) return false;
    const a = await timesWanted(last, o, step);
    return a.probability <= 1 - SURE_OF_COUNT && !a.moreToDo;
  };

  let claimedPid: number | undefined;
  const claim = async (pid: number) => {
    if (!Number.isSafeInteger(pid) || pid < 1) throw new Error("could not identify the app's process (it may still be starting); try again");
    if (claimedPid === pid) return;
    if (claimedPid !== undefined) throw new Error("target app process changed during setup");
    release = await acquireAppLock(locksDir(), pid, r.run_id);
    claimedPid = pid;
  };

  // A matched success condition with caller text left untyped is not "done" (a form submitted half-empty).
  const matched = () => unusedInputs(r).length ? finish("unverified", "inputs_unused") : finish("done", "done");
  const finish = async (status: RunStatus, reason: StopReason, error?: string): Promise<RunRecord> => {
    try {
      r.status = status;
      r.reason = reason;
      if (status === "done") r.top_candidates = [];
      r.error = r.secret_entry && error ? "secret entry failed; check the field yourself before starting a new run" : error;
      r.totals.wall_ms = Math.round(r.totals.wall_ms + performance.now() - started);
      r.totals.jev_ms = Math.round(r.totals.jev_ms);
      r.totals.cua_ms = Math.round(r.totals.cua_ms);
      if (surface && release) r.surface = surface.ref();
      if (r.secret_entry) live.delete(r.run_id);
      else {
        if (lastObs) {
          r.final_view = finalView(lastObs, FINAL_VIEW_LINES, preAction);
          r.snapshot_id = lastObs.snapshotId;
          r.editable_fields = lastObs.fields;
        }
        if (!r.screenshot && !hooks?.noScreenshot && ((status === "handoff" && reason !== "completion_uncertain") || status === "error") && surface && release) {
          r.screenshot = await surface.screenshot(join(r.run_dir, `step-${r.totals.steps}.png`));
        }
      }
      await save(r);
      return r;
    } finally { await release?.(); }
  };

  try {
    let t = performance.now();
    surface = await open(claim);
    await claim(surface.pid);
    surface.setGoal?.(r.goal);
    live.set(r.run_id, surface);
    r.surface = surface.ref();
    if (existsSync(join(r.run_dir, "STOP"))) return finish("stopped", "stopped");
    const prepared = await prepare?.(surface);
    if (prepared) {
      r.totals.cua_ms += performance.now() - t;
      return prepared === "stopped" ? finish("stopped", "stopped") : finish("handoff", "secret_entered");
    }
    const expected = describeSuccess(r.success);
    let obs: Observation = await surface.observe();
    // (A one-step run has no later step to compare with.)
    if (surface.kind === "native" && r.options.maxSteps > 1 && !successMatches(r.success, obs)) {
      // Only native windows take a second sample to identify self-changing AX rows.
      const before = obs;
      obs = await surface.observe();
      volatile = volatileShapes(before.text, obs.text);
    }
    r.totals.cua_ms += performance.now() - t;

    let navigatedAt = r.steps.length ? -Infinity : performance.now();
    let obsAt = performance.now(); // when `obs` was read
    let lookedEmpty = false; // a look found nothing to click: offer the rest (then the menus) without it
    let planned: Decision | undefined; // the press after the last one, already decided with it
    let settleUntil = 0; // until when an action's follow-up (a confirmation) may still arrive
    while (true) {
      if (existsSync(join(r.run_dir, "STOP"))) return finish("stopped", "stopped");
      lastObs = obs;
      if (successMatches(r.success, obs)) return matched();
      if (stepsThisCall >= r.options.maxSteps) return finish("handoff", "step_budget");

      if (obs.candidates.length === 0 && r.options.vision !== "off" && surface.visionShot && surface.clickAt) {
        const res = await visionStep(r, surface, log, visionClicks, visionPrev, expected);
        stepsThisCall++;
        if (res.stop) return finish(res.stop.status, res.stop.reason);
        obs = res.obs!;
        continue;
      }
      const ask = (o: Observation) =>
        decide({ goal: r.goal, app: surface!.appName, title: o.title, url: o.url, expected, tree: o.text, history: r.history, candidates: o.candidates,
          lookahead: !expected && r.options.maxSteps - stepsThisCall > 1 });
      let d: Decision | undefined;
      const settleBy = performance.now() + PAGE_LOAD_BUDGET_MS;
      let loading = false; // the page was seen changing by itself during this step's decisions
      let view = { ...obs, candidates: [...obs.candidates.filter((c) => !(lookedEmpty && c.kind === "look")), ...inputOptions(r, obs)] };
      const named = namedInput(r, obs, hooks?.inputField);
      if (named) {
        view = { ...obs, candidates: [...view.candidates.filter((c) => c.id !== named.id), named] };
        d = { choice: named.id, confidence: 1, probabilities: { [named.id]: 1 }, inputTokens: 0, costUsd: 0, ms: 0, calls: 0 };
      }
      if (!d && hooks?.decided && stepsThisCall === 0 && view.candidates.filter((c) => c.id === hooks.decided!.id).length === 1) {
        const { id, confidence } = hooks.decided;
        planned = { choice: id, confidence, probabilities: { [id]: confidence }, inputTokens: 0, costUsd: 0, ms: 0, calls: 0 };
      }
      d ??= planned;
      planned = undefined;
      while (!d) {
        // Re-decide while the page keeps changing, until a decision lands on a view that held still;
        // past the load budget, act on the latest view (a page that never stops changing).
        if (!surface.watch || performance.now() >= settleBy) { d = await ask(view); break; }
        const pending = ask(view);
        let moved = await surface.watch(view, pending);
        const answer = await pending;
        // New elements alone don't invalidate pressing one Jev saw. They do invalidate a judgment
        // about what is missing: stopping, handing off, or scrolling to look further.
        const chosen = view.candidates.find((c) => c.id === answer.choice);
        const outcome = decideNext(answer, r.options.minConfidence);
        const aboutAbsence = !chosen || chosen.kind === "scroll_down" || chosen.kind === "scroll_up" || chosen.kind === "wait" || chosen.kind === "look" ||
          outcome !== "act";
        // A change elsewhere on the page doesn't make pressing what Jev chose stale (see keepsChoice).
        // The page changing by itself still counts as loading (a not-yet-ready control can drop a press);
        // it just doesn't make the choice stale when the chosen option is still offered.
        loading ||= moved !== "same";
        if (moved === "changed" && !aboutAbsence && chosen && surface.keepsChoice?.(view, chosen)) moved = "same";
        let later: Observation | undefined;
        if (moved === "same" || (moved === "grew" && !aboutAbsence)) {
          // Only a fresh navigation needs extra settling.
          const now = performance.now();
          const left = Math.min(obsAt + QUIET_AFTER_NAV_MS, navigatedAt + PAGE_LOAD_BUDGET_MS, settleBy) - now;
          // A still-loading page can drop a press its scripts handle (MDN's search button before hydration);
          // a link to another page navigates without them, so it is pressed at once. Not a same-page link
          // (`href="#"`, `#section`): those are often script-only controls.
          // Typing reads the field back before pressing Enter, so a field that drops it is caught there.
          const plainLink = !!chosen?.href && /^https?:/i.test(chosen.href) && pageOf(chosen.href) !== pageOf(obs.url);
          // Native controls work once shown (no page scripts to wait for): there, only a judgment about
          // absence waits for a window still filling in.
          const checksItself = plainLink || chosen?.kind === "type" || surface.kind === "native";
          if (left > 0 && (aboutAbsence || (loading && !checksItself)) && outcome !== "model_complete" && surface.awaitChange) {
            t = performance.now();
            later = await surface.awaitChange(left);
            r.totals.cua_ms += performance.now() - t;
          }
          if (!later) { d = answer; break; }
          loading = true;
        }
        r.totals.jev_ms += answer.ms;
        r.totals.input_tokens += answer.inputTokens;
        r.totals.cost_usd += answer.costUsd;
        await log({ discarded: answer.choice, snapshot_id: obs.snapshotId, reason: "the page changed while Jev was deciding" });
        t = performance.now();
        obs = lastObs = later ?? await surface.observe();
        obsAt = performance.now();
        r.totals.cua_ms += obsAt - t;
        if (successMatches(r.success, obs)) return matched();
        view = { ...obs, candidates: [...obs.candidates, ...inputOptions(r, obs)] };
      }
      // Judged complete with text still to type: an earlier, similar result was taken for this one ("X spoiler
      // free" showing, "X spoiler free movie review" asked for). Ask once more, saying so.
      if (hooks?.mustType && d.completion && d.completion.verdict === "complete" && decideNext(d, r.options.minConfidence) !== "act" && unusedInputs(r).some((i) => !keyedIn(r, i.text))) {
        const again = await decide({ goal: r.goal, app: surface.appName, title: obs.title, url: obs.url, expected, tree: obs.text, candidates: view.candidates,
          history: [...r.history, `not typed yet: ${unusedInputs(r).map((i) => JSON.stringify(i.text)).join(", ")}. What the screen shows is from before; the goal is not reached until this is typed`] });
        r.totals.jev_ms += d.ms;
        r.totals.input_tokens += d.inputTokens;
        r.totals.cost_usd += d.costUsd;
        await log({ discarded: d.choice, snapshot_id: obs.snapshotId, reason: "judged complete before the text was typed" });
        d = { ...again, completion: undefined };
        if (decideNext(d, r.options.minConfidence) !== "act") return finish("handoff", "not_typed");
      }
      // Nothing in the window fits: offer the app's menus (commands that have no button). Only then, so the
      // usual options aren't diluted; one more Jev call, on this path only.
      const firstOutcome = decideNext(d, r.options.minConfidence);
      const nothingFits = firstOutcome === "model_abstained" || firstOutcome === "low_confidence";
      // Not when the last command was all the goal asked for: nothing fits because it is done ("delete this note"
      // deleted it, then went through the File and Edit menus for 4 s; Dec 24).
      const allDone = nothingFits && !!surface.menuOptions && (await finishedBy(obs, r.totals.steps + 1));
      const menus = nothingFits && !allDone ? surface.menuOptions?.() ?? [] : [];
      if (menus.length) {
        const viaMenu = await ask({ ...view, candidates: menus });
        r.totals.jev_ms += d.ms;
        r.totals.input_tokens += d.inputTokens;
        r.totals.cost_usd += d.costUsd;
        await log({ discarded: d.choice, snapshot_id: obs.snapshotId, reason: "nothing in the window fit; asked about the app's menus" });
        d = viaMenu;
        view = { ...view, candidates: menus };
        // Opening a menu only lists its items (nothing is chosen), so the likeliest one is read even when Jev
        // is unsure (Resolve: Timeline 0.23 for "add a cross dissolve" stopped the run; it holds Add
        // Transition). Choosing an item still needs the usual confidence. At most 3 menus per step.
        const best = Object.entries(d.probabilities).filter(([id]) => menus.some((m) => m.id === id && m.path?.length === 1)).sort((a, b) => b[1] - a[1])[0];
        const unsure = decideNext(d, r.options.minConfidence);
        if (best && best[1] >= MENU_GUESS && (unsure === "model_abstained" || unsure === "low_confidence") && (surface.menusRead?.() ?? 0) < 3) {
          d = { ...d, choice: best[0], confidence: best[1] >= r.options.minConfidence ? best[1] : r.options.minConfidence };
        }
      }
      const fp = fingerprint(obs.text, volatile, surface.kind === "browser");
      r.snapshot_id = obs.snapshotId;
      const candidates = view.candidates;
      const step = ++r.totals.steps;
      stepsThisCall++;
      r.totals.jev_ms += d.ms;
      r.totals.input_tokens += d.inputTokens;
      r.totals.cost_usd += d.costUsd;
      const byId = new Map(candidates.map((c) => [c.id, c] as const));
      const top = topOf(d.probabilities);
      r.top_candidates = top.map(([id, p]) => {
        const c = byId.get(id);
        return c && surface!.kind === "native" ? { id, p, target: { role: c.role.replace(/^AX/, "").toLowerCase(), name: c.label } } : { id, p };
      });
      const { probabilities, ...rest } = d;
      const entry: StepLog = { step, snapshot_id: obs.snapshotId, candidates: candidates.length, decision: { ...rest, top }, ...(loading ? { page_loading: true } : {}) };
      const record = async () => {
        r.steps.push(entry);
        await log(entry);
        r.surface = surface!.ref();
        await save(r);
      };

      const decision = decideNext(d, r.options.minConfidence);
      const menu = r.menuPath;
      const replay = decision === "act" && menu?.dismissed && menu.url === obs.url && menu.ids.includes(d.choice);
      // A proposed replay is not evidence of failure. Wait read-only for confirmation;
      // if nothing arrives, report uncertainty rather than toggling the selection again.
      const outcome = replay ? "completion_uncertain" : decision;
      const left = settleUntil - performance.now();
      if (outcome !== "act" && outcome !== "model_complete" && left > 0 && surface.awaitChange) {
        t = performance.now();
        const later = await surface.awaitChange(left);
        r.totals.cua_ms += performance.now() - t;
        if (later) {
          await record();
          obs = later;
          obsAt = performance.now();
          continue;
        }
        settleUntil = 0;
      }
      if (outcome !== "act") {
        await record();
        // Nothing left to press right after a command that worked: finished, if that press was all the goal asked for
        // ("I couldn't find that" after a delete that went through made the user say it again).
        if (allDone || ((outcome === "model_abstained" || outcome === "low_confidence" || (outcome === "completion_uncertain" && !replay)) && (await finishedBy(obs, step)))) {
          return finish("unverified", "already_pressed");
        }
        return finish(outcome === "model_complete" ? "unverified" : "handoff", outcome);
      }

      const cand = byId.get(d.choice)!;
      // A list the tree can't read: the next step is decided from a screenshot.
      if (cand.kind === "look" && surface.visionShot && surface.clickAt && r.options.vision !== "off") {
        entry.action = { candidate: cand.id, kind: "look", ok: true, cua_ms: 0 };
        r.history.push(`looked at the ${cand.label.replace(/^look (in|at) the /, "")}, whose content can only be seen in a screenshot`);
        await record();
        const res = await visionStep(r, surface, log, visionClicks, visionPrev, expected);
        // Nothing in the picture to click for the goal: the command may be in the app's menus (Resolve's
        // split is Timeline > Razor; with "look" always on offer there, the menu fallback never came; Dec 19).
        if (res.stop && !lookedEmpty && (res.stop.reason === "low_confidence" || res.stop.reason === "model_abstained")) {
          lookedEmpty = true;
          r.history.push("the screenshot showed nothing to click for the goal");
          obs = await surface.observe();
          obsAt = performance.now();
          continue;
        }
        if (res.stop) return finish(res.stop.status, res.stop.reason);
        obs = res.obs!;
        obsAt = performance.now();
        continue;
      }
      lookedEmpty = false;
      const fromHere = tried.get(fp) ?? new Set<string>();
      if (fromHere.has(cand.id) && cand.kind !== "scroll_down" && cand.kind !== "scroll_up" && !successMatches(r.success, obs)) {
        await record();
        return finish("handoff", "no_progress");
      }
      // About to press something that already worked, or to reopen the menu it was in: only if the goal asks for
      // it that many times. The screen can't settle this ("delete the current note": the next note is current now).
      const key = commandKey(cand);
      const latest = Object.values(r.pressed ?? {}).sort((a, b) => b.step - a.step)[0];
      const repeats = isCommand(cand) ? r.pressed?.[key] : undefined;
      // The same command under another name (the button "Delete Note", then Edit > Delete) counts together.
      const alike = isCommand(cand) ? Object.values(r.pressed ?? {}).filter((p) => sameCommand(p.label, cand.label)).sort((a, b) => b.step - a.step) : [];
      const twin = repeats ? undefined : alike[0];
      const reopens = !repeats && !twin && latest?.openers.includes(key) ? latest : undefined;
      const total = alike.reduce((n, p) => n + p.count, 0);
      const earlier = (repeats ?? twin) ? { ...(repeats ?? twin)!, count: total, step: alike[0]!.step } : reopens;
      if (earlier && !successMatches(r.success, obs)) {
        const a = await timesWanted(earlier, obs, step);
        // Another item of the same menu may be next; the command itself is still checked when it comes up.
        if (!a.again && !((reopens || twin) && a.moreToDo)) {
          await record();
          const sure = a.probability <= 1 - SURE_OF_COUNT && !a.moreToDo && !r.success;
          return finish(sure ? "unverified" : "handoff", sure ? "already_pressed" : "completion_uncertain");
        }
      }
      if (hooks?.onAction) {
        try { hooks.onAction({ step, kind: cand.kind, label: cand.label, frame: surface.frameOf?.(cand) }); } catch {}
      }
      t = performance.now();
      const act = await surface.act(cand);
      const cuaMs = performance.now() - t;
      r.totals.cua_ms += cuaMs;
      entry.action = { candidate: cand.id, kind: cand.kind, ok: act.ok, message: act.message, cua_ms: Math.round(cuaMs) };
      if (act.ok && cand.input) r.inputs_used = [...(r.inputs_used ?? []), cand.input.slot];
      const label = cand.input ? `typed the caller's text ${JSON.stringify(cand.input.text)} into the field "${cand.label}"${cand.input.submit ? " and pressed Enter" : ""}`
        : cand.kind === "find_link" ? `looked for link "${cand.label}"`
        : cand.kind === "click" ? `pressed "${cand.label}"` : cand.kind === "open" ? `opened "${cand.label}"`
        : cand.kind === "wait" ? "waited for the page to finish loading"
        : cand.kind === "menu" ? (cand.path!.length === 1 ? `opened the ${JSON.stringify(cand.label)} menu` : `chose the menu item ${cand.path!.join(" > ")}`)
        : cand.kind === "scroll_down" ? "scrolled down" : "scrolled up";
      const verb = `${label}${cand.kind === "find_link" && act.message ? `: ${act.message}` : ""}${act.ok && act.newTab ? ` (it opened in a new tab, ${JSON.stringify(act.newTab)}; working in that tab now)` : ""}`;
      if (!act.ok && act.retryable && !retriedStale) {
        retriedStale = true;
        await record();
        // Nothing was pressed (the element moved or changed just before the click): this look-again isn't a
        // step. With a one-step budget (a voice "click X") the refusal used to end the run unpressed.
        stepsThisCall--;
        t = performance.now();
        obs = lastObs = await surface.observe();
        r.totals.cua_ms += performance.now() - t;
        continue;
      }
      if (!act.ok || !act.obs) {
        r.history.push(`tried: ${verb}, but the action failed`);
        await record();
        return finish("handoff", "action_failed");
      }
      tried.set(fp, fromHere.add(cand.id));
      // The same control pressed twice in a row, the second press undoing the first (a menu opened, then
      // closed): a toggle, not progress. Clickable elements compared with numbers blanked, so a ticking
      // timer (a YouTube ad's countdown) doesn't hide the round trip; a stepper ("+": Qty 1 -> 2 -> 3)
      // doesn't fire, its first press adds or removes nothing. Seen: Settings pressed 15 times during an ad.
      const keysNow = clickKeys(act.obs.candidates);
      const keysBefore = clickKeys(obs.candidates);
      if (lastPress?.id === cand.id && lastPress.before !== lastPress.after && keysNow === lastPress.before) {
        r.history.push(`${label}: that undid the previous press of the same control (it opens and closes the same thing)`);
        entry.action.message = "toggled back";
        obs = lastObs = act.obs;
        await record();
        return finish("handoff", "no_progress");
      }
      lastPress = { id: cand.id, before: keysBefore, after: keysNow };
      if (surface.kind === "browser") trackMenu(r, obs, cand, act.obs);
      const oldTitle = obs.title;
      const oldUrl = obs.url;
      // A same-page click's confirmation can still arrive (a "Saved" note after a picker closes). A click
      // that opened another page has had its effect: waiting there for more only delays the handoff.
      settleUntil = surface.kind === "browser" && cand.kind === "click" && act.obs.url === oldUrl ? performance.now() + PAGE_LOAD_BUDGET_MS : 0;
      const before = obs;
      preAction = before;
      obs = act.obs;
      lastObs = obs;
      obsAt = performance.now();
      if (obs.url !== oldUrl || (!!obs.title && obs.title !== oldTitle)) navigatedAt = obsAt;
      retriedStale = false;
      const next = fingerprint(obs.text, volatile, surface.kind === "browser");
      const titleChanged = !!obs.title && obs.title !== oldTitle;
      entry.changed = titleChanged || next !== fp || act.moved === true;
      const unchanged = cand.kind === "scroll_down" || cand.kind === "scroll_up"
        ? " (nothing changed: already at the end in that direction)"
        : cand.kind === "wait" ? " (the page did not change; waiting here is no longer offered)" : " (nothing visibly changed)";
      // Without a navigation, say what actually changed. A press that a not-yet-ready page ignored can
      // still be followed by the page's own changes, so "something changed" proves nothing; the elements
      // that came and went let Jev judge whether this action did what it should.
      const menuDismissed = surface.kind === "browser" && isMenuItem(cand) && r.menuPath?.dismissed &&
        !obs.candidates.some(isMenuItem);
      const transition = titleChanged ? ` (window title changed from ${JSON.stringify(oldTitle)} to ${JSON.stringify(obs.title)})`
        : surface.kind === "browser" && obs.url === oldUrl && cand.kind !== "scroll_down" && cand.kind !== "scroll_up" ? describeChange(before, obs) : "";
      // A page still changing by itself (loading, hydrating) can drop a press, and its own changes
      // then look like the press's effect. Say so, so Jev doesn't count it as done. A navigation
      // (new URL or title) is its own evidence.
      const unsure = loading && !menuDismissed && entry.changed && !titleChanged && obs.url === oldUrl &&
        cand.kind !== "scroll_down" && cand.kind !== "scroll_up" && cand.kind !== "wait"
        ? " (the page was still loading and changing by itself, so it is unclear whether this took effect)" : "";
      const effect = menuDismissed ? " (the menu closed after this selection)" : "";
      if (cand.kind === "type") { r.pressed = {}; openers = []; } // new text: the same button now acts on something else
      else if (entry.changed && !unsure && act.ok) {
        const opened = cand.kind === "menu" ? cand.path!.length === 1
          : cand.kind === "click" && obs.candidates.some((c) => /^menuitem/.test(shortRole(c.role)) && !before.candidates.some((b) => b.id === c.id));
        if (opened) openers.push(key);
        else if (isCommand(cand)) {
          r.pressed = { ...r.pressed, [key]: { label: cand.label, count: (r.pressed?.[key]?.count ?? 0) + 1, change: titleChanged ? transition + describeChange(before, obs) : transition || describeChange(before, obs), step, openers } };
          openers = [];
        }
      }
      r.history.push(`${verb}${effect}${entry.changed ? transition + unsure : effect ? "" : unchanged}`);
      try { hooks?.onStep?.({ step, text: r.history.at(-1)! }); } catch {}
      await record();

      if (!r.success && hooks?.matchesAfter?.(before, cand, obs)) return matched();

      // No progress: two no-op actions in a row. (A cycle, the same action again from a state already
      // acted on, is caught before acting, above.)
      // The next press was decided with this one: made without asking again when this one visibly worked and
      // the same page or window still offers it. Anything else (a new page, a dialog, no effect) is asked about.
      if (d.then && d.then.confidence >= FOLLOW_UP_CONFIDENCE && entry.changed && !loading && obs.url === oldUrl && !titleChanged && !r.success &&
          obs.candidates.filter((c) => c.id === d!.then!.id).length === 1) {
        planned = { choice: d.then.id, confidence: d.then.confidence, probabilities: { [d.then.id]: d.then.confidence }, inputTokens: 0, costUsd: 0, ms: 0, calls: 0 };
      }
      const noops = r.steps.slice(-2).filter((s) => s.changed === false).length;
      if (noops >= 2 && !successMatches(r.success, obs)) {
        return finish("handoff", "no_progress");
      }
    }
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    // Cua does not read browser pages (new tab, settings) or a page it cannot tie to a site.
    if (/browser_origin_outside_scope/.test(message)) {
      return finish("error", "error", "the tab shows a page Cua's browser tools cannot read (a browser page such as a new tab or settings). " +
        "To work on a website, start a run with its url: it opens in a new tab.");
    }
    if (e instanceof NeedsUserError) return finish("error", "needs_user", message);
    return finish("error", "error", message);
  }
}

/** Elements and text fields that appeared / disappeared between two views of the same page, briefly. */
export function describeChange(before: Observation, after: Observation, show = 3): string {
  const names = (o: Observation) => {
    const m = new Map<string, number>();
    const add = (k: string) => m.set(k, (m.get(k) ?? 0) + 1);
    for (const c of o.candidates) if (c.kind === "click" || c.kind === "open") add(`${shortRole(c.role)} ${JSON.stringify(c.label)}`);
    for (const f of o.fields ?? []) add(`text field ${JSON.stringify(f)}`);
    return m;
  };
  const a = names(before), b = names(after);
  const diff = (x: Map<string, number>, y: Map<string, number>) =>
    [...x].flatMap(([k, n]) => Array<string>(Math.max(0, n - (y.get(k) ?? 0))).fill(k));
  const list = (xs: string[]) => xs.slice(0, show).join(", ") + (xs.length > show ? ` and ${xs.length - show} more` : "");
  const added = diff(b, a), gone = diff(a, b);
  if (!added.length && !gone.length) return " (the page changed, but no element appeared or disappeared)";
  return ` (${added.length ? `appeared: ${list(added)}` : "nothing new appeared"}; ${gone.length ? `gone: ${list(gone)}` : "nothing disappeared"})`;
}

/**
 * One step decided from a screenshot (the tree had nothing to click). Jev answers, on the image,
 * whether to click / stop, and where. We click the box centre with the capture id it was chosen on.
 * Tree-based no-progress detection does not apply (the tree is empty); instead three clicks on the
 * same spot in a row count as no progress. Box confidence is logged but not gated on: in tests it
 * was 0.42–0.5 on correct boxes.
 */
async function visionStep(
  r: RunRecord,
  surface: Surface,
  log: (o: unknown) => Promise<void>,
  clicks: [number, number][],
  prev: { png?: Uint8Array; retried?: boolean },
  expected?: string,
): Promise<{ obs?: Observation; stop?: { status: RunStatus; reason: StopReason } }> {
  let t = performance.now();
  const shot = await surface.visionShot!();
  r.totals.cua_ms += performance.now() - t;
  // Off by default (owner, Nov 23: no measured benefit, ~35% slower). JEVDRIVE_VISION_PREV=1 sends the pair.
  const usePrev = process.env.JEVDRIVE_VISION_PREV === "1";
  const d = await decideVision({
    goal: r.goal,
    app: surface.appName,
    title: surface.ref().title,
    expected,
    history: r.history,
    png: shot.png,
    previousPng: usePrev ? prev.png : undefined,
  });
  const step = ++r.totals.steps;
  // Keep what Jev looked at, for replay and debugging (local run folder only).
  const screenshot = join(r.run_dir, `vision-step-${step}.png`);
  await write(screenshot, shot.png);
  r.totals.jev_ms += d.ms;
  r.totals.input_tokens += d.inputTokens;
  r.totals.cost_usd += d.costUsd;
  const top = topOf(d.probabilities);
  r.top_candidates = top.map(([id, p]) => ({ id, p }));
  const { probabilities, box, boxConfidence, ...rest } = d;
  const entry: StepLog = {
    step,
    snapshot_id: shot.captureId,
    candidates: 0,
    decision: { ...rest, top, vision: { box, box_confidence: boxConfidence } },
  };
  r.model = `${JEV_MODEL} + ${VISION_MODEL} (vision)`;
  const record = async () => {
    r.steps.push(entry);
    await log(entry);
    r.surface = surface.ref();
    await save(r);
  };

  const next = decideNext(d, r.options.minConfidence);
  if (next !== "act") {
    r.screenshot = screenshot;
    await record();
    return { stop: { status: next === "model_complete" ? "unverified" : "handoff", reason: next } };
  }

  // Jev's own confidence in where to click. Labelled past clicks (Dec 19): wrong ones at 0.21 (a screenshot
  // file instead of the video asked for) and 0.44 (the gap beside Pause); right ones at 0.27, 0.66 and 0.9+.
  if (boxConfidence !== null && boxConfidence < MIN_BOX_CONFIDENCE) {
    r.history.push(`did not click: unsure where on the screen the goal's target is (${boxConfidence.toFixed(2)})`);
    r.screenshot = screenshot;
    await record();
    return { stop: { status: "handoff", reason: "low_confidence" } };
  }
  const fx = (box.left + box.right) / 2;
  const fy = (box.top + box.bottom) / 2;
  const where = `${describeSpot(fx, fy)} (${Math.round(fx * 100)}% across, ${Math.round(fy * 100)}% down)`;
  // Never press the same spot twice in a row. A screenshot can't tell "the press did nothing" from "the app
  // hasn't caught up yet" (hover effects and animations change pixels either way), and a second press on a
  // toggle undoes the first (Spotify: Play pressed 3 times, play/pause/play, Dec 18). The caller checks and
  // resumes if another press is really needed; a resume starts a new drive.
  const last = clicks.at(-1);
  if (last && Math.abs(last[0] - fx) < 0.03 && Math.abs(last[1] - fy) < 0.03) {
    r.history.push(`did not press ${where} again: the previous action pressed the same spot, and the app may not have caught up yet; a second press can undo the first (a toggle such as Play/Pause)`);
    r.screenshot = screenshot;
    await record();
    return { stop: { status: "handoff", reason: "no_progress" } };
  }
  const x = Math.round(fx * shot.width);
  const y = Math.round(fy * shot.height);
  t = performance.now();
  const act = await surface.clickAt!(x, y, shot.captureId);
  const cuaMs = performance.now() - t;
  r.totals.cua_ms += cuaMs;
  entry.action = { candidate: "vision:click", kind: "click", ok: act.ok, message: act.message, cua_ms: Math.round(cuaMs), at: [x, y] };
  if (!act.ok && act.retryable && !prev.retried) {
    // Transient: look again (new screenshot, new decision) instead of handing off. Once per click.
    prev.retried = true;
    await record();
    return { obs: await surface.observe() };
  }
  if (!act.ok || !act.obs) {
    r.history.push(`tried to click ${where}, but the click failed`);
    await record();
    return { stop: { status: "handoff", reason: "action_failed" } };
  }
  r.history.push(`clicked ${where}`);
  await record();
  prev.png = shot.png;
  prev.retried = false;

  clicks.push([fx, fy]);
  return { obs: act.obs };
}

function describeSpot(fx: number, fy: number): string {
  const v = fy < 0.2 ? "top" : fy > 0.8 ? "bottom" : "middle";
  const h = fx < 0.33 ? "left" : fx > 0.67 ? "right" : "center";
  return `an element in the ${v === "middle" && h === "center" ? "center" : `${v} ${h}`} of the window`;
}

// ---- what the calling agent sees -------------------------------------------------------------

const ACT_YOURSELF =
  "Call resume with `type` ({text, field?, submit?, secret?}) to have jevdrive type your text, or with `guidance`. " +
  "Or act with your own GUI tool (native apps: surface.pid/window_id, top_candidates[].target role+name), then resume.";

const NEXT: Record<StopReason, string> = {
  done: "The current UI matched the supplied success condition.",
  // Callers with a second GUI tool re-checked the window with it (2 extra calls, ~6–10 s) although
  // final_view already showed the result. final_view is a fresh read of the window, not Jev's opinion.
  not_typed: "The text to type was not typed: no place for it was found on this screen.",
  inputs_unused: "The success condition matched, but some of your inputs were never typed (see inputs_unused): the task may have finished without them, e.g. a form submitted with empty fields. Check final_view.",
  model_complete: "Jev judged the goal complete (no independent success check). Use steps_taken and final_view together. If the requested final action produced the expected UI change, don't reopen it just to check. If evidence contradicts completion or work remains, resume with guidance.",
  already_pressed: "The last command in steps_taken was pressed and changed the window, and the goal does not ask for it again, so the run stopped instead of repeating it. Check final_view; do not repeat it just because the app now shows the next item. If work remains, resume with guidance.",
  completion_uncertain: `Jev could not confidently choose between stopping and continuing. Use final_view and top_candidates. ${ACT_YOURSELF}`,
  low_confidence: `Jev was unsure; see top_candidates and the screenshot. ${ACT_YOURSELF}`,
  model_abstained: `Jev found no suitable element; the next step may need typed text. ${ACT_YOURSELF}`,
  no_progress: `Actions stopped changing the window or it went in a cycle. ${ACT_YOURSELF}`,
  step_budget: "The step budget ran out. Call resume to continue, or narrow the goal.",
  action_failed: `Cua Driver could not perform the chosen action. ${ACT_YOURSELF}`,
  secret_entered: "Automation stopped for secret input. Check the field yourself and clear any sensitive content from the UI before starting a new run. This run cannot resume.",
  stopped: "The run was stopped on request. Call resume to continue.",
  error: "Something failed (see error). Fix it, then call resume.",
  needs_user: "Only the user can fix this: tell them what `error` says, and start a new run_task once they have. Don't work around it with another app or browser mode; it fails the same way. " +
    "If the task doesn't need the user's own logins, browser \"isolated\" (a fresh browser profile) works without this step.",
};

const FINAL_VIEW_LINES = 40;

/** What a window or page shows, as lines of text (title first). For answering questions about the screen. */
export function screenText(o: Observation, lines = 150): string[] {
  if (o.url === undefined) return finalView(o, lines);
  // Pages: every named element in page order (links carry most of the text on many pages).
  const named = [...o.text.matchAll(/^\s*- (\w+) "([^"]+)"/gm)].map((m) => `${m[1] === "link" ? "link: " : ""}${m[2]!.trim()}`);
  return [`${o.title} (${o.url})`, ...dedupe(named)].slice(0, lines);
}

function viewLines(o: Observation): string[] {
  if (o.url !== undefined) {
    // Browser: the page and its visible headings / text (outline rows with a quoted name).
    const grab = (role: string) => [...o.text.matchAll(new RegExp(`^\\s*- ${role} "([^"]+)"`, "gm"))].map((m) => m[1]!.trim());
    return [`${o.title} (${o.url})`, ...dedupe([...grab("heading"), ...grab("statictext"), ...grab("text")])];
  }
  return [o.title, ...dedupe(visibleText(o.text).map((t) => t.trim()).filter(Boolean))];
}

/** The window's text, title first. Text that appeared since the last action comes next: the evidence of
 * what it did (YouTube's "Saved to randoms" toast sat past the first 40 lines of a watch page, so the
 * agent saw no proof and checked again, Dec 17). */
function finalView(o: Observation, lines = FINAL_VIEW_LINES, before?: Observation): string[] {
  const [title, ...rest] = viewLines(o);
  if (!before) return [title!, ...rest].slice(0, lines);
  const seen = new Set(viewLines(before));
  const fresh = rest.filter((l) => !seen.has(l) && l.length <= 120).slice(0, 8);
  return dedupe([title!, ...fresh, ...rest]).slice(0, lines);
}

const dedupe = (xs: string[]) => [...new Set(xs)];

function unusedInputs(r: RunRecord): RunInput[] {
  return (r.inputs ?? []).filter((_, slot) => !r.inputs_used?.includes(slot));
}

/** The text went in through on-screen keys ("67*69" pressed as 6, 7, Multiply, 6, 9 in Calculator, which has no
 * text field): its letters and digits, in order. */
function keyedIn(r: RunRecord, text: string): boolean {
  const chars = (text.toLowerCase().match(/[\p{L}\p{N}]/gu) ?? []).join("");
  const keys = r.steps.map((s) => s.action?.ok ? /^button:([\p{L}\p{N}])(?:[@#]|$)/u.exec(s.action.candidate)?.[1] ?? "" : "").join("").toLowerCase();
  return !!chars && keys.endsWith(chars);
}

/** Compact, structured result for the calling agent (MCP tool result / CLI stdout). */
export function summarize(r: RunRecord) {
  let next = r.secret_entry ? NEXT.secret_entered : r.status === "done" && !r.success ? NEXT.model_complete : r.reason ? NEXT[r.reason] : "Run in progress; call status again.";
  if (r.menuPath?.dismissed && r.reason === "completion_uncertain") {
    next = "A menu selection was attempted and the menu closed. Check final_view for confirmation. Do not repeat the action or reopen the menu; if the result is unclear, report it as unconfirmed.";
  }
  if (r.reason === "error" && !r.surface) next = "Failed before any window was opened (see error). Fix it, then start a new run_task; this run cannot resume.";
  if (r.status === "handoff" && !r.secret_entry && r.editable_fields) {
    next += r.editable_fields.length === 0
      ? " No text field is visible now, so `type` would fail; use guidance or act yourself first."
      : " When a task needs text you already know, pass it in run_task `inputs` up front to skip this handoff.";
  }
  return {
    run_id: r.run_id,
    status: r.status === "done" && !r.success ? "unverified" : r.status,
    reason: r.reason === "done" && !r.success ? "model_complete" : r.reason,
    ...(r.error ? { error: r.error } : {}),
    next,
    goal: r.goal,
    app: r.app,
    surface: r.surface,
    snapshot_id: r.snapshot_id,
    success: r.success,
    completion: r.reason === "model_complete" || r.reason === "completion_uncertain" ? r.steps.at(-1)?.decision.completion : undefined,
    final_view: r.final_view,
    ...(r.reason === "inputs_unused" ? { inputs_unused: unusedInputs(r) } : {}),
    ...(r.status === "handoff" && r.editable_fields ? { editable_fields: r.editable_fields } : {}),
    steps_taken: r.history,
    top_candidates: r.top_candidates,
    screenshot: r.screenshot,
    totals: { ...r.totals, cost_usd: Number(r.totals.cost_usd.toFixed(6)) },
    model: r.model,
    run_dir: r.run_dir,
  };
}

/** The window's clickable elements as one comparable string, numbers blanked (see the toggle check). */
function clickKeys(cands: Candidate[]): string {
  return cands.filter((c) => c.kind === "click" || c.kind === "open")
    .map((c) => `${c.role}:${c.label.replace(/\d+(?:[.,:]\d+)*/g, "#")}`).sort().join("\n");
}
