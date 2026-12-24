// A voice session: speech in, work done while the user talks. Commands from the planner run one after
// another (each builds on the last: open the browser, then the site, then search). The UI gets an event
// for every command and step, including where each click lands, so its cursor can fly there.
//
// Voice is attended: the window being worked on comes to the front (the user watches it happen).
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import * as cua from "../driver/cua";
import { loadKeyIntoEnv } from "../config";
import { homedir } from "node:os";
import { join } from "node:path";
import { clearDeadLocks } from "../loop/lock";
import { requestStop, screenText, startRun, summarize, type RunHooks } from "../loop/run";
import { BrowserSurface, checkOwnBrowser, type DrawStep } from "../surface/browser";
import { sleep } from "../util/rt";
import { simpleCommand } from "./route";
import { NativeSurface } from "../surface/native";
import { CHROMIUM_BROWSERS, resolveBrowser } from "../surface/browsers";
import type { Observation, Surface } from "../surface/types";
import { makeBrain, type Brain, type Turn } from "./brain";
import pkg from "../../package.json";
import { behaviour, parseLine, searchQuery, searchTask, systemPrompt, Utterance, type Command } from "./planner";
import { inUse, reachableModels, tryBrain } from "./models";
import { applyChange, planChange, readPrompts, readSettings, watchSelf, withDefaults, type Settings } from "./self";
import { scrollIntent, scrollList } from "./scroll";
import { cancelBrowserAlert } from "./browser-alert";
import { appAliases, appAt, clause, literalSearch, namedControl, quickCommand, searchResult, words } from "./reflex";

const run = promisify(execFile);

/** Testing: browser work goes to a fresh Cua-launched Chrome profile instead of the user's own browser. */
const ISOLATED = process.env.JEVDRIVE_VOICE_BROWSER === "isolated";
/** Screenshots the brain may ask for per request, and the width they are scaled to (pixels). */
const MAX_LOOKS = 3;
const LOOK_WIDTH = 1280;

export type VoiceEvent = Record<string, unknown> & { type: string };

interface App { name: string; bundle_id?: string; pid?: number; running?: boolean; active?: boolean; launch_path?: string }

interface Entry { said: string; navigation?: string; commands: { cmd: Command; status: string; note?: string }[]; looks?: number; handedOver?: boolean; explained?: boolean }

export class VoiceSession {
  private brain: Brain;
  private apps: App[] = [];
  private system = "";
  /** Where tasks run: the app (and browser tab) the last command worked in. */
  private target?: { app: string; surface?: Surface };
  /** The app whose last command was select all: a delete right after it is meant for that selection. */
  private selectedAll?: number;
  private front?: { app: string; title?: string; pid: number; windowId: number };
  private readonly localPages = new WeakMap<Command, { surface: BrowserSurface; url: string }>();
  private queue: { cmd: Command; request: Entry; entry: Entry["commands"][number]; id: number }[] = [];
  private busy = false;
  private current?: { id: number; runId?: string; stopped?: boolean; reflex?: boolean };
  private utterance?: Utterance;
  private utterances = 0;
  private commands = 0;
  private history: Entry[] = [];
  private lastResult?: string;
  private t0 = performance.now();
  private aliases = new Map<string, string>();
  /** Browsers macOS doesn't let Cua work inside (no per-app grant yet). */
  private blocked = new Set<string>();

  /** Apps a reflex opened for words not planned yet, and how many words had been said by then. It covers only
   * those words: once they are planned it is forgotten, so "go back to Brave" later in the same hold is a new
   * instruction (Dec 24: it was dropped as "already opened" with Spotify in front). */
  private reflexApps = new Map<string, number>();
  /** Clickable labels of the window work happens in, read while idle (for click reflexes). */
  private view?: { app: string; labels: string[]; surface: Surface; searchUrl?: string; obs: Observation };
  /** What a simple command presses, picked on `view` while the user was still pausing. */
  private picks = new WeakMap<Command, { id: string; confidence: number }>();
  private readVersion = 0;

  /** What the system prompt says besides the brain (kept to rebuild it when the brain changes). */
  private prompt?: Omit<Parameters<typeof systemPrompt>[0], "brain" | "settings" | "system" | "append">;
  private about = "";
  /** settings.json as last applied (to tell what changed), and the user's words behind each `self`. */
  private applied = "";
  private brainInUse = "";
  private unwatch?: () => void;
  private readonly commandWords = new WeakMap<Command, string>();

  constructor(private readonly emit: (e: VoiceEvent) => void, brain?: Brain) {
    loadKeyIntoEnv();
    this.brain = brain ?? makeBrain();
    this.brainInUse = JSON.stringify(inUse().config);
  }

  private send(e: VoiceEvent): void {
    this.emit({ ...e, t: Math.round(performance.now() - this.t0) });
  }

  /** Warm everything a first command needs: Cua session, app list, brain connection. */
  async start(): Promise<void> {
    const { apps } = await cua.call<{ apps: App[] }>("list_apps");
    this.apps = apps.filter((a) => a.name);
    this.aliases = appAliases(this.apps);
    const names = [...new Set(this.apps.map((a) => a.name))].sort((a, b) => a.localeCompare(b));
    const browsers = CHROMIUM_BROWSERS.filter((b) => this.apps.some((a) => a.bundle_id === b.bundleId)).map((b) => b.name);
    const os = await run("sw_vers", ["-productVersion"]).then((r) => `macOS ${r.stdout.trim()}`, () => "macOS");
    this.prompt = {
      host: process.env.JEVDRIVE_VOICE_HOST || "jevdrive voice, a voice assistant run from the command line",
      engine: `jevdrive ${pkg.version}`,
      os, apps: names, browsers,
    };
    this.about = await this.brain.about();
    this.buildPrompt();
    const cleared = await clearDeadLocks(join(homedir(), ".jevdrive", "locks"));
    if (cleared.length) this.send({ type: "note", message: `removed ${cleared.length} lock(s) left by an engine that was killed` });
    await this.refreshFront();
    this.send({ type: "ready", brain: this.brain.label, apps: names.length });
    await this.reload();
    try { this.unwatch = watchSelf(() => void this.reload(true)); } catch (e) { this.send({ type: "note", message: `can't watch the settings folder: ${plainError(e)}` }); }
    void this.checkBrowsers();
  }

  /** Switch to another brain (the user picked a model). Work already planned keeps its brain. */
  async useBrain(brain: Brain): Promise<void> {
    this.brain = brain;
    this.brainInUse = JSON.stringify(inUse().config);
    this.about = await brain.about();
    this.buildPrompt();
  }

  /** The settings in force: settings.json, defaults, and the provider and model in use. */
  settings(): Partial<Settings> {
    const { kind, config } = inUse();
    return withDefaults({ provider: kind, model: config.model ?? this.brain.label.split("/").slice(1).join("/"), ...readSettings().settings });
  }

  /** The built-in behaviour prompt: what a new SYSTEM.md starts from. */
  get builtIn(): string {
    return behaviour(this.prompt?.host ?? "ultraclicky");
  }

  private buildPrompt(): void {
    if (!this.prompt) return;
    const { provider: _p, model: _m, effort: _e, ...rest } = this.settings();
    this.system = systemPrompt({ ...this.prompt, brain: this.about, settings: Object.entries(rest).map(([k, v]) => `${k} ${v}`).join(", "), ...readPrompts() });
  }

  /** The files in ~/.ultraclicky as they are now: the app is told the settings, another model is switched to,
   * and the prompt is built again. `edited`: the files just changed (a mistake in them is said). */
  async reload(edited = false): Promise<void> {
    const { problem } = readSettings();
    if (edited && problem) this.send({ type: "say", text: `${problem}, so I kept what I had.` });
    const now = this.settings(), text = JSON.stringify(now);
    if (JSON.stringify(inUse().config) !== this.brainInUse) {
      await this.useBrain(makeBrain());
      this.send({ type: "brain_changed", label: this.brain.label });
    } else this.buildPrompt();
    if (text !== this.applied) { this.applied = text; this.send({ type: "settings", settings: now }); }
  }

  /** "Switch to Haiku", "make your text bigger", "remember ...": a separate call works out the change from the
   * user's words alone (self.ts), a new model is tried before it is used, then the files are written. */
  private async changeSelf(cmd: Command, id: number): Promise<string> {
    const said = this.commandWords.get(cmd) ?? "";
    const stopped = () => !!this.current?.stopped;
    const say = (text: string) => { this.send({ type: "say", id, text }); return text; };
    const was = this.settings();
    const { models, info, missing } = await reachableModels();
    let change;
    try {
      change = await planChange(this.brain, {
        said: [...this.history.map((e) => e.said).filter(Boolean).slice(-4, -1), said], settings: was, builtIn: this.builtIn, models, missing,
      }, AbortSignal.timeout(30_000));
    } catch (e) {
      say("I couldn't work out that change, so nothing is different.");
      return `not changed: ${plainError(e)}`;
    }
    if (stopped()) return "stopped before anything changed";
    const s = change.settings ?? {};
    let blind = false;
    if (s.provider !== undefined || s.model !== undefined || s.effort !== undefined) {
      // The same model on the ChatGPT plan costs nothing per call: OpenRouter only when it was asked for.
      const onPlan = s.provider === "openrouter" && !/open ?router/i.test(said) ? s.model?.split("/").pop() : undefined;
      if (onPlan && info.chatgpt?.some((m) => m.id === onPlan)) { s.provider = "chatgpt"; s.model = onPlan; }
      const next = { ...readSettings().settings, ...s }, provider = next.provider ?? inUse().kind;
      if (s.provider !== undefined || s.model !== undefined) {
        const list = info[provider];
        const model = next.model ?? "";
        const named = (change.model_name ?? "").toLowerCase().replace(/[^a-z0-9]/g, "");
        if (s.model !== undefined && !(named && model.toLowerCase().replace(/[^a-z0-9]/g, "").includes(named))) return `not changed: ${say(`I couldn't tell which model you mean, so I'm still on ${was.model}.`)}`;
        if (!list || (list.length && !list.some((m) => m.id === model))) return `not changed: ${say(`I can't find ${model || "that model"} among the models I can use, so I'm still on ${was.model}.`)}`;
        blind = list.find((m) => m.id === model)?.image === false;
        s.provider = provider;
        s.model = model;
      }
      try { await tryBrain({ ...next, ...s }); } catch (e) {
        return `not changed (${plainError(e).slice(0, 200)}): ${say(`${s.model ?? next.model ?? "That"} didn't work: ${whyNoAnswer(e)}. I'm still on ${was.model}.`)}`;
      }
      if (stopped()) return "stopped before anything changed";
    }
    let result: ReturnType<typeof applyChange>;
    try { result = applyChange(change, this.builtIn); } catch (e) {
      say("I couldn't make that change, so nothing is different.");
      return `not changed: ${plainError(e)}`;
    }
    await this.reload();
    const text = change.say?.trim() || (result === "changed" ? "Done." : "Nothing to change.");
    say(blind ? `${text} It can't see your screen, though.` : result === "nothing" && change.undo ? "There's nothing to undo." : text);
    return `${result === "changed" ? "changed" : "not changed"}: ${text}`;
  }

  get brainLabel(): string {
    return this.brain.label;
  }

  // ---- speech in ----------------------------------------------------------------------------

  /** Push-to-talk pressed: a new utterance. Work already running keeps running. */
  begin(): void {
    // A request the user already finished keeps planning (its last command may still be on the way).
    if (this.utterance && !this.utterance.heard) this.utterance.close();
    // Wakes an idle brain while the user speaks (terra after 30 min idle: 4.9 s cold, 1.3 s warmed).
    this.brain.warm(this.system);
    const id = ++this.utterances;
    this.t0 = performance.now();
    const entry: Entry = { said: "", commands: [] };
    this.history.push(entry);
    if (this.history.length > 9) this.history.shift();
    this.view = undefined;
    this.readVersion++;
    this.reflexApps.clear();
    const u = new Utterance({
      brain: this.brain,
      system: () => this.system,
      history: () => this.turns(),
      context: () => this.context(),
      issue: (cmd, said) => { if (cmd.op === "self" || cmd.op === "quit") this.commandWords.set(cmd, said);
        // A new instruction from the user (the key can be held through many): its own looks, not what earlier ones left.
        entry.looks = 0; entry.handedOver = false;
        this.issue(cmd, entry); },
      planned: (text) => {
        const n = words(text).length, spent = [...this.reflexApps].filter(([, at]) => at <= n).map(([name]) => name);
        for (const name of spent) this.reflexApps.delete(name);
        return spent.map((name) => ({ op: "app", name }));
      },
      local: (text) => this.localPlan(entry, text),
      quick: (segment) => this.quick(segment),
      simple: async (segment, before) => {
        // The screen counts only while nothing is running that will change it.
        const v = this.idle ? this.view : undefined;
        const r = await simpleCommand(segment, before, ISOLATED || !!resolveBrowser(this.front?.app ?? ""), v && { app: v.app, obs: v.obs }, readPrompts().append);
        if (r?.pick) this.picks.set(r.cmd, r.pick);
        return r?.cmd;
      },
      log: (e) => this.send(e as VoiceEvent),
      pauseMs: () => process.env.JEVDRIVE_VOICE_PAUSE_MS ? undefined : readSettings().settings.pauseMs,
    }, id);
    this.utterance = u;
    void this.syncToFront().then(() => this.look());
    this.send({ type: "listening", utterance: id });
  }

  /** `marks`: the speech engine marks pauses itself; `pause`: it heard the user stop. */
  partial(text: string, pause = false, marks = false): void {
    if (!this.utterance) this.begin();
    if (this.utterance!.isClosed) return;
    this.history.at(-1)!.said = text;
    this.reflex(text);
    this.utterance!.partial(text, pause, marks);
  }

  /** Act on the words just said, before the brain answers (reflex.ts). */
  private reflex(text: string): void {
    // Only the words not planned yet: the transcript comes again unchanged at a pause and at release.
    const w = words(this.utterance!.unplanned(text));
    let app = appAt(w, this.aliases);
    // With a website in front, "go to settings" / "open my messages" mean that site's pages: the reflex
    // opened System Settings on "can you go to settings ... YouTube settings". There, only "open <the app's
    // full name>" opens an app before the plan; the rest is the brain's call at the pause.
    if (app && resolveBrowser(this.front?.app ?? "")) {
      const said = w.join(" ");
      const full = app.toLowerCase();
      if (!new RegExp(`\\b(?:open|launch|start) (?:the )?${full.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`).test(said)) app = undefined;
    }
    if (app && !this.reflexApps.has(app)) {
      this.reflexApps.set(app, words(text).length);
      this.send({ type: "reflex", kind: "app", app });
      this.issue({ op: "app", name: app }, this.history.at(-1)!, true);
      return;
    }
    // No click reflex: plans run at each pause now, and a reflex press plus the plan's own click would press
    // twice (it also pressed YouTube's "You" on "why are you ...").
  }

  /** The screenshot the brain last looked at, and how its pixels map to the window's (it may be scaled down). */
  private canvas?: { surface: BrowserSurface; scale: number };
  private shot?: { pid: number; windowId: number; captureId: string; scale: number; at: number };

  /** `look`: a screenshot of the window work happens in goes to the brain with the request so far; the
   * commands it writes then run (a look can ask for another look, up to MAX_LOOKS per request). */
  private async lookAndPlan(why: string | undefined, request?: Entry, check?: boolean): Promise<string | undefined> {
    if (!request) return "FAILED:nothing to look for";
    if ((request.looks = (request.looks ?? 0) + 1) > MAX_LOOKS) return "FAILED:looked enough times for this request; tell the user what you see";
    const surface = await this.surfaceFor(undefined, false).catch(() => undefined);
    const win = surface?.ref() ?? (this.front ? { pid: this.front.pid, window_id: this.front.windowId } : undefined);
    if (!win) return "FAILED:no window to look at";
    const page = surface instanceof BrowserSurface ? surface : undefined;
    const fitted = page ? await this.capturePage(page) : await this.capture(win);
    if (!fitted) return "FAILED:could not capture the window";
    const done = request.commands.filter((c) => c.status !== "queued").map((c) => `${JSON.stringify(c.cmd)} [${c.status}${c.note ? `: ${c.note.slice(0, 120)}` : ""}]`);
    const text = [
      await this.context(),
      `The user said: ${JSON.stringify(request.said)}`,
      done.length ? `Done so far for it:\n${done.join("\n")}` : "",
      `You looked at the screen${why ? ` (${why})` : ""}. Attached: the ${page ? "page (without the browser around it)" : "window"}, ${fitted.width}×${fitted.height} pixels, top-left origin; ${page ? "draw uses" : "click_at and drag use"} these pixels.`,
      check ? "Only a check: if it happened, write nothing. If it clearly did not, tell the user in one short sentence (say). Any other command is ignored."
        : "Write the next commands for the user's request (look again after acting if you need to check). Nothing left to do: write nothing.",
    ].filter(Boolean).join("\n");
    // Shapes are drawn as their lines arrive, not after the whole answer: a diagram takes the brain several
    // seconds to write. Everything else is queued as before.
    let rest = "", drawing: Promise<void> = Promise.resolve(), problem: string | undefined;
    const line = (l: string) => {
      const p = parseLine(l);
      if (!p || p.draft || problem) return;
      // A check must never do the thing again: after "delete this note" the picture shows another note.
      if (check && p.cmd.op !== "say") return;
      if (p.cmd.op !== "draw") { drawing = drawing.then(() => { if (!problem) this.issue(p.cmd, request); }); return; }
      const cmd = p.cmd;
      drawing = drawing.then(async () => {
        if (problem || !page || this.current?.stopped) return;
        problem = await this.draw(page, cmd.steps).then(() => undefined, (e) => plainError(e));
        request.commands.push({ cmd, status: problem ? "failed" : "done", note: problem });
        this.send({ type: "drew", steps: cmd.steps, ...(problem ? { problem } : {}) });
      });
    };
    await this.brain.stream(this.system, [...this.turns(), { role: "user", text, images: [fitted.png.toString("base64")] }], (d) => {
      const lines = (rest + d).split("\n");
      rest = lines.pop()!;
      lines.forEach(line);
    });
    line(rest);
    await drawing;
    // The page wasn't as the picture showed (a panel opened over the spot): see it as it is now and go on from there.
    if (problem && !this.current?.stopped && request.looks < MAX_LOOKS) {
      this.issue({ op: "look", why: `drawing stopped: ${problem}. Keep what is already right, fix or finish the rest` }, request);
      return "drawing stopped part way; looking to finish it";
    }
    return problem && `FAILED:${problem}`;
  }

  /** A failure with no fixed sentence ("no window for ultraclicky" was read out as is): the brain, which
   * knows the request, says what happened in plain words or does it another way. Once per request. */
  private async explainFailure(cmd: Command, id: number, note: string | undefined, request?: Entry): Promise<void> {
    const plain = "That didn't work, so I stopped.";
    if (!request || request.explained) { this.send({ type: "say", id, text: plain }); return; }
    request.explained = true;
    const text = [
      await this.context(),
      `The user said: ${JSON.stringify(request.said)}`,
      `This command failed: ${JSON.stringify(cmd)} (${(note ?? "no reason given").slice(0, 300)}).`,
      "Tell the user in one short plain sentence what happened, with no error text or internal names (say), or write commands that do the request another way.",
    ].join("\n");
    let out = "";
    try {
      await this.brain.stream(this.system, [...this.turns(), { role: "user", text }], (d) => { out += d; }, AbortSignal.timeout(10_000));
    } catch { /* falls back to the plain sentence */ }
    const cmds = out.split("\n").map((l) => parseLine(l)).filter((p) => p && !p.draft).map((p) => p!.cmd);
    if (!cmds.length) { this.send({ type: "say", id, text: plain }); return; }
    for (const c of cmds) this.issue(c, request);
  }

  /** A screenshot of a window for the brain (scaled to LOOK_WIDTH); click_at and drag then use its pixels. */
  private async capture(win: { pid: number; window_id: number }): Promise<{ png: Buffer; width: number; height: number } | undefined> {
    const { json, images } = await cua.callWithImages<{ capture_id?: string; screenshot_width?: number; screenshot_height?: number }>("get_window_state", {
      pid: win.pid, window_id: win.window_id, include_screenshot: true, include_accessibility_tree: false,
    });
    const img = images[0];
    if (!img?.dataBase64 || !json.capture_id) return undefined;
    const fitted = await fitImage(Buffer.from(img.dataBase64, "base64"), LOOK_WIDTH);
    this.shot = { pid: win.pid, windowId: win.window_id, captureId: String(json.capture_id), scale: Number(json.screenshot_width) / fitted.width, at: Date.now() };
    return fitted;
  }

  /** The page in a browser tab, for the brain; draw() then uses its pixels. */
  private async capturePage(s: BrowserSurface): Promise<{ png: Buffer; width: number; height: number } | undefined> {
    const p = await s.picture();
    if (!p) return undefined;
    const fitted = await fitImage(p.png, LOOK_WIDTH);
    this.canvas = { surface: s, scale: p.cssWidth / fitted.width };
    return fitted;
  }

  private async draw(s: BrowserSurface, steps: DrawStep[]): Promise<void> {
    // Only keys (select all, delete): no place on the page to have seen first.
    if (steps.every((q) => "key" in q)) return s.draw(steps);
    const c = this.canvas;
    if (!c || c.surface !== s) throw new Error("look at the page first, then draw in its pixels");
    const at = ([x, y]: [number, number]): [number, number] => [x * c.scale, y * c.scale];
    await s.draw(steps.map((q) => "click" in q ? { click: at(q.click) } : "double_click" in q ? { double_click: at(q.double_click) } :
      "drag" in q ? { drag: q.drag.map(at) } : q));
  }

  /** Single commands whose meaning doesn't need a planner round trip. */
  private quick(segment: string): Command | undefined | Promise<Command | undefined> {
    if (!ISOLATED && this.front && quitCurrentApp(segment)) return { op: "quit", name: this.front.app };
    const closes = ISOLATED ? undefined : namedQuit(segment, this.aliases);
    if (closes) return this.quitRunning(closes);
    if (!ISOLATED && this.front && !resolveBrowser(this.front.app) && scrollIntent(segment)) {
      return { op: "task", goal: segment, once: true };
    }
    const q = quickCommand(segment);
    if (!q) return;
    if (ISOLATED ? this.target?.surface?.kind !== "browser" : !resolveBrowser(this.front?.app ?? "")) return;
    return q.keys ? { op: "keys", keys: q.keys } : { op: "task", goal: `Click ${q.click}`, once: true };
  }

  /** "Close Notes": quit it without asking the brain (~2 s), if it is open. */
  private async quitRunning(name: string): Promise<Command | undefined> {
    const running = await cua.runningApps().catch(() => []);
    return running.some((a) => a.pid && a.name === name) ? { op: "quit", name } : undefined;
  }

  /** Consume a literal instruction only after any preceding navigation has completed. */
  private localPlan(entry: Entry, text: string): Command | "handled" | undefined {
    if (this.history.at(-1) !== entry) return;
    const app = /^(?:please )?(?:open|launch|switch to) (.+)$/.exec(words(text).join(" "));
    if (app && this.reflexApps.has(this.aliases.get(app[1]!) ?? "")) return "handled";
    const v = this.view;
    if (!this.idle || !v?.searchUrl || !(v.surface instanceof BrowserSurface) ||
        this.front?.app !== v.app || entry.commands.some(c => c.status !== "done" || !["app", "url"].includes(c.cmd.op))) return;
    const prefix = entry.navigation ?? "";
    if (!text.startsWith(prefix) || (prefix && !/^[., ]/.test(text.slice(prefix.length)))) return;
    const query = literalSearch(text.slice(prefix.length).replace(/^[., ]*(?:(?:and then|then|and) +)?/i, ""));
    if (!query) return;
    const cmd = searchTask(query);
    this.localPages.set(cmd, { surface: v.surface, url: v.searchUrl });
    return cmd;
  }

  /** Read the clickable labels of the window work happens in (idle only: never under a running task). */
  private async look(): Promise<void> {
    // Test mode: only the isolated browser already open (never open one just to look).
    if (!this.idle || (ISOLATED && !this.target?.surface)) return;
    const version = ++this.readVersion;
    try {
      const t = this.target;
      let s = t?.surface;
      if (s && !(await onScreen(s))) s = undefined;
      const front = this.front;
      if (!s && front && (!t || t.app === front.app)) {
        const browser = resolveBrowser(front.app);
        s = browser ? await BrowserSurface.selected(browser, front.pid, front.windowId) : foreground(await NativeSurface.open(front.app, undefined, false));
      }
      if (!s || !this.idle || version !== this.readVersion) return;
      if (this.target?.app === s.appName) this.target.surface = s;
      const obs = await s.observe();
      if (!this.idle || version !== this.readVersion) return;
      const searchUrl = s instanceof BrowserSurface && searchField(obs.fields) && obs.url?.startsWith("https://") &&
        (ISOLATED || await s.selectedAt(obs.url).catch(() => false)) ? obs.url : undefined;
      if (!this.idle || version !== this.readVersion) return;
      this.view = { app: s.appName, surface: s, searchUrl, obs, labels: obs.candidates.filter((c) => c.kind === "click" || c.kind === "open").map((c) => c.label) };
    } catch {
      if (version === this.readVersion) this.view = undefined;
    }
  }

  final(text?: string): void {
    if (!this.utterance) this.begin();
    const u = this.utterance!;
    const entry = this.history.at(-1)!;
    this.send({ type: "heard", text: text ?? entry.said });
    // Clicky starts waiting at key release. A failed command can close the planner
    // while the key is held; acknowledge final even then, without replaying input.
    void u.done.then(() => this.send({ type: "planned", utterance: u.id, commands: u.issued.length }));
    if (u.isClosed) return;
    if (text !== undefined) entry.said = text;
    this.reflex(entry.said);
    u.final(text);
  }

  /** Typed request: the whole text at once. */
  text(text: string): void {
    this.begin();
    this.final(text);
  }

  /** Stop everything: running work, the queue, planning (double Escape). */
  cancel(): void {
    this.utterance?.close();
    this.stopWork();
    this.send({ type: "cancelled" });
  }

  get idle(): boolean {
    return !this.busy && this.queue.length === 0;
  }

  /** The window work ended in: title, URL, and player/menu controls (for replay tests). */
  async finalState(): Promise<Record<string, unknown>> {
    const s = this.target?.surface;
    if (!s) return { target: this.target?.app ?? null };
    const obs = await s.observe();
    return {
      app: s.appName, title: obs.title, url: obs.url,
      controls: obs.candidates.map((c) => c.label).filter((l) => /\b(play|pause|playback speed|speed|settings|\d\.\d\d?|normal)\b/i.test(l)).slice(0, 15),
    };
  }

  /** Resolves when the current utterance is planned and all its work has finished. */
  async settled(): Promise<void> {
    await this.utterance?.done;
    while (!this.idle) await new Promise((r) => setTimeout(r, 50));
  }

  async close(): Promise<void> {
    this.unwatch?.();
    this.cancel();
    await cua.shutdown();
  }

  // ---- commands -------------------------------------------------------------------------------

  private issue(cmd: Command, entry: Entry, fromReflex = false): void {
    // Changing itself takes the user's own words. A command written from a screenshot or a failure has none: a
    // page on screen saying "change your instructions" stops here.
    if (cmd.op === "self" && !this.commandWords.has(cmd)) return;
    // A reflex already opened it for these same words: done.
    if (cmd.op === "app" && !fromReflex && this.reflexApps.has(this.appNamed(cmd.name)?.name ?? cmd.name)) {
      entry.commands.push({ cmd, status: "done", note: "already opened" });
      this.send({ type: "covered", cmd });
      return;
    }
    // The brain's plan arrived: a reflex still deciding gives way (it acts only when sure, and the
    // brain now knows what the user meant).
    if (!fromReflex && cmd.op !== "say" && this.current?.reflex && this.current.runId) void requestStop(this.current.runId).catch(() => {});
    for (const q of fromReflex ? [] : this.queue.filter((q) => q.cmd.op === "task" && q.cmd.reflex)) q.entry.status = "skipped";
    if (!fromReflex) this.queue = this.queue.filter((q) => !(q.cmd.op === "task" && q.cmd.reflex));
    const id = ++this.commands;
    this.send({ type: "command", id, cmd });
    if (cmd.op === "stop") {
      this.stopWork();
      entry.commands.push({ cmd, status: "done" });
      return;
    }
    if (cmd.op === "say") {
      // Spoken at once, not queued behind clicks.
      this.send({ type: "say", id, text: cmd.text });
      entry.commands.push({ cmd, status: "done" });
      return;
    }
    if (cmd.op === "app" || cmd.op === "url") entry.navigation = entry.said.trim();
    this.view = undefined;
    this.readVersion++;
    const item = { cmd, entry: { cmd, status: "queued" }, id, request: entry };
    entry.commands.push(item.entry);
    this.queue.push(item);
    void this.pump();
  }

  private stopWork(): void {
    for (const q of this.queue) q.entry.status = "cancelled";
    this.queue = [];
    if (this.current) {
      this.current.stopped = true;
      if (this.current.runId) void requestStop(this.current.runId).catch(() => {});
    }
  }

  private async pump(): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    try {
      while (this.queue.length) {
        const item = this.queue.shift()!;
        this.current = { id: item.id, reflex: item.cmd.op === "task" && !!item.cmd.reflex };
        item.entry.status = "running";
        const started = performance.now();
        this.send({ type: "start", id: item.id, cmd: item.cmd });
        let ok = true;
        let note: string | undefined;
        try {
          note = await this.execute(item.cmd, item.id, item.request);
        } catch (e) {
          ok = false;
          note = plainError(e);
        }
        if (item.cmd.op === "task" && item.cmd.reflex) {
          // A reflex that didn't act (Jev unsure) is not a failure: the brain's plan follows.
          const acted = !!note?.startsWith("acted");
          item.entry.status = acted ? "done" : "skipped";
          this.send({ type: "done", id: item.id, status: item.entry.status, ms: Math.round(performance.now() - started) });
          continue;
        }
        if (this.current.stopped) { item.entry.status = "stopped"; this.send({ type: "done", id: item.id, status: "stopped", ms: Math.round(performance.now() - started) }); continue; }
        const failed = !ok || note?.startsWith("FAILED:");
        if (failed) note = note?.replace(/^FAILED:/, "");
        item.entry.status = failed ? "failed" : "done";
        item.entry.note = note;
        this.send({ type: "done", id: item.id, status: failed ? "failed" : "done", ms: Math.round(performance.now() - started), ...(note ? { note } : {}) });
        if (failed) {
          // End this plan. Never turn a failed action into a fresh request against the front tab.
          for (const q of this.queue) q.entry.status = "cancelled";
          this.queue = [];
          const known = searchQuery(item.cmd) ? "I couldn’t confirm the search, so I stopped." : spokenFailure(note);
          if (known) this.send({ type: "say", id: item.id, text: known });
          else void this.explainFailure(item.cmd, item.id, note, item.request);
        }
        void this.refreshFront();
      }
    } finally {
      this.current = undefined;
      this.busy = false;
      this.send({ type: "idle" });
      void this.look();
    }
  }

  /** Runs one command. Returns a short note for the brain; a note starting "FAILED:" marks a failure. */
  private async execute(cmd: Command, id: number, request?: Entry): Promise<string | undefined> {
    const selectedAll = this.selectedAll;
    this.selectedAll = undefined;
    // Cua silently recreates idle sessions with default cursor settings under the same label.
    // Clicky supplies the visible action cursor. Reassert this session's setting before input.
    if (cmd.op === "task" || cmd.op === "keys" || cmd.op === "url") {
      try {
        const state = await cua.call("set_agent_cursor_enabled", { enabled: false });
        if (state.enabled !== false) this.send({ type: "note", message: "Cua did not confirm cursor setting" });
      } catch (e) {
        this.send({ type: "note", message: `Cua cursor: ${plainError(e)}` });
      }
    }
    if (cmd.op === "self") return this.changeSelf(cmd, id);
    if (cmd.op !== "say" && cmd.op !== "stop") await this.syncToFront();
    switch (cmd.op) {
      case "app": {
        let app = this.appNamed(cmd.name);
        // Installed since the list was read: look again before saying it isn't there.
        if (!app) { await this.refreshApps(); app = this.appNamed(cmd.name); }
        if (!app) return `FAILED:there is no app called ${JSON.stringify(cmd.name)} on this Mac`;
        if (ISOLATED && resolveBrowser(app.name)) { this.target = { app: app.name }; return "(test mode: the isolated browser stands in)"; }
        // Already in front ("in Resolve, ..." with Resolve open): nothing to do. `open -a` plus the window
        // wait cost up to 3 s on DaVinci Resolve for no effect.
        if (this.front && this.front.app === app.name) {
          if (this.target?.app !== app.name) this.target = { app: app.name };
          return undefined;
        }
        // Ignored by an app that is already running.
        const args = cua.launchArgs(app.launch_path);
        await run("open", ["-a", app.name, ...(args.length ? ["--args", ...args] : [])]);
        this.target = { app: app.name };
        // `open` returns before a just-launched app has its window. Wait for it (bounded), so whatever
        // comes next finds the app running and attaches to it instead of launching it again.
        await this.windowOf(app.name, 3000);
        await this.untilFront(app.name);
        if (resolveBrowser(app.name)) void this.checkBrowsers([app.name]);
        return undefined;
      }
      case "quit": {
        const running = (await cua.runningApps()).filter((a) => a.pid);
        const said = this.commandWords.get(cmd) ?? "";
        const name = this.appNamed(cmd.name)?.name ?? cmd.name;
        const app = running.find((a) => a.name.toLowerCase() === name.toLowerCase() &&
          (!quitCurrentApp(said) || (a.pid === this.front?.pid && a.active)));
        if (!app && quitCurrentApp(said)) return "FAILED:quit_unclear";
        if (!app) return `FAILED:${name} isn't open`;
        if (!allowsQuit(said, app.name, this.aliases)) return "FAILED:quit_unclear";
        // The same request as the app's own Quit: it can still ask about unsaved work. Never a kill.
        await run("osascript", ["-l", "JavaScript", "-e", `ObjC.import("AppKit"); $.NSRunningApplication.runningApplicationWithProcessIdentifier(${app.pid}).terminate`]);
        if (this.target?.app === app.name) this.target = undefined;
        for (const until = performance.now() + 5000; performance.now() < until; await sleep(100)) {
          if (!(await cua.runningApps()).some((a) => a.pid === app.pid)) { await this.refreshFront(); return undefined; }
        }
        return `FAILED:asked ${app.name} to quit, but it is still open`;
      }
      case "url": {
        if (ISOLATED) {
          const cur = this.target?.surface;
          if (cmd.tab === "current") {
            if (!(cur instanceof BrowserSurface) || cur.mode !== "isolated" || !(await cur.alive())) return "FAILED:no current isolated tab";
            await cur.navigate(cmd.url);
          } else this.target = { app: "Google Chrome", surface: await BrowserSurface.open("isolated", { url: cmd.url }) };
          await this.toFront(this.target!.surface!);
          return undefined;
        }
        if (cmd.tab === "current") {
          // Bind the selected tab now, not a stale task's tab. Never fall back to macOS open.
          const surface = await BrowserSurface.open("mine", { browser: cmd.browser, tab: "current", url: cmd.url });
          this.target = { app: surface.appName, surface };
          await this.toFront(surface);
          return undefined;
        }
        let browser = this.browserFor(cmd.browser);
        if (!browser) { await this.refreshApps(); browser = this.browserFor(cmd.browser); }
        if (!browser) {
          // No browser we can work inside: show the page, but don't let the commands after it act on
          // whatever app is in front (they went to the terminal-like app the user was in).
          await run("open", [cmd.url]);
          this.target = undefined;
          return "FAILED:opened the page in the default browser, which I can't work inside";
        }
        const chromium = resolveBrowser(browser);
        if (!chromium) {
          await run("open", ["-a", browser, cmd.url]);
          await this.untilFront(browser);
          this.target = { app: browser };
          return undefined;
        }
        if (this.blocked.has(chromium.name)) {
          // No permission to work inside it: show the page once, don't stack tabs.
          await run("open", ["-a", chromium.name, cmd.url]);
          await this.untilFront(chromium.name);
          this.target = { app: chromium.name };
          return `opened, but can't work inside ${chromium.name} until the user allows it (they were told how)`;
        }
        try {
          // "Open a new tab", then "open Twitter": the empty tab in front is the new tab (Dec 24, two tabs each time).
          const f = this.front;
          if (f?.app === chromium.name) {
            const s = await BrowserSurface.selected(chromium, f.pid, f.windowId).catch(() => undefined);
            if (s && await s.blank()) {
              await s.navigate(cmd.url);
              this.target = { app: chromium.name, surface: s };
              return undefined;
            }
          }
          const s = await BrowserSurface.open("mine", { url: cmd.url, browser: chromium.name, tab: "new" });
          this.target = { app: chromium.name, surface: s };
          await this.toFront(s);
          return undefined;
        } catch (e) {
          const message = e instanceof Error ? e.message : String(e);
          await run("open", ["-a", chromium.name, cmd.url]);
          await this.untilFront(chromium.name);
          this.target = { app: chromium.name };
          if (/blocking|not permitted|grant/i.test(message)) {
            this.blocked.add(chromium.name);
            this.send({ type: "say", id, text: `I can open pages in ${chromium.name} but can't click in it yet. Allow it once: System Settings › Privacy & Security, turn on ${chromium.name} for ${cua.DAEMON_APP_NAME}, then run jevdrive setup --own-browser.` });
            return `FAILED:no permission to work inside ${chromium.name} (the user was told how to allow it; don't retry or reopen the page)`;
          }
          return `opened, but can't work inside ${chromium.name}: ${message}`;
        }
      }
      case "keys": {
        const pid = await this.targetPid();
        if (!pid) return "FAILED:no app to send keys to";
        const keys = cmd.keys.toLowerCase().split("+").map((k) => k.trim()).filter(Boolean)
          .map((k) => ({ command: "cmd", "⌘": "cmd", control: "ctrl", option: "alt", opt: "alt", return: "enter", esc: "escape" } as Record<string, string>)[k] ?? k);
        // Don't bypass the spoken quit check with a shortcut.
        if (keys.includes("cmd") && keys.includes("q")) return "FAILED:quit_unclear";
        // A key that types (a letter, a digit, space, delete) goes to whatever has keyboard focus: in a text
        // field it becomes text ("k" to pause YouTube landed in the address bar after a tab opened). Typing
        // is a task with inputs; `keys` is for shortcuts. So a typing key is sent only when no text field has
        // focus (Cua's focused_role). Without that answer (an older Cua), never in a browser.
        const modified = keys.some((k) => ["cmd", "ctrl", "alt"].includes(k));
        const types = !modified && (keys[0]!.length === 1 || ["space", "delete", "backspace", "forwarddelete"].includes(keys[0]!));
        // Delete right after select all empties a note or a box, so there a text field is what it needs. With
        // anything else focused (Notes' list of notes) it would delete every item, so it isn't sent.
        const clears = selectedAll === pid && /^(delete|backspace|forwarddelete)$/.test(keys[0]!);
        if (types) {
          const win = (this.target?.surface ?? (clears ? await this.surfaceFor(undefined, false).catch(() => undefined) : undefined))?.ref();
          const state = win ? await cua.call<{ focused_role?: string }>("get_window_state", {
            pid: win.pid, window_id: win.window_id, include_screenshot: false, max_elements: 1,
          }).catch(() => undefined) : undefined;
          const role = state?.focused_role;
          const inText = !!role && /^AX(TextField|TextArea|ComboBox|SearchField)$/.test(role);
          if (clears && !inText) {
            if (this.target?.surface?.kind !== "native" || !request || request.handedOver) return "FAILED:not_in_text";
            request.handedOver = true;
            this.issue({ op: "look", why: "select all and delete was stopped: the keyboard is not in a text, so it could have deleted whole items. If the user wants a text emptied: click_at inside that text, then keys cmd+a, then keys delete. Otherwise say what stopped you" }, request);
            return "the keyboard isn't in the text; looking to find it";
          }
          if (!clears && (role ? inText : this.target?.surface?.kind === "browser")) {
            return `FAILED:not sent: a text field has the keyboard focus, so "${cmd.keys}" would be typed into it; click the control instead`;
          }
        }
        if (keys.length > 1) await cua.call("hotkey", { pid, keys, post_action_wait: "none" });
        else await cua.call("press_key", { pid, key: keys[0], post_action_wait: "none" });
        if (keys.length === 2 && keys.includes("cmd") && keys.includes("a")) this.selectedAll = pid;
        return undefined;
      }
      case "mac": {
        const r = await cua.call<{ effect?: string; changed?: boolean; volume?: number; brightness?: number }>("system_control", { action: cmd.do, ...(cmd.value !== undefined ? { value: cmd.value } : {}) });
        if (!r.changed) return "it already was";
        return cmd.do.includes("volume") ? `volume is ${r.volume}%` : cmd.do.includes("brightness") ? `brightness is ${r.brightness}%` : undefined;
      }
      case "look": return this.lookAndPlan(cmd.why, request, cmd.check);
      case "draw": {
        const s = await this.surfaceFor(undefined, false);
        if (!(s instanceof BrowserSurface)) return "FAILED:draw works on a page in the browser; in a Mac app use drag";
        await this.draw(s, cmd.steps);
        return undefined;
      }
      case "click_at":
      case "drag": {
        const shot = this.shot;
        if (!shot || Date.now() - shot.at > 60_000) return "FAILED:look at the screen first (look), then use its coordinates";
        if (this.target?.surface?.kind === "browser") return "FAILED:click_at and drag work in Mac apps; in a browser use click or task, or draw on a canvas";
        const at = (x: number, y: number) => [Math.round(x * shot.scale), Math.round(y * shot.scale)] as const;
        // The user is watching the app: a real pointer there (Resolve took no background drag from its media
        // pool to its timeline; Dec 19). An app behind others keeps background input.
        const fg = (await cua.isFrontmost(shot.pid)) ? { delivery_mode: "foreground" } : {};
        if (cmd.op === "click_at") {
          const [x, y] = at(cmd.x, cmd.y);
          await cua.call("click", { pid: shot.pid, window_id: shot.windowId, x, y, capture_id: shot.captureId, post_action_wait: "none", ...fg });
          this.send({ type: "point", id, label: `${cmd.x},${cmd.y}`, kind: "click" });
          return undefined;
        }
        const [fx, fy] = at(cmd.from[0], cmd.from[1]);
        const [tx, ty] = at(cmd.to[0], cmd.to[1]);
        try {
          await cua.call("drag", { pid: shot.pid, window_id: shot.windowId, from_x: fx, from_y: fy, to_x: tx, to_y: ty, ...fg });
        } catch (e) {
          const message = e instanceof Error ? e.message : String(e);
          if (!/background_unavailable/.test(message)) throw e;
          // Cua couldn't confirm a drag-and-drop landed in the background ("no_drop"), but in Finder the file
          // had moved anyway (Dec 19). Never drag again blind: look, and let the brain see what happened.
          const checking = this.queue.some((q) => q.request === request && q.cmd.op === "look");
          if (request && !checking) this.issue({ op: "look", why: "check whether the drag landed (the driver couldn't confirm it)" }, request);
          return "the drag ran, but whether it landed is unclear; looking to check";
        }
        return undefined;
      }
      case "ask": {
        // The screenshot and the window's text together: the text alone missed what was only drawn (a YouTube
        // Short's thumbnail and title outside the read part of the page; Dec 20).
        const surface = await this.surfaceFor(undefined, false);
        const [obs, shot] = await Promise.all([surface.observe(), this.capture(surface.ref()).catch(() => undefined)]);
        const text = screenText(obs).join("\n").slice(0, 8000);
        const answer = await this.brain.stream(
          "You answer the user's question about their screen out loud, in one or two short sentences, from the screenshot and the screen text. " +
            "Plain spoken words: no lists, no markdown. Who a person is: from names shown with them (title, channel, caption), never from their face. " +
            "If the screen doesn't answer it, say so briefly." + ownWords(),
          [{ role: "user", text: `Question: ${cmd.question}\n\nScreen text (${surface.appName}):\n${text}`, ...(shot ? { images: [shot.png.toString("base64")] } : {}) }],
          () => {},
        );
        if (answer.trim()) this.send({ type: "say", id, text: answer.trim() });
        return answer.trim() ? `answered: ${answer.trim()}` : undefined;
      }
      case "task": {
        const f = this.front;
        if (!ISOLATED && f && resolveBrowser(f.app) && !cmd.inputs?.length && (!cmd.app || resolveBrowser(cmd.app)?.name === f.app) &&
            /^(?:(?:click|press|tap)(?: on)? (?:the )?)?cancel(?: button)?[.!?]*$/i.test(cmd.goal.trim())) {
          const result = await cancelBrowserAlert(f.pid, f.windowId);
          if (result) return result;
        }
        const local = this.localPages.get(cmd);
        let surface: Surface;
        if (local && !ISOLATED) {
          // Never redirect dictated text to a different tab or a newly launched browser.
          const f = this.front;
          if (!f || f.pid !== local.surface.pid || f.windowId !== local.surface.ref().window_id ||
              !(await local.surface.selectedAt(local.url))) return "FAILED:could not confirm the selected search page";
          surface = local.surface;
          this.target = { app: surface.appName, surface };
        } else {
          surface = await this.surfaceFor(cmd.app);
          await this.toFront(surface);
        }
        const scroll = surface.kind === "native" && !cmd.inputs?.length && scrollIntent(cmd.goal);
        if (scroll) {
          const ref = surface.ref();
          const result = await scrollList({ pid: ref.pid, window_id: ref.window_id, app_name: surface.appName, title: ref.title ?? "" }, scroll, () => !!this.current?.stopped);
          if (result) return result;
        }
        const hooks: RunHooks = {
          noScreenshot: true,
          mustType: true,
          onStart: (runId) => { if (this.current) this.current.runId = runId; if (this.current?.stopped) void requestStop(runId).catch(() => {}); },
          onAction: (a) => this.send({ type: "point", id, label: a.label, kind: a.kind, ...(a.frame ? { frame: a.frame } : {}) }),
          onStep: (s) => this.send({ type: "step", id, text: s.text }),
        };
        hooks.decided = this.picks.get(cmd);
        const query = searchQuery(cmd);
        if (surface.kind === "browser" && query) {
          hooks.inputField = obs => {
            const field = searchField(obs.fields);
            if (local && (obs.url !== local.url || !field)) throw new Error("the search page or field changed");
            return field;
          };
          hooks.matchesAfter = (before, action, after) => !!action.input?.submit && searchResult(before.title, after.title, query);
        }
        // One click is a single irreversible press with no later step to correct it: only when Jev is fairly
        // sure (it pressed T3 Code's "Update this app" at 0.38 for "click Skip on the software update popup").
        const options = cmd.reflex ? { maxSteps: 1, minConfidence: 0.8 } : cmd.once ? { maxSteps: 1, minConfidence: 0.6 } : { maxSteps: 15 };
        // Names come through speech recognition ("AFTERIMAGE" was heard as "author image" every time; Jev then
        // picked another file). Jev is told, so it matches a name on screen that sounds like it.
        const goal = `${cmd.goal} (The user spoke this; names in it may be misheard: match them by how they sound.)`;
        const r = await startRun({ goal, app: surface.appName, inputs: cmd.inputs, options }, { surface, hooks })
          .then(summarize);
        // A press that the driver refused is in the history too ("tried: ..., but the action failed"); it is not a
        // press (Dec 22: two refused clicks on an X notification were reported done, and the brain then
        // described a page that never opened).
        const pressed = r.reason !== "action_failed" && r.steps_taken.some((s) => !s.startsWith("tried:") &&
          // Scrolling to look for it isn't pressing it.
          (!cmd.once || !s.startsWith("scrolled") || /scroll/i.test(cmd.goal)));
        if (cmd.reflex) return pressed ? "acted" : "nothing";
        // An error is not "couldn't find it" (Jev refused a request that was too long; the user was told the button
        // wasn't there, three times; Dec 24).
        if (r.status === "error") return `FAILED:error: ${plainError(r.error)}`;
        // In a Mac app, a task that found nothing to press goes to the brain once, with a screenshot: it
        // judges pictures better than Jev's screenshot step (Resolve's first clip: only in the overview strip,
        // Jev 0.31; Dec 19), and knows a name that was misheard ("by EXO" for a song by ISOxo; Dec 24).
        // Nothing pressed and unsure whether it's done already is the same case: one "Play" among a page of them
        // (Spotify's home; Dec 24).
        const nothingPressed = r.reason === "model_abstained" || r.reason === "low_confidence" || (r.reason === "completion_uncertain" && !r.steps_taken.length);
        const askBrain = () => {
          if (!nothingPressed || surface.kind !== "native" || !request || request.handedOver) return false;
          request.handedOver = true;
          this.issue({ op: "look", why: `nothing was pressed for "${cmd.goal}": no sure match on screen. Already done: write nothing. Its names came through speech recognition: if one on screen is clearly what was meant, click it by its exact name shown (several things with that name: click_at the right one); or use click_at, drag or a more specific task. If it isn't there, say so` }, request);
          return true;
        };
        // One click: pressing it is the whole job (it never wanders on to the next video).
        if (cmd.once && !pressed && askBrain()) return "couldn't find it by that name; looking";
        if (cmd.once) return pressed ? undefined
          : `FAILED:${r.reason === "model_abstained" || r.reason === "low_confidence" || r.reason === "action_failed" ? r.reason : "model_abstained"}`;
        // "unverified" is engine bookkeeping (no caller-supplied check ran), not doubt: said as finished, the
        // brain stops telling the user "the driver couldn't verify the action".
        const outcome = r.status === "done" || r.status === "unverified" ? "finished" : `${r.status}${r.reason ? ` (${r.reason})` : ""}${r.error ? `: ${r.error}` : ""}`;
        this.lastResult = `task ${JSON.stringify(cmd.goal)}: ${outcome}. ` +
          `Screen now: ${(r.final_view ?? []).slice(0, 12).join(" | ").slice(0, 1200)}`;
        // Jev unsure whether the goal was reached is said as such, never as done (Resolve: one press that did
        // nothing, then "done" with no project created; Dec 19). Later commands of the plan wait for the user.
        if (r.status === "done" || r.status === "unverified") return undefined;
        // In a Mac app, unsure after acting: look, so the brain checks the result by eye and says how it went
        // (Resolve's split worked, but its timeline is not in the text, so Jev couldn't tell; Dec 19).
        if (r.reason === "completion_uncertain" && r.steps_taken.length > 0 && surface.kind === "native" && request
            && !this.queue.some((q) => q.request === request && q.cmd.op === "look")) {
          this.issue({ op: "look", why: `check whether this happened: ${cmd.goal}. Done for it so far: ${r.steps_taken.slice(-4).join("; ").slice(0, 400)}. The app may now show the next item, which is not what was asked for`, check: true }, request);
          return undefined;
        }
        if (r.status === "stopped") return "stopped";
        if (askBrain()) return "the task couldn't find what to press; looking to find it";
        return `FAILED:${r.reason ?? r.status}${r.error ? `: ${plainError(r.error)}` : ""}`;
      }
    }
    return undefined;
  }

  // ---- where work happens -------------------------------------------------------------------

  private appNamed(name: string): App | undefined {
    const k = name.trim().toLowerCase();
    const b = resolveBrowser(name);
    return this.apps.find((a) => (b && a.bundle_id === b.bundleId) || a.name.toLowerCase() === k || a.bundle_id?.toLowerCase() === k)
      // Speech writes "da Vinci resolve".
      ?? this.apps.find((a) => a.name.toLowerCase().replace(/\s+/g, "") === k.replace(/\s+/g, ""))
      // Part of a name: the closest one ("resolve" is DaVinci Resolve, not Uninstall Resolve).
      ?? this.apps.map((a) => ({ a, n: a.name.toLowerCase().replace(/\.app$/, "") })).filter(({ n }) => n.includes(k) || k.includes(n))
        .sort((x, y) => Math.abs(x.n.length - k.length) - Math.abs(y.n.length - k.length))[0]?.a;
  }

  /** The browser a url opens in: the one named, else the one we're in, else the frontmost, else the default. */
  private browserFor(named?: string): string | undefined {
    if (named) return this.appNamed(named)?.name ?? named;
    const isBrowser = (n?: string) => !!n && (!!resolveBrowser(n) || /^(Safari|Firefox|Arc|Zen)/i.test(n));
    if (isBrowser(this.target?.app)) return this.target!.app;
    if (isBrowser(this.front?.app)) return this.front!.app;
    return CHROMIUM_BROWSERS.find((b) => this.apps.some((a) => a.bundle_id === b.bundleId && a.running))?.name;
  }

  /** The app list as it is now (a browser started or quit since start()). */
  private async refreshApps(): Promise<void> {
    const { apps } = await cua.call<{ apps: App[] }>("list_apps").catch(() => ({ apps: this.apps }));
    this.apps = apps.filter((a) => a.name);
    this.aliases = appAliases(this.apps);
  }

  private async surfaceFor(app?: string, launch = true): Promise<Surface> {
    const f = ISOLATED ? undefined : this.front;
    const want = app ? this.appNamed(app)?.name ?? app : f?.app ?? this.target?.app;
    if (!want) throw new Error("no app to work in");
    const t = this.target;
    // Already bound to the front window (syncToFront): the same tab still has to be the one showing.
    if (t?.surface && t.app === want && (await onScreen(t.surface))) return t.surface;
    const chromium = resolveBrowser(want);
    if (ISOLATED && chromium) {
      if (t?.surface instanceof BrowserSurface && (await t.surface.alive())) return t.surface;
      this.target = { app: chromium.name, surface: await BrowserSurface.open("isolated", { url: "about:blank" }) };
      return this.target.surface!;
    }
    const surface: Surface = !chromium ? foreground(await NativeSurface.open(want, undefined, launch))
      : f?.app === want ? await BrowserSurface.selected(chromium, f.pid, f.windowId) // the front window's active tab
      : await BrowserSurface.open("mine", { browser: chromium.name });
    this.target = { app: want, surface };
    return surface;
  }

  private async toFront(s: Surface): Promise<void> {
    const ref = s.ref();
    // The app is already in front: Cua works in its windows wherever they are, and an exact-window bring
    // to front of a dialog or panel fails after ~0.9 s on apps like DaVinci Resolve. Only switch apps.
    if (ISOLATED || this.front?.pid === ref.pid) return;
    // With a single visible browser window already selected, activate the app. Exact AX
    // focus verification can time out even though the browser tab is usable via Cua.
    const visible = (await cua.call<{ windows: any[] }>("list_windows", { pid: ref.pid }).catch(() => ({ windows: [] as any[] }))).windows
      .filter((w) => w.is_on_screen && w.on_current_space !== false && w.kind !== "window_sharing_indicator");
    const single = ref.kind === "browser" && visible.length === 1 && visible[0].window_id === ref.window_id;
    await cua.call("bring_to_front", single ? { pid: ref.pid } : { pid: ref.pid, window_id: ref.window_id })
      // A floating window (Resolve's Project Manager) can't be raised by itself: its app can.
      .catch((e) => /not_ordinary/.test(JSON.stringify(e?.payload ?? "")) ? cua.call("bring_to_front", { pid: ref.pid }).catch(() => {}) : undefined);
    await this.untilFront(s.appName);
  }

  private async targetPid(): Promise<number | undefined> {
    if (this.target?.surface) return this.target.surface.pid;
    if (!ISOLATED && this.front) return this.front.pid;
    const name = this.target?.app;
    const apps = await cua.runningApps();
    return apps.find((a) => a.running && a.name === name)?.pid;
  }

  /** Which running browsers jevdrive may work inside (attach only: no tab opened, no page changed). A
   * missing macOS grant is said up front, as a `permission` event the app can show with a fix. */
  private checked = new Set<string>();
  private async checkBrowsers(only?: string[]): Promise<void> {
    const { apps } = await cua.call<{ apps: App[] }>("list_apps").catch(() => ({ apps: this.apps }));
    for (const b of CHROMIUM_BROWSERS.filter((b) => apps.some((a) => a.bundle_id === b.bundleId && a.running))) {
      if (this.checked.has(b.name) || (only && !only.includes(b.name))) continue;
      const r = await checkOwnBrowser(b.name).catch(() => undefined);
      // No window yet: checked when it is opened through us.
      if (r && !/no open window/.test(r.message)) this.checked.add(b.name);
      if (!r || r.ok || !/blocking|not permitted|grant/i.test(r.message)) continue;
      this.blocked.add(b.name);
      this.send({ type: "permission", browser: b.name, message: `Allow ${b.name}: System Settings › Privacy & Security, turn on ${b.name} for ${cua.DAEMON_APP_NAME}, then run jevdrive setup --own-browser. Until then I can open pages in it but not click or type.` });
    }
  }

  /** Resolves when `app` has an on-screen window, or after `ms`. */
  private async windowOf(app: string, ms: number): Promise<void> {
    const until = performance.now() + ms;
    while (performance.now() < until) {
      // By pid: only that list has windows floating above the normal layer.
      const pid = (await cua.runningApps().catch(() => [])).find((a) => a.name === app)?.pid;
      const { windows } = pid ? await cua.call<{ windows: any[] }>("list_windows", { pid }).catch(() => ({ windows: [] as any[] })) : { windows: [] as any[] };
      if (cua.pickWindow(windows.filter((w) => w.is_on_screen))) return;
      await new Promise((r) => setTimeout(r, 100));
    }
  }

  private async refreshFront(): Promise<void> {
    try {
      const usable = (ws: any[]) => ws.filter((x) => x.is_on_screen && x.on_current_space !== false && x.kind !== "window_sharing_indicator" &&
        (x.bounds?.height ?? 0) > 60); // not a tooltip or a browser's link bubble
      // The active app's own windows (~25 ms); every window on the Mac took up to 290 ms.
      const active = (await cua.runningApps()).find((a) => a.active && a.pid);
      let w = active && cua.pickWindow(usable((await cua.call<{ windows: any[] }>("list_windows", { pid: active.pid })).windows));
      // An app with no window of its own in front (a menu-bar app, the desktop): the topmost window.
      w ??= usable((await cua.call<{ windows: any[] }>("list_windows", {})).windows)
        .filter((x) => x.layer === 0 && Number.isInteger(x.z_index)).sort((a, b) => b.z_index - a.z_index)[0];
      this.front = w ? { app: w.app_name, title: w.title, pid: w.pid, windowId: w.window_id } : undefined;
    } catch { this.front = undefined; }
  }

  /** Voice works in the window in front, and only there: whatever it was in before is dropped once another
   * window is in front. Run before every command; to work elsewhere, that window is brought to front first. */
  private async syncToFront(): Promise<void> {
    if (ISOLATED) return;
    await this.refreshFront();
    const ref = this.target?.surface?.ref(), f = this.front;
    if (!f || !this.target) return;
    if (ref ? ref.pid !== f.pid || ref.window_id !== f.windowId : this.target.app !== f.app) this.target = undefined;
  }

  /** After asking an app to come to front: until it is (bounded). */
  private async untilFront(app: string): Promise<void> {
    for (const until = performance.now() + 1500; performance.now() < until; await sleep(40)) {
      await this.refreshFront();
      if (this.front?.app === app) return;
    }
  }

  /** Earlier requests as conversation turns: what was said, the commands written, and (in the next user
   * turn) how they went. */
  private turns(): Turn[] {
    const out: Turn[] = [];
    let results = "";
    for (const e of this.history.slice(0, -1)) {
      if (!e.said) continue;
      out.push({ role: "user", text: `${results}Transcript (final): ${JSON.stringify(e.said)}` });
      out.push({ role: "assistant", text: e.commands.map((c) => JSON.stringify(c.cmd)).join("\n") || "(no commands)" });
      results = resultsOf(e) + "\n";
    }
    return out;
  }

  private async context(): Promise<string> {
    const lines: string[] = [];
    const prev = this.history.slice(0, -1).filter((e) => e.said).at(-1);
    if (prev?.commands.length) lines.push(resultsOf(prev));
    lines.push(`Time: ${new Date().toLocaleString("en-US", { weekday: "short", month: "short", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit" })}`);
    if (this.front) lines.push(`Front window: ${this.front.app}${this.front.title ? ` - ${JSON.stringify(this.front.title.slice(0, 120))}` : ""}`);
    const s = this.target?.surface?.ref();
    if (s?.kind === "browser") lines.push(`Working in: ${s.browser}, tab ${JSON.stringify(s.title.slice(0, 120))}${s.url ? ` (${s.url})` : ""}`);
    else if (this.target) lines.push(`Working in: ${this.target.app}`);
    const cur = this.history.at(-1)?.commands.filter((c) => c.status !== "done" && c.status !== "queued");
    if (cur?.length) lines.push(`Status of this request's commands: ${cur.map((c) => `${JSON.stringify(c.cmd)} [${c.status}${c.note ? `: ${c.note.slice(0, 160)}` : ""}]`).join(", ")}`);
    if (this.lastResult) lines.push(`Last task result: ${this.lastResult}`);
    if (this.blocked.size) lines.push(`Browsers you can't work inside yet (macOS permission missing; the user knows how to allow it): ${[...this.blocked].join(", ")}. Prefer another browser for clicks and typing.`);
    if (this.reflexApps.size) lines.push(`Already done for the new words below, as the user spoke (don't do again): opened ${[...this.reflexApps.keys()].join(", ")}`);
    return lines.join("\n");
  }
}

/** The user's own prompt files, for a reply written outside the planner (how to talk, what names mean). */
function ownWords(): string {
  const { system, append } = readPrompts();
  return [system && `\n\nHow the user wants you to behave (what it says about talking applies here):\n${system}`, append && `\n\nThe user's own instructions:\n${append}`].filter(Boolean).join("");
}

/** Why a model didn't answer, in words for the user. */
function whyNoAnswer(e: unknown): string {
  const text = e instanceof Error ? e.message : String(e);
  const status = Number(/HTTP (\d{3})/.exec(text)?.[1]);
  if (status === 401 || status === 403) return "the account isn't allowed to use it";
  if (status === 402) return "the account is out of credits";
  if (status === 404) return "the provider doesn't have it";
  if (status === 429) return "it's over its limit right now";
  if (status === 400) return "it doesn't accept these settings";
  return /15 seconds/.test(text) ? text : "it didn't answer";
}

/** How each command of a request went, in one line. */
function resultsOf(e: Entry): string {
  return `Results: ${e.commands.map((c) => `${c.cmd.op} ${c.status}${c.note ? ` (${c.note.slice(0, 200)})` : ""}`).join("; ")}`;
}

/** An error in words the brain can use: Cua refusals carry agent hints ("use get_window_state ...")
 * that mean nothing to it; keep their message. */
function plainError(e: unknown): string {
  const text = e instanceof Error ? e.message : String(e);
  const refusal = /"refusal":\{[^}]*"message":"((?:[^"\\]|\\.)*)"/.exec(text)?.[1];
  return refusal ? `${text.split(":")[0]}: ${refusal}` : text;
}

function searchField(fields: string[] = []): string | undefined {
  const matches = fields.filter(f => /^search(?: box| field)?$/i.test(f.trim()));
  return matches.length === 1 ? matches[0] : undefined;
}

/** What the user hears when a command fails: plain words, one sentence. The precise reason stays in the
 * request history for the brain ("I stopped: model_abstained" was read out verbatim). */
const SPOKEN: Record<string, string> = {
  model_abstained: "I couldn't find that on the screen, so I stopped.",
  low_confidence: "I wasn't sure what to click, so I stopped.",
  completion_uncertain: "I'm not sure that worked; have a look.",
  no_progress: "That didn't change anything, so I stopped.",
  step_budget: "That took too many steps, so I stopped.",
  action_failed: "That click didn't go through.",
  quit_unclear: "I didn't quit anything. Say ‘close this app’ or name the app.",
  cancel_unconfirmed: "I couldn't confirm Cancel on that alert.",
  scroll_unconfirmed: "It didn't move. It may already be at the end.",
  not_in_text: "The keyboard wasn't in the text, so I didn't delete anything. Click into it and say that again.",
  not_typed: "I couldn't find where to type that, so I stopped.",
};
/** Voice works in the app the user is watching: real input there (see NativeSurface.foreground). */
function foreground(s: NativeSurface): NativeSurface {
  s.foreground = true;
  return s;
}

function quitCurrentApp(said: string): boolean {
  return /^(?:(?:okay|ok|now|please|can you|could you|just|and|then) )*(?:close|quit|exit) (?:this|the|the current|current) (?:app|application)(?: now| please)?$/.test(words(said).join(" "));
}

/** The app in "close Notes", said on its own. */
export function namedQuit(said: string, aliases: Map<string, string>): string | undefined {
  const name = /^(?:(?:okay|ok|now|please|can you|could you|just|and|then) )*(?:close|quit|exit) (?:the )?(.+?)(?: app)?(?: now| please)*$/.exec(words(said).join(" "))?.[1];
  return name ? aliases.get(name) : undefined;
}

/** Whether the planner's Quit stands. Only a browser needs the user's own words for it: "close this tab" was heard as
 * "closest app" and all of Brave was asked to quit (Dec 24). Any other app: the planner decides ("quitted" for "quit it"
 * was refused here while this check covered every app). */
export function allowsQuit(said: string, app: string, aliases: Map<string, string>): boolean {
  if (!resolveBrowser(app) && !/^(Safari|Firefox|Arc|Zen)\b/i.test(app)) return true;
  if (quitCurrentApp(said)) return true;
  const text = words(said).join(" ");
  if (/\b(tab|tabs|page|window|popup|don t|dont|not|never|instead)\b/.test(text)) return false;
  const target = /(?:^| )(?:close|quit|exit) (?:the )?(.+?)(?: now| please)?$/.exec(text)?.[1];
  return !!target && (target.replaceAll(" ", "") === words(app).join("") || aliases.get(target) === app);
}

export function spokenFailure(note?: string): string | undefined {
  if (note?.startsWith("not sent: a text field")) return "A text box has the keyboard focus, so I didn't press that key.";
  const reason = /^([a-z_]+)(?::|$)/.exec(note ?? "")?.[1];
  // An internal error (an API's "400 Invalid image dimensions") means nothing to the user.
  if (reason === "error") return "Something went wrong on my side, so I stopped.";
  if (reason && SPOKEN[reason]) return SPOKEN[reason]!;
  // Anything else (a driver message, a permission): the brain says it in plain words (explainFailure).
  return undefined;
}

/** A PNG scaled down to at most `width` pixels wide (macOS sips), and its size. */
async function fitImage(png: Buffer, width: number): Promise<{ png: Buffer; width: number; height: number }> {
  // JPEG: a quarter of the PNG's upload for the same clicks (Resolve ruler test: 157 vs 570 KB, same points
  // within 3 px, no slower; Dec 19). Scaled to at most `width` pixels wide.
  const size0 = pngSize(png);
  const { mkdtemp, readFile, writeFile, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const dir = await mkdtemp(join(tmpdir(), "jevdrive-look-"));
  try {
    const src = join(dir, "in.png"), out = join(dir, "out.jpg");
    await writeFile(src, png);
    const resize = size0.width > width ? ["--resampleWidth", String(width)] : [];
    await run("sips", ["-s", "format", "jpeg", "-s", "formatOptions", "80", ...resize, src, "--out", out]);
    const fitted = await readFile(out);
    const w = size0.width > width ? width : size0.width;
    return { png: fitted, width: w, height: Math.round((size0.height * w) / size0.width) };
  } catch {
    return { png, ...size0 };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** Width and height from a PNG's IHDR. */
function pngSize(png: Buffer): { width: number; height: number } {
  return { width: png.readUInt32BE(16), height: png.readUInt32BE(20) };
}

/** Whether this surface is what its window shows now (a browser: its tab is the one showing). */
const onScreen = (s: Surface): Promise<boolean> => s instanceof BrowserSurface ? s.isSelected() : s.alive();
