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
import { BrowserSurface, checkOwnBrowser, userTabs } from "../surface/browser";
import { sleep } from "../util/rt";
import { NativeSurface } from "../surface/native";
import { CHROMIUM_BROWSERS, resolveBrowser } from "../surface/browsers";
import type { Surface } from "../surface/types";
import { makeBrain, type Brain, type Turn } from "./brain";
import pkg from "../../package.json";
import { parseLine, searchQuery, searchTask, systemPrompt, Utterance, type Command } from "./planner";
import { appAliases, appAt, clause, literalSearch, namedControl, quickCommand, searchResult, words } from "./reflex";

const run = promisify(execFile);

/** Testing: browser work goes to a fresh Cua-launched Chrome profile instead of the user's own browser. */
const ISOLATED = process.env.JEVDRIVE_VOICE_BROWSER === "isolated";
/** Screenshots the brain may ask for per request, and the width they are scaled to (pixels). */
const MAX_LOOKS = 8;
const LOOK_WIDTH = 1280;

export type VoiceEvent = Record<string, unknown> & { type: string };

interface App { name: string; bundle_id?: string; pid?: number; running?: boolean; active?: boolean }

interface Entry { said: string; navigation?: string; commands: { cmd: Command; status: string; note?: string }[]; looks?: number; handedOver?: boolean; explained?: boolean }

export class VoiceSession {
  private brain: Brain;
  private apps: App[] = [];
  private system = "";
  /** Where tasks run: the app (and browser tab) the last command worked in. */
  private target?: { app: string; surface?: Surface };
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
  /** Tabs jevdrive opened in the user's browser this session, oldest first (Cua's stable tab key). */
  private openedTabs: { pid: number; app: string; key: string }[] = [];
  /** This request's reflexes: what fired, and what they did (told to the brain). */
  private reflexes = { fired: new Set<string>(), apps: new Set<string>(), did: [] as string[], prev: [] as string[] };
  /** Clickable labels of the window work happens in, read while idle (for click reflexes). */
  private view?: { app: string; labels: string[]; surface: Surface; searchUrl?: string };
  private readVersion = 0;

  /** What the system prompt says besides the brain (kept to rebuild it when the brain changes). */
  private prompt?: Omit<Parameters<typeof systemPrompt>[0], "brain">;

  constructor(private readonly emit: (e: VoiceEvent) => void, brain?: Brain) {
    loadKeyIntoEnv();
    this.brain = brain ?? makeBrain();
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
    this.system = systemPrompt({ ...this.prompt, brain: await this.brain.about() });
    const cleared = await clearDeadLocks(join(homedir(), ".jevdrive", "locks"));
    if (cleared.length) this.send({ type: "note", message: `removed ${cleared.length} lock(s) left by an engine that was killed` });
    await this.refreshFront();
    this.send({ type: "ready", brain: this.brain.label, apps: names.length });
    void this.checkBrowsers();
  }

  /** Switch to another brain (the user picked a model). Work already planned keeps its brain. */
  async useBrain(brain: Brain): Promise<void> {
    this.brain = brain;
    if (this.prompt) this.system = systemPrompt({ ...this.prompt, brain: await brain.about() });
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
    this.reflexes = { fired: new Set(), apps: new Set(), did: [], prev: [] };
    const u = new Utterance({
      brain: this.brain,
      system: () => this.system,
      history: () => this.turns(),
      context: () => this.context(),
      issue: (cmd) => this.issue(cmd, entry),
      local: (text) => this.localPlan(entry, text),
      quick: (segment) => this.quick(segment),
      log: (e) => this.send(e as VoiceEvent),
    }, id);
    this.utterance = u;
    void this.refreshFront().then(() => this.look());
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
    const w = words(text);
    const r = this.reflexes;
    let app = appAt(w, this.aliases);
    // With a website in front, "go to settings" / "open my messages" mean that site's pages: the reflex
    // opened System Settings on "can you go to settings ... YouTube settings". There, only "open <the app's
    // full name>" opens an app before the plan; the rest is the brain's call at the pause.
    if (app && resolveBrowser(this.front?.app ?? "")) {
      const said = w.join(" ");
      const full = app.toLowerCase();
      if (!new RegExp(`\\b(?:open|launch|start) (?:the )?${full.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`).test(said)) app = undefined;
    }
    if (app && !r.apps.has(app)) {
      r.apps.add(app);
      r.did.push(`opened ${app}`);
      this.send({ type: "reflex", kind: "app", app });
      this.issue({ op: "app", name: app }, this.history.at(-1)!, true);
      return;
    }
    // No click reflex: plans run at each pause now, and a reflex press plus the plan's own click would press
    // twice (it also pressed YouTube's "You" on "why are you ...").
  }

  /** The screenshot the brain last looked at, and how its pixels map to the window's (it may be scaled down). */
  private shot?: { pid: number; windowId: number; captureId: string; scale: number; at: number };

  /** `look`: a screenshot of the window work happens in goes to the brain with the request so far; the
   * commands it writes then run (a look can ask for another look, up to MAX_LOOKS per request). */
  private async lookAndPlan(why: string | undefined, request?: Entry): Promise<string | undefined> {
    if (!request) return "FAILED:nothing to look for";
    if ((request.looks = (request.looks ?? 0) + 1) > MAX_LOOKS) return "FAILED:looked enough times for this request; tell the user what you see";
    const surface = await this.surfaceFor().catch(() => undefined);
    const win = surface?.ref() ?? (this.front ? { pid: this.front.pid, window_id: this.front.windowId } : undefined);
    if (!win) return "FAILED:no window to look at";
    const fitted = await this.capture(win);
    if (!fitted) return "FAILED:could not capture the window";
    const done = request.commands.filter((c) => c.status !== "queued").map((c) => `${JSON.stringify(c.cmd)} [${c.status}${c.note ? `: ${c.note.slice(0, 120)}` : ""}]`);
    const text = [
      await this.context(),
      `The user said: ${JSON.stringify(request.said)}`,
      done.length ? `Done so far for it:\n${done.join("\n")}` : "",
      `You looked at the screen${why ? ` (${why})` : ""}. Attached: the window, ${fitted.width}×${fitted.height} pixels, top-left origin; click_at and drag use these pixels.`,
      "Write the next commands for the user's request (look again after acting if you need to check). Nothing left to do: write nothing.",
    ].filter(Boolean).join("\n");
    let out = "";
    await this.brain.stream(this.system, [...this.turns(), { role: "user", text, images: [fitted.png.toString("base64")] }], (d) => { out += d; });
    for (const line of out.split("\n")) {
      const p = parseLine(line);
      if (p && !p.draft) this.issue(p.cmd, request);
    }
    return undefined;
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

  /** A browser command said on its own (reflex.ts quickCommand), with a browser in front or being worked in. */
  private quick(segment: string): Command | undefined {
    const q = quickCommand(segment);
    if (!q) return;
    const inBrowser = this.target?.surface?.kind === "browser" || !!resolveBrowser(this.front?.app ?? "");
    if (!inBrowser) return;
    this.reflexes.did.push(q.what);
    return q.keys ? { op: "keys", keys: q.keys } : { op: "task", goal: `Click ${q.click}`, once: true };
  }

  /** Consume a literal instruction only after any preceding navigation has completed. */
  private localPlan(entry: Entry, text: string): Command | "handled" | undefined {
    if (this.history.at(-1) !== entry) return;
    const app = /^(?:please )?(?:open|launch|switch to) (.+)$/.exec(words(text).join(" "));
    if (app && this.reflexes.apps.has(this.aliases.get(app[1]!) ?? "")) return "handled";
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
      if (s && !(await s.alive())) return;
      const front = this.front;
      if (!s && front && (!t || t.app === front.app)) {
        const browser = resolveBrowser(front.app);
        s = browser ? await BrowserSurface.selected(browser, front.pid, front.windowId) : foreground(await NativeSurface.open(front.app));
      }
      if (!s || !this.idle || version !== this.readVersion) return;
      if (this.target?.app === s.appName) this.target.surface ??= s;
      const obs = await s.observe();
      if (!this.idle || version !== this.readVersion) return;
      const searchUrl = s instanceof BrowserSurface && searchField(obs.fields) && obs.url?.startsWith("https://") &&
        (ISOLATED || await s.selectedAt(obs.url).catch(() => false)) ? obs.url : undefined;
      if (!this.idle || version !== this.readVersion) return;
      this.view = { app: s.appName, surface: s, searchUrl, labels: obs.candidates.filter((c) => c.kind === "click" || c.kind === "open").map((c) => c.label) };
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
    this.reflexes.prev = words(entry.said);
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
    this.cancel();
    await cua.shutdown();
  }

  // ---- commands -------------------------------------------------------------------------------

  private issue(cmd: Command, entry: Entry, fromReflex = false): void {
    // An app a reflex already opened for this request: done.
    if (cmd.op === "app" && !fromReflex && this.reflexes.apps.has(this.appNamed(cmd.name)?.name ?? cmd.name)) {
      entry.commands.push({ cmd, status: "done", note: "already opened" });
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
          if (acted) this.reflexes.did.push(`clicked: ${JSON.stringify(item.cmd.goal)}`);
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
    switch (cmd.op) {
      case "app": {
        const app = this.appNamed(cmd.name);
        if (!app) return `FAILED:there is no app called ${JSON.stringify(cmd.name)} on this Mac`;
        if (ISOLATED && resolveBrowser(app.name)) { this.target = { app: app.name }; return "(test mode: the isolated browser stands in)"; }
        // Already in front ("in Resolve, ..." with Resolve open): nothing to do. `open -a` plus the window
        // wait cost up to 3 s on DaVinci Resolve for no effect.
        await this.refreshFront();
        if (this.front && this.front.app === app.name) {
          if (this.target?.app !== app.name) this.target = { app: app.name };
          return undefined;
        }
        await run("open", ["-a", app.name]);
        this.target = { app: app.name };
        // `open` returns before a just-launched app has its window. Wait for it (bounded), so whatever
        // comes next finds the app running and attaches to it instead of launching it again.
        await this.windowOf(app.name, 3000);
        if (resolveBrowser(app.name)) void this.checkBrowsers([app.name]);
        return undefined;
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
          this.target = { app: browser };
          return undefined;
        }
        if (this.blocked.has(chromium.name)) {
          // No permission to work inside it: show the page once, don't stack tabs.
          await run("open", ["-a", chromium.name, cmd.url]);
          this.target = { app: chromium.name };
          return `opened, but can't work inside ${chromium.name} until the user allows it (they were told how)`;
        }
        try {
          const s = await BrowserSurface.open("mine", { url: cmd.url, browser: chromium.name, tab: "new" });
          this.target = { app: chromium.name, surface: s };
          await this.toFront(s);
          void this.noteOpenedTab(s.pid);
          return undefined;
        } catch (e) {
          const message = e instanceof Error ? e.message : String(e);
          await run("open", ["-a", chromium.name, cmd.url]);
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
        // A key that types (a letter, a digit, space, delete) goes to whatever has keyboard focus: in a text
        // field it becomes text ("k" to pause YouTube landed in the address bar after a tab opened). Typing
        // is a task with inputs; `keys` is for shortcuts. So a typing key is sent only when no text field has
        // focus (Cua's focused_role). Without that answer (an older Cua), never in a browser.
        const modified = keys.some((k) => ["cmd", "ctrl", "alt"].includes(k));
        const types = !modified && (keys[0]!.length === 1 || ["space", "delete", "backspace", "forwarddelete"].includes(keys[0]!));
        if (types) {
          const win = this.target?.surface?.ref();
          const state = win ? await cua.call<{ focused_role?: string }>("get_window_state", {
            pid: win.pid, window_id: win.window_id, include_screenshot: false, max_elements: 1,
          }).catch(() => undefined) : undefined;
          const role = state?.focused_role;
          if (role ? /^AX(TextField|TextArea|ComboBox|SearchField)$/.test(role) : this.target?.surface?.kind === "browser") {
            return `FAILED:not sent: a text field has the keyboard focus, so "${cmd.keys}" would be typed into it; click the control instead`;
          }
        }
        if (keys.length > 1) await cua.call("hotkey", { pid, keys, post_action_wait: "none" });
        else await cua.call("press_key", { pid, key: keys[0], post_action_wait: "none" });
        if (keys.join("+") === "cmd+t") void this.noteOpenedTab(pid);
        return undefined;
      }
      case "close_tabs": return this.closeOpenedTabs(cmd.last);
      case "look": return this.lookAndPlan(cmd.why, request);
      case "click_at":
      case "drag": {
        const shot = this.shot;
        if (!shot || Date.now() - shot.at > 60_000) return "FAILED:look at the screen first (look), then use its coordinates";
        if (this.target?.surface?.kind === "browser") return "FAILED:click_at and drag work in Mac apps; in a browser use click or task";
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
        const surface = await this.surfaceFor();
        const [obs, shot] = await Promise.all([surface.observe(), this.capture(surface.ref()).catch(() => undefined)]);
        const text = screenText(obs).join("\n").slice(0, 8000);
        const answer = await this.brain.stream(
          "You answer the user's question about their screen out loud, in one or two short sentences, from the screenshot and the screen text. " +
            "Plain spoken words: no lists, no markdown. Who a person is: from names shown with them (title, channel, caption), never from their face. " +
            "If the screen doesn't answer it, say so briefly.",
          [{ role: "user", text: `Question: ${cmd.question}\n\nScreen text (${surface.appName}):\n${text}`, ...(shot ? { images: [shot.png.toString("base64")] } : {}) }],
          () => {},
        );
        if (answer.trim()) this.send({ type: "say", id, text: answer.trim() });
        return answer.trim() ? `answered: ${answer.trim()}` : undefined;
      }
      case "task": {
        const local = this.localPages.get(cmd);
        let surface: Surface;
        if (local && !ISOLATED) {
          // Never redirect dictated text to a different tab or a newly launched browser.
          await this.refreshFront();
          const f = this.front;
          if (!f || f.pid !== local.surface.pid || f.windowId !== local.surface.ref().window_id ||
              !(await local.surface.selectedAt(local.url))) return "FAILED:could not confirm the selected search page";
          surface = local.surface;
          this.target = { app: surface.appName, surface };
        } else {
          surface = await this.surfaceFor(cmd.app);
          await this.toFront(surface);
        }
        const hooks: RunHooks = {
          onStart: (runId) => { if (this.current) this.current.runId = runId; if (this.current?.stopped) void requestStop(runId).catch(() => {}); },
          onAction: (a) => this.send({ type: "point", id, label: a.label, kind: a.kind, ...(a.frame ? { frame: a.frame } : {}) }),
          onStep: (s) => this.send({ type: "step", id, text: s.text }),
        };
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
        const pressed = r.reason !== "action_failed" && r.steps_taken.some((s) => !s.startsWith("tried:"));
        if (cmd.reflex) return pressed ? "acted" : "nothing";
        // One click: pressing it is the whole job (it never wanders on to the next video).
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
          this.issue({ op: "look", why: `check whether this happened: ${cmd.goal}` }, request);
          return undefined;
        }
        if (r.status === "stopped") return "stopped";
        // In a Mac app, a task that found nothing to press goes to the brain once, with a screenshot: it
        // judges pictures better than Jev's screenshot step (Resolve's first clip: only in the overview strip,
        // Jev 0.31; Dec 19). Then the brain plans the clicks itself.
        if ((r.reason === "model_abstained" || r.reason === "low_confidence") && surface.kind === "native" && request && !request.handedOver) {
          request.handedOver = true;
          this.issue({ op: "look", why: `a task couldn't find what to press for "${cmd.goal}"; find it yourself and use click_at, drag or a more specific task` }, request);
          return "the task couldn't find what to press; looking to find it";
        }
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
      ?? this.apps.find((a) => a.name.toLowerCase().replace(/\.app$/, "").includes(k) || k.includes(a.name.toLowerCase()));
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
  }

  private async surfaceFor(app?: string): Promise<Surface> {
    const want = app ? this.appNamed(app)?.name ?? app : this.target?.app ?? this.front?.app;
    if (!want) throw new Error("no app to work in");
    const t = this.target;
    if (t?.surface && t.app === want) {
      // The user means the page in front of them: a browser binding holds only while its tab is still the
      // selected one. Switched tabs, a link that opened a new tab, a closed tab: bind the selected tab again.
      if (t.surface instanceof BrowserSurface ? await t.surface.isSelected() : await t.surface.alive()) return t.surface;
    }
    const chromium = resolveBrowser(want);
    if (ISOLATED && chromium) {
      if (t?.surface instanceof BrowserSurface && (await t.surface.alive())) return t.surface;
      this.target = { app: chromium.name, surface: await BrowserSurface.open("isolated", { url: "about:blank" }) };
      return this.target.surface!;
    }
    // The tab the user is looking at in their own browser (voice: they mean the page in front of them).
    const surface: Surface = chromium ? await BrowserSurface.open("mine", { browser: chromium.name }) : foreground(await NativeSurface.open(want));
    this.target = { app: want, surface };
    return surface;
  }

  private async toFront(s: Surface): Promise<void> {
    const ref = s.ref();
    const windows = await this.refreshFront();
    // The app is already in front: Cua works in its windows wherever they are, and an exact-window bring
    // to front of a dialog or panel fails after ~0.9 s on apps like DaVinci Resolve. Only switch apps.
    if (this.front?.pid === ref.pid) return;
    // With a single visible browser window already selected, activate the app. Exact AX
    // focus verification can time out even though the browser tab is usable via Cua.
    const visible = windows.filter(w => w.pid === ref.pid);
    const single = ref.kind === "browser" && visible.length === 1 && visible[0].window_id === ref.window_id;
    await cua.call("bring_to_front", single ? { pid: ref.pid } : { pid: ref.pid, window_id: ref.window_id }).catch(() => {});
  }

  /** A tab jevdrive just opened (it is the selected one): remember it, after the fact, so opening stays
   * as fast as the keystroke. Its key appears within a moment; a browser in the background reports no
   * selected tab, and then it is not remembered (close_tabs won't touch what it can't name). */
  private async noteOpenedTab(pid: number): Promise<void> {
    const app = this.apps.find((a) => a.pid === pid)?.name ?? this.target?.app;
    if (!app || !resolveBrowser(app)) return;
    for (let i = 0; i < 5; i++) {
      await sleep(100);
      const t = await userTabs(pid, app).catch(() => undefined);
      const active = t?.tabs.filter((x) => x.active === true && x.key);
      const tab = active?.length === 1 ? active[0]! : undefined;
      if (tab && !this.openedTabs.some((o) => o.key === tab.key)) { this.openedTabs.push({ pid, app, key: tab.key! }); return; }
    }
  }

  /** Close tabs jevdrive opened, newest first: each by its own id, only while it still shows the address
   * read just before, so the user's tabs are never touched. */
  private async closeOpenedTabs(last?: number): Promise<string | undefined> {
    const want = this.openedTabs.slice(-(last ?? this.openedTabs.length)).reverse();
    if (!want.length) return "FAILED:I haven't opened any tabs in this conversation";
    let closed = 0;
    for (const o of want) {
      const t = await userTabs(o.pid, o.app).catch(() => undefined);
      const tab = t?.tabs.find((x) => x.key === o.key);
      this.openedTabs = this.openedTabs.filter((x) => x !== o);
      if (!t || !tab) continue; // already closed
      const r = await cua.call<{ status?: string }>("browser_close_tab", { target_id: t.target_id, tab_id: tab.tab_id, ...(tab.url ? { expect_url: tab.url } : {}) })
        .catch(() => undefined);
      if (r?.status === "ok") closed++;
    }
    const asked = last ?? want.length;
    return closed === asked ? undefined : closed ? `closed ${closed} of the ${asked}; the others were already closed` : "FAILED:the tabs I opened were already closed";
  }

  private async targetPid(): Promise<number | undefined> {
    if (this.target?.surface) return this.target.surface.pid;
    const name = this.target?.app ?? this.front?.app;
    const { apps } = await cua.call<{ apps: App[] }>("list_apps");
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
      const { windows } = await cua.call<{ windows: any[] }>("list_windows", {}).catch(() => ({ windows: [] as any[] }));
      if (windows.some((w) => w.app_name === app && w.layer === 0 && w.is_on_screen)) return;
      await new Promise((r) => setTimeout(r, 100));
    }
  }

  private async refreshFront(): Promise<any[]> {
    try {
      const { windows } = await cua.call<{ windows: any[] }>("list_windows", {});
      const visible = windows.filter((x) => x.is_on_screen && x.on_current_space !== false && x.kind !== "window_sharing_indicator");
      const w = visible.filter(x => x.layer === 0 && Number.isInteger(x.z_index))
        .sort((a, b) => b.z_index - a.z_index)[0];
      this.front = w ? { app: w.app_name, title: w.title, pid: w.pid, windowId: w.window_id } : undefined;
      return visible;
    } catch { this.front = undefined; return []; }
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
    if (this.reflexes.did.length) lines.push(`Already done for this request as the user spoke (don't do again): ${this.reflexes.did.join("; ")}`);
    return lines.join("\n");
  }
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
};
/** Voice works in the app the user is watching: real input there (see NativeSurface.foreground). */
function foreground(s: NativeSurface): NativeSurface {
  s.foreground = true;
  return s;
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
