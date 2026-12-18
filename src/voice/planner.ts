// Live speech → commands. The brain reads the transcript as it grows and writes one command per line;
// each line is acted on as soon as it is complete, so work starts while the user is still talking.
//
// Calls on the growing transcript overlap (up to MAX_IN_FLIGHT); each command goes in its slot, so two
// calls never issue the same one. The brain may write a `draft` of the instruction still being spoken:
// when the user pauses, or lets go, on the words that call saw, the draft runs without another call.
import type { Brain, Turn } from "./brain";

export type Command =
  | { op: "app"; name: string }
  | { op: "url"; url: string; browser?: string; tab?: "new" | "current" }
  | { op: "task"; goal: string; app?: string; inputs?: { text: string; field?: string; submit?: boolean }[]; reflex?: boolean }
  | { op: "keys"; keys: string }
  | { op: "say"; text: string }
  | { op: "ask"; question: string }
  | { op: "stop" };

export function searchTask(query: string): Extract<Command, { op: "task" }> {
  return { op: "task", goal: `Search results for ${query} are showing`, inputs: [{ text: query, submit: true }] };
}

export function searchQuery(cmd: Command): string | undefined {
  if (cmd.op !== "task" || cmd.inputs?.length !== 1) return;
  const input = cmd.inputs[0];
  if (input?.submit && cmd.goal === searchTask(input.text).goal) return input.text;
}

export interface PromptEnv {
  /** What the user is talking to, said by the host app (JEVDRIVE_VOICE_HOST). */
  host: string;
  /** The brain's own description (Brain.about). */
  brain: string;
  engine: string;
  os: string;
  apps: string[];
  browsers: string[];
}

export function systemPrompt(e: PromptEnv): string {
  return `You are ${e.host}. The user holds a key and talks; you act on their Mac while they are still talking.

About you (answer honestly when asked):
- Your model: ${e.brain}.
- Your hands: ${e.engine}. Inside a window, TypeSafe's Jev model picks each click and Cua Driver performs it.
- What you see: the front window's name, the results of your commands, and the current window's text when you use "ask". No screenshots.
- Memory: this conversation since the app started (the turns above). Nothing older.
- Computer: ${e.os}. Each message has the time.

Reply with commands, one JSON object per line, nothing else:
{"op":"app","name":"<app>"}  open or switch to an app
{"op":"url","url":"https://...","browser":"<app, if named>","tab":"new"}  navigate directly. Use "tab":"current" ONLY if explicitly asked for this/same/current tab. Never type a destination URL into a page field.
{"op":"search","query":"<query>"}  search the current site or app, nothing further. Correct obvious speech recognition errors in names.
{"op":"task","goal":"<end state>","inputs":[{"text":"<exact text>","submit":true}]}  clicks and typing in the current app or tab, done by the UI agent. goal: the end state the user asked for, no further ("search results for cat videos are showing"). inputs only when typing: the user's words, or text you write for them; submit presses Enter. Add "app" for another app.
{"op":"keys","keys":"cmd+t"}  a key or shortcut in the current app. In a browser: back cmd+[, forward cmd+], reload cmd+r, new tab cmd+t, close tab cmd+w, next tab ctrl+tab, previous tab ctrl+shift+tab, close a popup or menu escape. A video in front: play or pause k (YouTube) or space.
{"op":"ask","question":"..."}  a question about the screen, answered from the window's text once earlier commands finish
{"op":"say","text":"..."}  your reply in a sentence or two: chat, questions about you or anything off-screen, or a problem. Not to acknowledge commands.
{"op":"stop"}  stop running and queued work (stop, cancel, or a correction: "no, in Brave"), then the corrected commands
{"op":"draft","cmd":{...}}  the instruction the user is in the middle of, if already clear (not run)

Rules:
- A spoken search query can contain “and”. While still talking, draft the full query so far, even if tentative; never submit a fragment ending at “and”.
- The transcript is live speech and grows. An instruction is finished when the user moves on to the next one, pauses, or the transcript is final: write it then. Otherwise end with at most one draft. A reply (say) waits until the user pauses or the transcript is final: draft it until then.
- Never repeat what was already issued for this request. Nothing new: write nothing.
- Fewest commands: "open chrome, go to youtube, search cats" = app, url, search. A site is a url, not a task.
- Do only what was asked; nothing that sends, posts, buys, deletes or pays unless clearly asked.
- Speech recognition mishears: map names to the closest app ("google crow" = Google Chrome).
- "this", "it", "the video", "the page" mean what is in the front window. In a browser, a page or section name (settings, messages, notifications, profile, inbox) means that site's page: a task in the browser, not a Mac app, unless the user says the app.
- An instruction whose words could still change where it goes ("go to settings" before "...YouTube settings") is not finished: draft it until the user moves on or pauses.
- Complaints and questions about what you did ("why did you go back?", "what are you doing?") are not instructions: never repeat or undo an action because of them. Answer briefly (say) only when the user pauses.

Apps: ${e.apps.join(", ")}
Browsers the UI agent can work inside: ${e.browsers.join(", ") || "none running"}`;
}

const OPS = new Set(["app", "url", "task", "keys", "say", "ask", "stop"]);

/** One command (or draft) from one line of the brain's output; undefined for anything else. */
export function parseLine(line: string): { cmd: Command; draft: boolean } | undefined {
  const s = line.trim().replace(/^```\w*|```$/g, "").trim();
  if (!s.startsWith("{")) return undefined;
  let o: any;
  try { o = JSON.parse(s); } catch { return undefined; }
  const draft = o.op === "draft";
  const c = draft ? o.cmd : o;
  if (c?.op === "search" && typeof c.query === "string" && c.query.trim() && !/[\r\n]/.test(c.query)) return { cmd: searchTask(c.query.trim()), draft };
  if (!c || typeof c !== "object" || !OPS.has(c.op)) return undefined;
  if (c.op === "app" && typeof c.name !== "string") return undefined;
  if (c.op === "url" && (typeof c.url !== "string" || !/^https?:\/\//.test(c.url))) return undefined;
  if (c.op === "url" && c.tab !== undefined && c.tab !== "new" && c.tab !== "current") return undefined;
  if (c.op === "task" && typeof c.goal !== "string") return undefined;
  if (c.op === "task" && c.inputs !== undefined) {
    if (!Array.isArray(c.inputs)) return undefined;
    c.inputs = c.inputs.filter((i: any) => i && typeof i.text === "string" && i.text).slice(0, 10);
    if (!c.inputs.length) delete c.inputs;
  }
  if (c.op === "keys" && typeof c.keys !== "string") return undefined;
  if (c.op === "say" && typeof c.text !== "string") return undefined;
  if (c.op === "ask" && typeof c.question !== "string") return undefined;
  return { cmd: c as Command, draft };
}

const norm = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();

export interface PlannerIO {
  brain: Brain;
  system: () => string;
  /** Earlier turns of the conversation. */
  history?: () => Turn[];
  /** The state of things now (time, screen, work), fresh for each call. */
  context: () => Promise<string>;
  issue: (cmd: Command) => void;
  /** A complete literal instruction on a known surface. Pure; called again at commit. */
  local?: (text: string) => Command | "handled" | undefined;
  log?: (event: Record<string, unknown>) => void;
}

/** Brain calls on a growing transcript may overlap (each takes ~1.3 s; a clause the user just finished
 * waits for the next call to start, so overlapping cuts that wait). */
const MAX_IN_FLIGHT = Number(process.env.JEVDRIVE_VOICE_IN_FLIGHT ?? 2);
const MIN_GAP_MS = Number(process.env.JEVDRIVE_VOICE_GAP_MS ?? 500);
/** The user just started a new instruction ("... and then"): the one before it is finished. Plan at once,
 * past the gap and the cap: this is the moment a command becomes ready. Other moments still get calls. */
const BOUNDARY = /(?:^|\s)(?:and|then|also|after that|next|phir|fir|aur|uske baad)$/i;
const SAME_TAB = /\b(?:same|current|this|existing|active) tab\b|\b(?:isi|issi) tab (?:me|mein)\b/i;
/** No new words for this long while the key is held: the user paused, so what they said so far is finished. */
const PAUSE_MS = Number(process.env.JEVDRIVE_VOICE_PAUSE_MS ?? 700);

interface Call {
  seq: number;
  text: string;
  finished: boolean;
  /** Started after the user paused on these words. */
  paused: boolean;
  /** Its draft was run (at a pause): never run it again. */
  draftUsed?: boolean;
  /** Another call filled one of its slots with a different command: it planned on an outdated list. */
  conflicted?: boolean;
  /** Commands issued when this call started: its n-th new line is command number base + n. */
  base: number;
  added: number;
  draft?: Command;
  controller: AbortController;
}

/** One utterance (one push-to-talk), planned while it is spoken. */
export class Utterance {
  private text = "";
  private finished = false;
  private readonly calls = new Set<Call>();
  private seq = 0;
  private lastStart = 0;
  private lastStartedText = "";
  private timer?: ReturnType<typeof setTimeout>;
  private pauseTimer?: ReturnType<typeof setTimeout>;
  /** The words the user paused on. */
  private pausedText?: string;
  private handledText?: string;
  /** The newest call that has ended. */
  private latest?: Call;
  /** After the final transcript: the running call on the same words whose end decides. */
  private awaiting?: Call;
  readonly issued: Command[] = [];
  private closed = false;
  get isClosed(): boolean { return this.closed; }

  /** The user let go: only planning of what they said is left. */
  get heard(): boolean {
    return this.finished;
  }
  private resolveDone!: () => void;
  /** Resolves when the final transcript has been planned. */
  readonly done = new Promise<void>((r) => (this.resolveDone = r));

  constructor(private readonly io: PlannerIO, readonly id: number) {}

  partial(text: string): void {
    if (this.finished || this.closed || norm(text) === norm(this.text)) return;
    this.text = text;
    this.pausedText = undefined;
    this.schedule();
    clearTimeout(this.pauseTimer);
    this.pauseTimer = setTimeout(() => this.pause(), PAUSE_MS);
  }

  /** The user paused mid-speech: the newest call on these words decides (its draft runs now), else a call
   * that is told they paused. */
  private pause(): void {
    if (this.finished || this.closed) return;
    this.pausedText = norm(this.text);
    if (this.commitLocal()) return;
    const newest = this.newest();
    if (newest && norm(newest.text) === this.pausedText) {
      if (newest.draft && !newest.draftUsed && !newest.conflicted) this.useDraft(newest, "paused during stream");
      else this.planPausedSearch();
      return;
    }
    if (this.latest && norm(this.latest.text) === this.pausedText && (!newest || newest.seq < this.latest.seq)) return this.settlePause(this.latest);
    clearTimeout(this.timer);
    this.start();
  }

  /** A speculative call can return nothing because it was told the user is still talking.
   * Use a free slot at the pause instead of serially waiting for that empty reply. */
  private planPausedSearch(): void {
    const pending = this.newest();
    if (!pending || pending.paused || pending.draft || pending.added || this.calls.size >= MAX_IN_FLIGHT ||
        this.pausedText !== norm(pending.text) || !/\bsearch\s+\S/.test(this.pausedText)) return;
    clearTimeout(this.timer);
    this.start();
  }

  /** Claim the same planner slot as a cloud command. In-flight calls saw an older list; discard
   * them, but keep listening for subsequent clauses after a pause. */
  private commitLocal(): boolean {
    if (this.handledText === norm(this.text)) return true;
    const cmd = this.io.local?.(this.text);
    if (!cmd) return false;
    clearTimeout(this.timer);
    for (const call of this.calls) call.controller.abort();
    this.calls.clear();
    this.latest = undefined;
    this.handledText = norm(this.text);
    if (cmd === "handled") return true;
    this.issued.push(cmd);
    this.io.log?.({ type: "reflex", kind: "search", utterance: this.id });
    this.io.issue(cmd);
    return true;
  }

  /** The newest call saw the words the user paused on: run its draft, or ask once more, told they paused. */
  private settlePause(call: Call): void {
    if (call.draft) { if (!call.draftUsed) this.useDraft(call, "paused: ran its draft"); }
    else if (!call.paused) this.start();
  }

  private newest(): Call | undefined {
    return [...this.calls].sort((a, b) => b.seq - a.seq)[0];
  }

  private useDraft(call: Call, note: string): void {
    call.draftUsed = true;
    this.io.log?.({ type: "plan", utterance: this.id, call: call.seq, note });
    this.place(call, call.draft!);
  }

  final(text?: string): void {
    if (this.finished || this.closed) return;
    if (text !== undefined) this.text = text;
    this.finished = true;
    clearTimeout(this.timer);
    clearTimeout(this.pauseTimer);
    if (!norm(this.text) || this.commitLocal()) return this.finish();
    const same = (c?: Call) => !!c && norm(c.text) === norm(this.text);
    const newest = this.newest();
    // The newest finished call saw exactly these words and drafted the last clause (or that draft already
    // ran at a pause): nothing is left to plan.
    if (same(this.latest) && (this.latest!.draft || this.latest!.paused) && (!newest || newest.seq < this.latest!.seq)) {
      if (this.latest!.draft && !this.latest!.draftUsed) this.useDraft(this.latest!, "final = last partial; ran its draft");
      return this.finish();
    }
    // A call on these words is running: its end decides (its draft, or one more call).
    if (same(newest)) {
      this.awaiting = newest;
      if (newest?.draft && !newest.draftUsed && !newest.conflicted) this.useDraft(newest, "final during stream");
      return;
    }
    this.start();
  }

  /** Stop planning this utterance (a newer one started, or the user cancelled). */
  close(): void {
    for (const c of this.calls) c.controller.abort();
    this.finish();
  }

  private finish(): void {
    if (this.closed) return;
    this.closed = true;
    clearTimeout(this.timer);
    clearTimeout(this.pauseTimer);
    this.resolveDone();
  }

  /** A call's next command goes in its slot; a slot another call already filled is skipped. */
  private place(call: Call, cmd: Command): void {
    const slot = call.base + call.added++;
    if (slot < this.issued.length) {
      if (searchQuery(cmd) && searchQuery(this.issued[slot]!)) return;
      if (JSON.stringify(this.issued[slot]) !== JSON.stringify(cmd)) call.conflicted = true;
      return;
    }
    if (this.closed) return;
    // A recognizer rewriting the same query isn't a second spoken search instruction.
    if (searchQuery(cmd)) {
      const spoken = norm(call.text).match(/\bsearch\b/g)?.length ?? 0;
      if (this.issued.filter(searchQuery).length >= Math.max(1, spoken)) return;
    }
    this.issued.push(cmd);
    this.io.issue(cmd);
  }

  private schedule(): void {
    if (this.closed || this.finished || norm(this.text) === norm(this.lastStartedText)) return;
    if (this.handledText === norm(this.text) || this.io.local?.(this.text)) return;
    // A bare verb has no target yet. Pause/final still asks the brain if it stays incomplete.
    if (/^(?:please )?(?:open|launch|go to|switch to|search(?: for)?|type|click(?: on)?)$/.test(norm(this.text))) return;
    if (BOUNDARY.test(norm(this.text)) && this.calls.size <= MAX_IN_FLIGHT) { clearTimeout(this.timer); this.start(); return; }
    if (this.calls.size >= MAX_IN_FLIGHT) return; // the next call to end starts one
    const wait = this.lastStart + MIN_GAP_MS - performance.now();
    clearTimeout(this.timer);
    if (wait > 0) this.timer = setTimeout(() => this.schedule(), wait);
    else this.start();
  }

  private start(): void {
    if (this.closed) return;
    const call: Call = { seq: ++this.seq, text: this.text, finished: this.finished, paused: !this.finished && this.pausedText === norm(this.text), base: this.issued.length, added: 0, controller: new AbortController() };
    this.calls.add(call);
    this.lastStart = performance.now();
    this.lastStartedText = call.text;
    void this.run(call);
  }

  private async run(call: Call): Promise<void> {
    const started = performance.now();
    let buf = "";
    let lines = 0;
    const onLine = (line: string, p = parseLine(line)) => {
      if (!p || call.controller.signal.aborted) return;
      lines++;
      // A site name can be followed by a tab qualifier. An earlier partial cannot choose
      // a new tab after the speaker has specified the current one (or vice versa).
      if (p.cmd.op === "url") {
        const same = SAME_TAB.test(norm(call.text));
        if (same !== SAME_TAB.test(norm(this.text))) return;
        if (!call.finished && !call.paused && /\bin(?: the| a)?(?: same| current| this| new)?$/.test(norm(this.text))) return;
        if (p.cmd.tab === "current" && !same) {
          // Don't silently discard a navigation when speech recognition lost the tab qualifier.
          if (norm(call.text) !== norm(this.text)) return;
          p.cmd = { op: "say", text: "Did you mean the current tab or a new tab?" };
          p.draft = !call.finished && !call.paused;
        }
      }
      const search = searchQuery(p.cmd);
      // A partial may have ended at a conjunction inside a title. A newer transcript owns
      // the query; an older call may still supply the navigation preceding it.
      if (search && norm(call.text) !== norm(this.text)) return;
      if (search && this.pausedText === norm(call.text) && call.base + call.added === this.issued.length) {
        // The first answer on these exact words wins. Don't wait for the other in-flight
        // draft or let its different capitalization trigger another planning pass.
        for (const other of this.calls) {
          if (other !== call && other.base === call.base && norm(other.text) === this.pausedText && !other.added) {
            other.controller.abort();
            this.calls.delete(other);
            if (this.awaiting === other) this.awaiting = call;
          }
        }
        call.draft = p.cmd;
        this.useDraft(call, "search settled at pause");
        return;
      }
      if (p.draft || (search && !call.finished && !call.paused && BOUNDARY.test(norm(call.text)))) {
        call.draft = p.cmd;
        if (!call.draftUsed && !call.conflicted && call.seq === this.seq &&
            (this.pausedText === norm(call.text) || this.awaiting === call)) this.useDraft(call, "settled while streaming");
        return;
      }
      this.io.log?.({ type: "plan", utterance: this.id, call: call.seq, ms: Math.round(performance.now() - started), cmd: p.cmd });
      this.place(call, p.cmd);
    };
    try {
      const user = await this.userPrompt(call);
      await this.io.brain.stream(this.io.system(), user, (delta) => {
        buf += delta;
        let i;
        while ((i = buf.indexOf("\n")) >= 0) { onLine(buf.slice(0, i)); buf = buf.slice(i + 1); }
        // The last JSON object often has no trailing newline. Don't wait for stream teardown.
        if (buf.trimEnd().endsWith("}")) {
          const parsed = parseLine(buf);
          if (parsed) { onLine(buf, parsed); buf = ""; }
        }
      }, call.controller.signal);
      if (buf.trim()) onLine(buf);
    } catch (e) {
      if (!call.controller.signal.aborted) this.io.log?.({ type: "error", where: "brain", message: e instanceof Error ? e.message : String(e) });
    }
    this.calls.delete(call);
    if (call.controller.signal.aborted || this.closed) return;
    this.io.log?.({ type: "plan_call", utterance: this.id, call: call.seq, finished: call.finished, ms: Math.round(performance.now() - started), lines, chars: call.text.length });
    if (!this.latest || call.seq > this.latest.seq) this.latest = call;
    // Other calls issued commands while this one ran and it wrote something else in their place (say, one
    // task for two instructions): what it wrote after them may be missing. The newest call plans again
    // on the same words, with the list as it is now.
    if (call.conflicted && call.seq === this.seq) {
      this.io.log?.({ type: "plan", utterance: this.id, call: call.seq, note: "planned on an outdated list; again" });
      this.start();
      return;
    }
    if (call.finished) return this.finish();
    if (this.finished) {
      if (this.awaiting !== call) return;
      // The final transcript arrived during this call, with the same words: its draft is the last command.
      if (call.draft && !call.draftUsed) { this.useDraft(call, "final during call; ran its draft"); return this.finish(); }
      if (call.paused || call.draftUsed) return this.finish();
      this.start();
      return;
    }
    // Ended on the words the user paused on: what it drafted is finished now.
    if (this.pausedText === norm(call.text) && this.latest === call && !this.newest()) return this.settlePause(call);
    this.planPausedSearch();
    this.schedule();
  }

  private async userPrompt(call: Call): Promise<Turn[]> {
    const issued = this.issued.slice(0, call.base);
    const list = issued.length ? `Already issued for this request:\n${issued.map((c) => JSON.stringify(c)).join("\n")}` : "Already issued for this request: nothing.";
    const state = call.finished ? "final" : call.paused ? "the user paused, still holding the key" : "still talking";
    return [...(this.io.history?.() ?? []), { role: "user", text: `${await this.io.context()}\n${list}\nTranscript (${state}): ${JSON.stringify(call.text)}` }];
  }
}
