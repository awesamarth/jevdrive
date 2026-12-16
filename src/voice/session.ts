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
import { BrowserSurface, checkOwnBrowser } from "../surface/browser";
import { NativeSurface } from "../surface/native";
import { CHROMIUM_BROWSERS, resolveBrowser } from "../surface/browsers";
import type { Surface } from "../surface/types";
import { makeBrain, type Brain, type Turn } from "./brain";
import pkg from "../../package.json";
import { searchQuery, searchTask, systemPrompt, Utterance, type Command } from "./planner";
import { appAliases, appAt, clause, literalSearch, namedControl, searchResult, words } from "./reflex";

const run = promisify(execFile);

/** Testing: browser work goes to a fresh Cua-launched Chrome profile instead of the user's own browser. */
const ISOLATED = process.env.JEVDRIVE_VOICE_BROWSER === "isolated";

export type VoiceEvent = Record<string, unknown> & { type: string };

interface App { name: string; bundle_id?: string; pid?: number; running?: boolean; active?: boolean }

interface Entry { said: string; navigation?: string; commands: { cmd: Command; status: string; note?: string }[] }

export class VoiceSession {
  private brain: Brain;
  private apps: App[] = [];
  private system = "";
  /** Where tasks run: the app (and browser tab) the last command worked in. */
  private target?: { app: string; surface?: Surface };
  private front?: { app: string; title?: string; pid: number; windowId: number };
  private readonly localPages = new WeakMap<Command, { surface: BrowserSurface; url: string }>();
  private queue: { cmd: Command; entry: Entry["commands"][number]; id: number }[] = [];
  private busy = false;
  private current?: { id: number; runId?: string; stopped?: boolean; reflex?: boolean };
  private utterance?: Utterance;
  private utterances = 0;
  private commands = 0;
  private history: Entry[] = [];
  private lastResult?: string;
  private t0 = performance.now();
  private followUps = 0;
  private aliases = new Map<string, string>();
  /** Tabs this session opened: a later site may replace their page (never a tab of the user's). */
  private ownTabs = new WeakSet<Surface>();
  /** Browsers macOS doesn't let Cua work inside (no per-app grant yet). */
  private blocked = new Set<string>();
  /** This request's reflexes: what fired, and what they did (told to the brain). */
  private reflexes = { fired: new Set<string>(), apps: new Set<string>(), did: [] as string[], prev: [] as string[] };
  /** Clickable labels of the window work happens in, read while idle (for click reflexes). */
  private view?: { app: string; labels: string[]; surface: Surface; searchUrl?: string };
  private readVersion = 0;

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
    this.system = systemPrompt({
      host: process.env.JEVDRIVE_VOICE_HOST || "jevdrive voice, a voice assistant run from the command line",
      brain: await this.brain.about(),
      engine: `jevdrive ${pkg.version}`,
      os, apps: names, browsers,
    });
    const cleared = await clearDeadLocks(join(homedir(), ".jevdrive", "locks"));
    if (cleared.length) this.send({ type: "note", message: `removed ${cleared.length} lock(s) left by an engine that was killed` });
    await this.refreshFront();
    this.send({ type: "ready", brain: this.brain.label, apps: names.length });
    void this.checkBrowsers();
  }

  // ---- speech in ----------------------------------------------------------------------------

  /** Push-to-talk pressed: a new utterance. Work already running keeps running. */
  begin(): void {
    // A request the user already finished keeps planning (its last command may still be on the way).
    if (this.utterance && !this.utterance.heard) this.utterance.close();
    const id = ++this.utterances;
    this.t0 = performance.now();
    const entry: Entry = { said: "", commands: [] };
    this.history.push(entry);
    if (this.history.length > 9) this.history.shift();
    this.followUps = 0;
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
      log: (e) => this.send(e as VoiceEvent),
    }, id);
    this.utterance = u;
    // Planning of this request is over (nothing more will be issued for it): lets a UI stop its spinner.
    void u.done.then(() => this.send({ type: "planned", utterance: id, commands: u.issued.length }));
    void this.refreshFront().then(() => this.look());
    this.send({ type: "listening", utterance: id });
  }

  partial(text: string): void {
    if (!this.utterance) this.begin();
    this.history.at(-1)!.said = text;
    this.reflex(text);
    this.utterance!.partial(text);
  }

  /** Act on the words just said, before the brain answers (reflex.ts). */
  private reflex(text: string): void {
    const w = words(text);
    const r = this.reflexes;
    const app = appAt(w, this.aliases);
    if (app && !r.apps.has(app)) {
      r.apps.add(app);
      r.did.push(`opened ${app}`);
      this.send({ type: "reflex", kind: "app", app });
      this.issue({ op: "app", name: app }, this.history.at(-1)!, true);
      return;
    }
    // A click waits until the word is settled: the recognizer often rewrites the newest word ("sound"
    // -> "soundcloud"). Settled = the same in two partials in a row, or followed by another word.
    let n = 0;
    while (n < w.length && n < r.prev.length && w[n] === r.prev[n]) n++;
    r.prev = w;
    const view = this.view;
    if (!view || !this.idle || view.app !== (this.target?.app ?? this.front?.app)) return;
    const said = clause(w.slice(0, n));
    const label = namedControl(said, view.labels);
    if (!label || r.fired.has(label)) return;
    r.fired.add(label);
    this.send({ type: "reflex", kind: "click", label });
    this.issue({ op: "task", goal: said.join(" "), reflex: true }, this.history.at(-1)!, true);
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
      let s: Surface | undefined = t?.surface && (await t.surface.alive()) ? t.surface : undefined;
      const front = this.front;
      if (!s && front && (!t || t.app === front.app)) {
        const browser = resolveBrowser(front.app);
        s = browser ? await BrowserSurface.selected(browser, front.pid, front.windowId) : await NativeSurface.open(front.app);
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
    if (text !== undefined) this.history.at(-1)!.said = text;
    this.send({ type: "heard", text: this.history.at(-1)!.said });
    // Every word is final now.
    this.reflexes.prev = words(this.history.at(-1)!.said);
    this.reflex(this.history.at(-1)!.said);
    this.utterance!.final(text);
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
    const item = { cmd, entry: { cmd, status: "queued" }, id };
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
          note = await this.execute(item.cmd, item.id);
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
          // Later commands built on this one: drop them, and let the brain decide what to do or say.
          for (const q of this.queue) q.entry.status = "cancelled";
          this.queue = [];
          if (this.localPages.has(item.cmd)) {
            this.send({ type: "say", id: item.id, text: "I couldn't confirm that search. I stopped rather than retry in a different tab." });
          } else this.followUp(item.cmd, note ?? "failed");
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
  private async execute(cmd: Command, id: number): Promise<string | undefined> {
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
          if (cur instanceof BrowserSurface && cur.mode === "isolated" && (await cur.alive())) await cur.navigate(cmd.url);
          else this.target = { app: "Google Chrome", surface: await BrowserSurface.open("isolated", { url: cmd.url }) };
          await this.toFront(this.target!.surface!);
          return undefined;
        }
        const browser = this.browserFor(cmd.browser);
        if (!browser) {
          await run("open", [cmd.url]);
          this.target = undefined;
          return "opened in the default browser";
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
          const host = hostOf(cmd.url);
          // Already there: the tab we work in, or the tab the user is looking at, is on that site.
          const cur = this.target?.surface;
          if (cur instanceof BrowserSurface && cur.appName === chromium.name && (await cur.alive())) {
            if (hostOf((cur.ref() as { url?: string }).url) === host) { await this.toFront(cur); return "already open"; }
            // A tab we opened: go there in it instead of stacking another tab.
            if (this.ownTabs.has(cur)) { await cur.navigate(cmd.url); await this.toFront(cur); return undefined; }
          }
          const seen = await BrowserSurface.open("mine", { browser: chromium.name });
          if (hostOf((seen.ref() as { url?: string }).url) === host) {
            this.target = { app: chromium.name, surface: seen };
            await this.toFront(seen);
            return "already open in the tab in front";
          }
          const s = await BrowserSurface.open("mine", { url: cmd.url, browser: chromium.name });
          this.ownTabs.add(s);
          this.target = { app: chromium.name, surface: s };
          await this.toFront(s);
          return undefined;
        } catch (e) {
          const message = e instanceof Error ? e.message : String(e);
          await run("open", ["-a", chromium.name, cmd.url]);
          this.target = { app: chromium.name };
          if (/blocking|not permitted|grant/i.test(message)) {
            this.blocked.add(chromium.name);
            this.send({ type: "say", id, text: `I can open pages in ${chromium.name} but can't click in it yet. Allow it once: System Settings › Privacy & Security, turn on ${chromium.name} for Cua Driver Local, then run jevdrive setup --own-browser.` });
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
        if (keys.length > 1) await cua.call("hotkey", { pid, keys });
        else await cua.call("press_key", { pid, key: keys[0] });
        return undefined;
      }
      case "ask": {
        const surface = await this.surfaceFor();
        const text = screenText(await surface.observe()).join("\n").slice(0, 8000);
        const answer = await this.brain.stream(
          "You answer the user's question about their screen out loud, in one or two short sentences, from the screen text below. " +
            "Plain spoken words: no lists, no markdown. If the screen text doesn't answer it, say so briefly.",
          `Question: ${cmd.question}\n\nScreen (${surface.appName}):\n${text}`,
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
        const options = cmd.reflex ? { maxSteps: 1, minConfidence: 0.8 } : { maxSteps: 15 };
        const r = await startRun({ goal: cmd.goal, app: surface.appName, inputs: cmd.inputs, options }, { surface, hooks })
          .then(summarize);
        if (cmd.reflex) return r.steps_taken.length ? "acted" : "nothing";
        this.lastResult = `task ${JSON.stringify(cmd.goal)}: ${r.status}${r.reason ? ` (${r.reason})` : ""}${r.error ? `: ${r.error}` : ""}. ` +
          `Screen now: ${(r.final_view ?? []).slice(0, 12).join(" | ").slice(0, 1200)}`;
        // Attended: the user sees the result. Jev unsure whether to stop after progress is not a failure.
        if (r.status === "done" || r.status === "unverified" || (r.reason === "completion_uncertain" && r.steps_taken.length > 0)) return undefined;
        if (r.status === "stopped") return "stopped";
        return `FAILED:${r.reason ?? r.status}${r.error ? `: ${plainError(r.error)}` : ""}`;
      }
    }
    return undefined;
  }

  /** After a failure: one brain call (no new speech) to try another way or tell the user. */
  private followUp(cmd: Command, why: string): void {
    if (this.followUps >= 1) {
      this.send({ type: "say", text: `I couldn't finish that: ${why.split(/[.:]/)[0]}.` });
      return;
    }
    this.followUps++;
    const entry = this.history.at(-1)!;
    const u = new Utterance({
      brain: this.brain,
      system: () => this.system,
      history: () => this.turns(),
      context: async () => `${await this.context()}\nThe last command failed: ${JSON.stringify(cmd)}: ${why}.\nNo new speech. What ran before it is done and still open (don't open it again). Either finish the request another way (not the same command again), or say in one sentence what went wrong and what the user can do.`,
      issue: (c) => this.issue(c, entry),
      log: (e) => this.send(e as VoiceEvent),
    }, this.utterances);
    u.final(entry.said);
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

  private async surfaceFor(app?: string): Promise<Surface> {
    const want = app ? this.appNamed(app)?.name ?? app : this.target?.app ?? this.front?.app;
    if (!want) throw new Error("no app to work in");
    const t = this.target;
    if (t?.surface && t.app === want && (await t.surface.alive())) return t.surface;
    const chromium = resolveBrowser(want);
    if (ISOLATED && chromium) {
      if (t?.surface instanceof BrowserSurface && (await t.surface.alive())) return t.surface;
      this.target = { app: chromium.name, surface: await BrowserSurface.open("isolated", { url: "about:blank" }) };
      return this.target.surface!;
    }
    // The tab the user is looking at in their own browser (voice: they mean the page in front of them).
    const surface: Surface = chromium ? await BrowserSurface.open("mine", { browser: chromium.name }) : await NativeSurface.open(want);
    this.target = { app: want, surface };
    return surface;
  }

  private async toFront(s: Surface): Promise<void> {
    const ref = s.ref();
    const windows = await this.refreshFront();
    if (this.front?.pid === ref.pid && this.front.windowId === ref.window_id) return;
    // With a single visible browser window already selected, activate the app. Exact AX
    // focus verification can time out even though the browser tab is usable via Cua.
    const visible = windows.filter(w => w.pid === ref.pid);
    const single = ref.kind === "browser" && visible.length === 1 && visible[0].window_id === ref.window_id;
    await cua.call("bring_to_front", single ? { pid: ref.pid } : { pid: ref.pid, window_id: ref.window_id }).catch(() => {});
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
      this.send({ type: "permission", browser: b.name, message: `Allow ${b.name}: System Settings › Privacy & Security, turn on ${b.name} for Cua Driver Local, then run jevdrive setup --own-browser. Until then I can open pages in it but not click or type.` });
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

function hostOf(url?: string): string {
  try { return new URL(url ?? "").host.replace(/^(www|m)\./, ""); } catch { return ""; }
}
