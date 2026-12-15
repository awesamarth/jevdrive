// Live speech → commands. The brain reads the transcript as it grows and writes one command per line;
// each line is acted on as soon as it is complete, so work starts while the user is still talking.
//
// One brain call at a time. A new partial transcript while a call runs marks it stale: the next call
// starts when it ends. The final transcript cancels a running call and starts its own at once (commands
// the cancelled call already wrote stay issued and are listed to the next call, so nothing repeats).
// The brain may write a `draft` of the clause still being spoken; if the final transcript is what that
// call saw, the draft runs without another brain call.
import type { Brain } from "./brain";

export type Command =
  | { op: "app"; name: string }
  | { op: "url"; url: string; browser?: string }
  | { op: "task"; goal: string; app?: string; inputs?: { text: string; field?: string; submit?: boolean }[] }
  | { op: "keys"; keys: string }
  | { op: "say"; text: string }
  | { op: "ask"; question: string }
  | { op: "stop" };

export function systemPrompt(apps: string[], browsers: string[]): string {
  return `You are the hands of a voice assistant on the user's Mac. The user talks; you turn their words into computer commands, which run immediately, while they keep talking.

Write one JSON object per line and nothing else (no prose, no code fences). Commands:
{"op":"app","name":"<app>"}  open or switch to an app. Use the exact name from the app list.
{"op":"url","url":"https://..."}  open a website in a new tab of the current browser. Add "browser":"<app>" when the user names a browser. Use the site's real address (youtube -> https://www.youtube.com).
{"op":"task","goal":"<the end state>","inputs":[{"text":"<exact text to type>","submit":true}]}  clicks and typing inside the current app or tab, done by a fast UI agent that sees the window and stops as soon as the goal is reached. Write the goal as the end state the user asked for, no further: "search results for funny cat videos are showing", "the first video in the results is playing", "Bluetooth is turned on". Add "inputs" only when text has to be typed: the text is the user's own words (or text you write for them, like an email body); "submit": true presses Enter after it. Add "app" to work in a different app than the current one.
{"op":"keys","keys":"cmd+t"}  press a key or shortcut in the current app ("escape", "cmd+w", "space").
{"op":"ask","question":"<the user's question>"}  a question about what is on screen ("what does this page say", "what's the top story", "how much is it"): after the commands before it finish, the current window is read and the answer is spoken.
{"op":"say","text":"<one short sentence>"}  answer a question that doesn't need the screen, or tell the user something they need to know. Not for acknowledging commands.
{"op":"stop"}  stop the running and pending work (the user says stop, cancel, or corrects themselves: "no, in Brave"). Then write the corrected commands.
{"op":"draft","cmd":{...}}  the command the user is still in the middle of saying (see rules).

Rules:
- The transcript is live speech recognition: it grows, and its last words can still change. A command is finished when the user has moved on to the next instruction (said "and", "then", or started a new one) or the transcript is marked finished. Write finished commands only.
- While the user is still talking, end with at most one draft line for the instruction they are in the middle of, if you can already tell what it will be. Never act on a guess: drafts are not run.
- Never repeat a command listed under "Already issued"; continue after them. If they already cover everything, write nothing (or only a draft).
- Split the speech into the fewest commands that do it: "open chrome and go to youtube and search for cats" = app, url, task. Opening a site is a url command, not a task. One task can cover several clicks on the same screen.
- Questions about the screen are "ask"; other questions are "say", in one sentence. Do not narrate what you are doing.
- Only do what the user asked. Nothing that sends, posts, buys, deletes or pays unless they clearly said so.
- Speech recognition mishears names: map them to the closest app in the list ("google crow" -> Google Chrome).

Apps on this Mac: ${apps.join(", ")}
Browsers the UI agent can work inside: ${browsers.join(", ") || "(none running yet)"}`;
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
  if (!c || typeof c !== "object" || !OPS.has(c.op)) return undefined;
  if (c.op === "app" && typeof c.name !== "string") return undefined;
  if (c.op === "url" && (typeof c.url !== "string" || !/^https?:\/\//.test(c.url))) return undefined;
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
  /** What the brain is told besides the transcript (screen, earlier work), fresh for each call. */
  context: () => Promise<string>;
  issue: (cmd: Command) => void;
  log?: (event: Record<string, unknown>) => void;
}

/** Brain calls on a growing transcript may overlap (each takes ~1.3 s; a clause the user just finished
 * waits for the next call to start, so overlapping cuts that wait). */
const MAX_IN_FLIGHT = Number(process.env.JEVDRIVE_VOICE_IN_FLIGHT ?? 2);
const MIN_GAP_MS = Number(process.env.JEVDRIVE_VOICE_GAP_MS ?? 500);
/** The user just started a new instruction ("... and then"): the one before it is finished. Plan at once,
 * past the gap and the cap: this is the moment a command becomes ready. Other moments still get calls. */
const BOUNDARY = /(?:^|\s)(?:and|then|also|after that|next|phir|fir|aur|uske baad)$/i;

interface Call {
  seq: number;
  text: string;
  finished: boolean;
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
  /** The newest call that has ended. */
  private latest?: Call;
  /** After the final transcript: the running call on the same words whose end decides. */
  private awaiting?: Call;
  readonly issued: Command[] = [];
  private closed = false;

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
    this.schedule();
  }

  final(text?: string): void {
    if (this.finished || this.closed) return;
    if (text !== undefined) this.text = text;
    this.finished = true;
    clearTimeout(this.timer);
    if (!norm(this.text)) return this.finish();
    const same = (c?: Call) => !!c && norm(c.text) === norm(this.text);
    const newest = [...this.calls].sort((a, b) => b.seq - a.seq)[0];
    // The newest finished call saw exactly these words and drafted the last clause: run it now.
    if (same(this.latest) && this.latest!.draft && (!newest || newest.seq < this.latest!.seq)) {
      this.io.log?.({ type: "plan", utterance: this.id, note: "final = last partial; ran its draft" });
      this.place(this.latest!, this.latest!.draft!);
      return this.finish();
    }
    // A call on these words is running: its end decides (its draft, or one more call).
    if (same(newest)) { this.awaiting = newest; return; }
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
    this.resolveDone();
  }

  /** A call's next command goes in its slot; a slot another call already filled is skipped. */
  private place(call: Call, cmd: Command): void {
    const slot = call.base + call.added++;
    if (slot < this.issued.length || this.closed) return;
    this.issued.push(cmd);
    this.io.issue(cmd);
  }

  private schedule(): void {
    if (this.closed || this.finished || norm(this.text) === norm(this.lastStartedText)) return;
    if (BOUNDARY.test(norm(this.text)) && this.calls.size <= MAX_IN_FLIGHT) { clearTimeout(this.timer); this.start(); return; }
    if (this.calls.size >= MAX_IN_FLIGHT) return; // the next call to end starts one
    const wait = this.lastStart + MIN_GAP_MS - performance.now();
    clearTimeout(this.timer);
    if (wait > 0) this.timer = setTimeout(() => this.schedule(), wait);
    else this.start();
  }

  private start(): void {
    if (this.closed) return;
    const call: Call = { seq: ++this.seq, text: this.text, finished: this.finished, base: this.issued.length, added: 0, controller: new AbortController() };
    this.calls.add(call);
    this.lastStart = performance.now();
    this.lastStartedText = call.text;
    void this.run(call);
  }

  private async run(call: Call): Promise<void> {
    const started = performance.now();
    let buf = "";
    let lines = 0;
    const onLine = (line: string) => {
      const p = parseLine(line);
      if (!p || call.controller.signal.aborted) return;
      lines++;
      if (p.draft) { call.draft = p.cmd; return; }
      this.io.log?.({ type: "plan", utterance: this.id, call: call.seq, ms: Math.round(performance.now() - started), cmd: p.cmd });
      this.place(call, p.cmd);
    };
    try {
      const user = await this.userPrompt(call);
      await this.io.brain.stream(this.io.system(), user, (delta) => {
        buf += delta;
        let i;
        while ((i = buf.indexOf("\n")) >= 0) { onLine(buf.slice(0, i)); buf = buf.slice(i + 1); }
      }, call.controller.signal);
      if (buf.trim()) onLine(buf);
    } catch (e) {
      if (!call.controller.signal.aborted) this.io.log?.({ type: "error", where: "brain", message: e instanceof Error ? e.message : String(e) });
    }
    this.calls.delete(call);
    if (call.controller.signal.aborted || this.closed) return;
    this.io.log?.({ type: "plan_call", utterance: this.id, call: call.seq, finished: call.finished, ms: Math.round(performance.now() - started), lines, chars: call.text.length });
    if (!this.latest || call.seq > this.latest.seq) this.latest = call;
    if (call.finished) return this.finish();
    if (this.finished) {
      if (this.awaiting !== call) return;
      // The final transcript arrived during this call, with the same words: its draft is the last command.
      if (call.draft) { this.place(call, call.draft); return this.finish(); }
      this.start();
      return;
    }
    this.schedule();
  }

  private async userPrompt(call: Call): Promise<string> {
    const issued = this.issued.slice(0, call.base);
    const list = issued.length
      ? `Already issued for this request (do not repeat):\n${issued.map((c) => JSON.stringify(c)).join("\n")}`
      : "Already issued for this request: nothing yet.";
    return `${await this.io.context()}\n\n${list}\n\nTranscript (${call.finished ? "finished: the user stopped talking" : "the user is still talking"}): ${JSON.stringify(call.text)}`;
  }
}
