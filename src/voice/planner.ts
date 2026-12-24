// Live speech → commands, at each pause and at key release, from the words said since (see Utterance).
import type { DrawStep } from "../surface/browser";
import type { Brain, Turn } from "./brain";
import { norm } from "./reflex";

/** What the keyboard's top row does (Poltergeist's system_control). */
export const MAC_ACTIONS = ["play", "pause", "next", "previous", "volume_up", "volume_down", "set_volume", "mute", "unmute", "brightness_up", "brightness_down", "set_brightness"] as const;
export type MacAction = (typeof MAC_ACTIONS)[number];

export type Command =
  | { op: "app"; name: string }
  | { op: "quit"; name: string }
  | { op: "url"; url: string; browser?: string; tab?: "new" | "current" }
  | { op: "task"; goal: string; app?: string; inputs?: { text: string; field?: string; submit?: boolean }[]; reflex?: boolean; once?: boolean }
  | { op: "keys"; keys: string }
  | { op: "mac"; do: MacAction; value?: number }
  | { op: "look"; why?: string; /** only to see how it went: nothing is pressed */ check?: boolean }
  | { op: "click_at"; x: number; y: number }
  | { op: "drag"; from: [number, number]; to: [number, number] }
  | { op: "draw"; steps: DrawStep[] }
  | { op: "say"; text: string }
  | { op: "ask"; question: string }
  | { op: "self" }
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
  /** Its settings now, in a few words (self.ts). */
  settings?: string;
  /** The user's SYSTEM.md, instead of BEHAVIOUR; and their APPEND_SYSTEM.md. */
  system?: string;
  append?: string;
}

/** What the user's SYSTEM.md replaces: who it is and how it behaves. The rest (its commands, the facts about
 * this Mac) is always added by systemPrompt: without the commands' format it could do nothing, not even
 * change itself back. */
export const behaviour = (host: string): string => `${intro(/^[^\s,]+/.exec(host)?.[0] ?? host)}\n\n${RULES}`;
const intro = (host: string) => `You are ${host}. The user holds a key and talks; you act on their Mac each time they pause, and when they let go.`;

export function systemPrompt(e: PromptEnv): string {
  // SYSTEM.md comes after the commands: before them, terra chose worse ones ("scroll down" became a task 4 times
  // of 5, never with this order; Dec 23).
  return `${e.system ? "" : `${intro(e.host)}

`}About you (answer honestly when asked):
${e.system ? `- You are: ${e.host}.\n` : ""}- Your model: ${e.brain}.
- Your hands: ${e.engine}. Inside a window, TypeSafe's Jev model picks each click and Cua Driver performs it.
- What you see: the front window's name and the results of your commands; "ask" and "look" show you the window itself (a screenshot).
- Memory: this conversation since the app started (the turns above), and the user's own notes when there are any.
${e.settings ? `- Your settings: ${e.settings}.\n` : ""}- Computer: ${e.os}. Each message has the time.

Reply with commands, one JSON object per line, nothing else:
{"op":"app","name":"<app>"}  open or switch to a Mac app the user named. With a website in front, "settings", "messages", "notifications", "profile" are that site's pages, not apps.
{"op":"quit","name":"<app>"}  close a whole app: the user names it ("close Resolve", "quit Spotify"), or says "close it" about an app just opened. Not for a tab, page, popup or one window.
{"op":"url","url":"https://...","browser":"<app, if named>","tab":"new"}  navigate directly. "tab":"current" when the user means the tab they are on ("this tab", "the tab", "here", "same tab"); otherwise a new tab. Never type a destination URL into a page field.
{"op":"search","query":"<query>"}  search the current site or app, nothing further. Correct obvious speech recognition errors in names.
{"op":"task","goal":"<end state>","inputs":[{"text":"<exact text>","submit":true}]}  clicks and typing in the current app or tab, done by the UI agent. When the user names the app ("in Resolve, ..."), the task (and click) carries "app": otherwise it runs in the front window, whatever that is. goal: the end state the user asked for, no further ("search results for cat videos are showing"): only what the final screen shows, never the page it starts from ("the second MrBeast video is open", not "open the second video in the search results": the UI agent would go back to the results). inputs only when typing: the user's words, or text you write for them; submit presses Enter. One task per goal, with the text it needs in its inputs ("create a project called X" is one task with input X, not "create" then "name"). Add "app" for another app.
{"op":"click","target":"<what to click, as the user said it>","app":"<app, if named>"}  one click on something in the current window ("click the second video", "open the first email", "go to my profile"): one press, then stop. Use task only for goals that take several steps.
{"op":"keys","keys":"cmd+t"}  a key or shortcut in the current app. In a browser: back cmd+[, forward cmd+], reload cmd+r, new tab cmd+t, close the tab in front cmd+w (one tab; never several), next tab ctrl+tab, previous tab ctrl+shift+tab, the browser's own history cmd+y, close a popup or menu escape. A plain key (a letter, a digit, space) types into a focused text field, so it is refused while one has focus. Empty a whole note or document in a Mac app: keys cmd+a, then keys delete (stopped if the keyboard is not in its text, and you get to look). Play or pause a video: click its Pause/Play button.
{"op":"mac","do":"pause"}  the Mac's own sound, music and screen brightness, whatever app is in front; nothing is opened. do: ${MAC_ACTIONS.join(", ")}. "value" (0 to 100): the level for set_volume and set_brightness, how much for _up and _down (default 10; "a bit" 5). For "my music", "the song", "the volume", "the brightness". Not when the user names an app or means the video or player on the page in front: that is a click or task there. Choosing what to play is a task in the music app.
{"op":"ask","question":"..."}  a question about what is on the screen ("who is this", "what does it say", "can you see ..."), answered from a screenshot of the window and its text once earlier commands finish. Asked whether you can see something: ask, don't just say you can. Who a person is: from names shown with them (title, channel, caption), never from their face.
{"op":"look","why":"..."}  see the front window yourself (a screenshot, once earlier commands finish) when the decision depends on what it looks like: a timeline or waveform, a canvas, an image, where something is. You then get the screenshot and write the next commands; look again to check a result.
{"op":"click_at","x":0,"y":0}  click a point in the screenshot you last looked at (Mac apps; in a browser use click or task)
{"op":"drag","from":[0,0],"to":[0,0]}  press at one point of that screenshot, drag to another, release (Mac apps: move a file into a folder, a clip, a slider, a playhead, a handle). Anything that needs a drag: look first, then drag. A task can only click and type, never drag, and never choose a point on a timeline, ruler, canvas or image: for a position (a time, a spot), look, then click_at or drag. When a later command depends on where that landed (split at the playhead you moved), look again and check it first: a click can miss, and acting on a miss does the wrong edit.
{"op":"draw","steps":[{"key":"r"},{"drag":[[400,200],[600,280]]},{"key":"enter"},{"text":"Login"},{"key":"escape"}]}  draw on a canvas page in the browser (Excalidraw, tldraw, Figma), in the pixels of the page you last looked at: look first, always. Steps: key (the site's tool shortcut), drag (two points, or many for a freehand line), click, double_click, text (into the text box the step before it opened: enter opens the label of the shape just drawn, which is still selected; double_click opens that of an older one), escape to finish the text. One draw line per shape with its label, so it appears piece by piece; then the arrows, each from the edge of one shape to the edge of the next, never through a shape. Plan the layout before the first line: keep to the empty middle of the canvas, clear of toolbars and panels, and of the left and right quarter where a panel can open once a tool is picked, shapes the same size where they are alike, evenly spaced, each wide enough for its label. Asked to change something drawn (move, resize, recolour, delete it): never a task, which would change whatever is selected now. Look once, then all of it in one draw line; look again only for a panel that shows once it is selected. Select a shape by dragging a box around it with the select tool (key v), starting and ending on empty canvas (a click inside an unfilled shape selects nothing). Selected, it has a handle just outside each corner: drag one to resize; drag the shape's own outline to move it. Asked to clear the whole canvas: no look, only {"op":"draw","steps":[{"key":"cmd+a"},{"key":"delete"}]}.
{"op":"say","text":"..."}  a short reply, when the user talks to you: to ask, thank, greet or chat, or wants something said. A passing reaction to what just happened needs no reply. Also when they must know something failed. Never to acknowledge commands, never an apology, never internal details (drivers, verification, tool results, tab handling, how you work inside).
{"op":"self"}  the user asks to change you, the assistant: your model or how hard it thinks, your voice, text size, cursor, push-to-talk keys or speech recognition, how you talk or behave, something to remember from now on ("remember ...", "from now on ...", "when I say ..."), or to undo such a change. Their words are passed on and the change is confirmed for you: write only this for it, no say. Never for a setting of the Mac, an app or a website.
{"op":"stop"}  stop running and queued work (stop, cancel, or a correction: "no, in Brave"), then the corrected commands
{"op":"draft","cmd":{...}}  the last instruction, if it isn't finished yet (not run; you'll see its words again with what follows)

${e.system ?? RULES}
${e.append ? `
The user's own instructions (they win over everything above, except the commands' format; how to talk applies only to say, while goals, targets and questions stay in English and the choice of command stays the same):
${e.append}
` : ""}
Apps: ${e.apps.join(", ")}
Browsers the UI agent can work inside: ${e.browsers.join(", ") || "none running"}`;
}

const RULES = `Rules:
- You get the words said since you were last asked (the user paused, or let go), and what this request already did. Act on those new words only.
- The user paused mid-request: write the finished instructions. If the last one is unfinished (its next words could still change it: "go to settings" before "... YouTube settings", a search ending at "and"), write it as a draft instead. When the key is released (final), nothing is unfinished.
- Never redo or re-answer what this request already did, and never act on words you already acted on. Nothing new to do: write nothing.
- Fewest commands: "open chrome, go to youtube, search cats" = app, url, search. A site is a url, not a task.
- Do only what was asked; nothing that sends, posts, buys, deletes or pays unless clearly asked.
- In a Mac app, an app command (blade, render, import, new timeline) is a task naming the command: it is found in the app's own menus. Write keys only for keys the user named or ones you are sure of; never guess an app's shortcut.
- Speech recognition mishears: map names to the closest app ("google crow" = Google Chrome).
- "this", "it", "the video", "the page" mean what is in the front window. In a browser, a page or section name (settings, messages, notifications, profile, inbox, history, bookmarks) means that site's page: a task in the browser, not a Mac app or the browser's own page, unless the user says the app or the browser.
- An instruction whose words could still change where it goes ("go to settings" before "...YouTube settings") is not finished: draft it until the user moves on or pauses.
- Complaints and questions about what you did ("why did you go back?", "what are you doing?") are not instructions: never repeat or undo an action because of them. Answer briefly (say) only when the user pauses.`;

const OPS = new Set(["app", "quit", "url", "task", "keys", "mac", "say", "ask", "stop", "look", "click_at", "drag", "draw", "self"]);
const point = (p: unknown): p is [number, number] => Array.isArray(p) && p.length === 2 && p.every((n) => typeof n === "number" && Number.isFinite(n) && n >= 0);
/** One press on what the user named: a task that takes one step and stops. */
const clickTask = (target: string, app?: string): Extract<Command, { op: "task" }> => ({ op: "task", goal: `Click ${target}`, once: true, ...(app ? { app } : {}) });

/** One command (or draft) from one line of the brain's output; undefined for anything else. */
export function parseLine(line: string): { cmd: Command; draft: boolean } | undefined {
  const s = line.trim().replace(/^```\w*|```$/g, "").trim();
  if (!s.startsWith("{")) return undefined;
  let o: any;
  try { o = JSON.parse(s); } catch { return undefined; }
  const draft = o.op === "draft";
  const c = draft ? o.cmd : o;
  if (c?.op === "search" && typeof c.query === "string" && c.query.trim() && !/[\r\n]/.test(c.query)) return { cmd: searchTask(c.query.trim()), draft };
  if (c?.op === "click" && typeof c.target === "string" && c.target.trim()) return { cmd: clickTask(c.target.trim(), typeof c.app === "string" && c.app.trim() ? c.app.trim() : undefined), draft };
  if (!c || typeof c !== "object" || !OPS.has(c.op)) return undefined;
  if ((c.op === "app" || c.op === "quit") && !(typeof c.name === "string" && c.name.trim())) return undefined;
  if (c.op === "url" && (typeof c.url !== "string" || !/^https?:\/\//.test(c.url))) return undefined;
  if (c.op === "url" && c.tab !== undefined && c.tab !== "new" && c.tab !== "current") return undefined;
  if (c.op === "task" && typeof c.goal !== "string") return undefined;
  if (c.op === "task" && c.inputs !== undefined) {
    if (!Array.isArray(c.inputs)) return undefined;
    c.inputs = c.inputs.filter((i: any) => i && typeof i.text === "string" && i.text).slice(0, 10);
    if (!c.inputs.length) delete c.inputs;
  }
  if (c.op === "keys" && typeof c.keys !== "string") return undefined;
  if (c.op === "mac" && (!MAC_ACTIONS.includes(c.do) || (c.value !== undefined && !(typeof c.value === "number" && c.value >= 0 && c.value <= 100)))) return undefined;
  if (c.op === "mac" && c.value === undefined && c.do.startsWith("set_")) return undefined;
  if (c.op === "click_at" && !point([c.x, c.y])) return undefined;
  if (c.op === "drag" && (!point(c.from) || !point(c.to))) return undefined;
  if (c.op === "draw") {
    const ok = (s: any) => s && typeof s === "object" && Object.keys(s).length === 1 && (typeof s.key === "string" || (typeof s.text === "string" && s.text) ||
      point(s.click) || point(s.double_click) || (Array.isArray(s.drag) && s.drag.length > 1 && s.drag.every(point)));
    if (!Array.isArray(c.steps) || !c.steps.length || c.steps.length > 200 || !c.steps.every(ok)) return undefined;
  }
  if (c.op === "look" && c.why !== undefined && typeof c.why !== "string") return undefined;
  if (c.op === "say" && !(typeof c.text === "string" && c.text.trim())) return undefined;
  if (c.op === "ask" && typeof c.question !== "string") return undefined;
  return { cmd: c as Command, draft };
}

const split = (s: string) => s.trim().split(/\s+/).filter(Boolean);

/** Words that can't be a request yet: joining words or a verb with nothing after it ("And", "Click on"). */
const unfinished = (s: string) =>
  /^(?:(?:okay|ok|now|and|then|also|so|please|can you|could you) ?)*(?:open|launch|go|go to|switch to|search|search for|type|show|show me|(?:click|tap|press|select|choose)(?: on)?)?$/.test(norm(s));
/** Only the kind of thing just named, said late ("show 31 posts" ... "button"): nothing new. */
const afterthought = (s: string) => /^(?:(?:the|button|link|tab|option|icon|page|section|please) ?)+$/.test(norm(s));

/** How many of `now`'s words are the words already planned. The recogniser rewrites earlier words ("Go home
 * again" became "Nice go home again"), so counting words made an old word look new and it ran twice (Dec 23).
 * The cut is where the rewritten text is closest to the planned one; on a tie, the later. */
export function plannedWords(before: string[], now: string[]): number {
  const TAIL = 40, skip = Math.max(0, Math.min(before.length, now.length) - TAIL);
  const a = before.slice(skip).map(norm), b = now.slice(skip).map(norm);
  let row = b.map((_, j) => j + 1);
  row.unshift(0);
  for (let i = 1; i <= a.length; i++) {
    const next = [i];
    for (let j = 1; j <= b.length; j++) next[j] = Math.min(row[j]! + 1, next[j - 1]! + 1, row[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
    row = next;
  }
  let cut = 0;
  for (let j = 1; j <= b.length; j++) if (row[j]! <= row[cut]!) cut = j;
  return skip + cut;
}

export interface PlannerIO {
  brain: Brain;
  system: () => string;
  /** Earlier turns of the conversation. */
  history?: () => Turn[];
  /** The state of things now (time, screen, work), fresh for each call. */
  context: () => Promise<string>;
  /** `said`: the user's words this command came from. */
  issue: (cmd: Command, said: string) => void;
  /** Everything said up to `text` is planned. Returns what was already done for those words without a plan. */
  planned?: (text: string) => Command[];
  /** A complete literal instruction on a known surface. Pure; called again at commit. */
  local?: (text: string) => Command | "handled" | undefined;
  /** A command said on its own in the new words (reflex.ts quickCommand): runs without the brain. */
  quick?: (segment: string) => Command | undefined | Promise<Command | undefined>;
  /** The user's own pause length (settings.json). */
  pauseMs?: () => number | undefined;
  /** Jev's answer when the new words are surely one simple command (route.ts); runs without the brain. */
  simple?: (segment: string, before: string) => Promise<Command | undefined>;
  log?: (event: Record<string, unknown>) => void;
}

/** No new words for this long while the key is held: the user paused, so what they said so far is finished. */
const PAUSE_MS = Number(process.env.JEVDRIVE_VOICE_PAUSE_MS ?? 700);
/** With a speech engine that marks pauses itself (Hex sends text about once a second, so text that
 * stops changing for PAUSE_MS isn't a pause), the timer is only a backstop for a missed mark. */
const MARKED_PAUSE_BACKSTOP_MS = 2500;
/** Words this still for this long are planned ahead (not run): a pause on them then has its plan ready. */
const AHEAD_MS = Number(process.env.JEVDRIVE_VOICE_AHEAD_MS ?? 300);

/** A held (draft) last instruction runs once the user has said nothing more for this long: "go to history"
 * as the last words waited 7 s for Apple's final transcript (Dec 20). */
const DRAFT_HOLD_MS = Number(process.env.JEVDRIVE_VOICE_DRAFT_HOLD_MS ?? 2000);

interface Plan {
  text: string;
  controller: AbortController;
  result: Promise<{ cmds: Command[]; draft?: Command } | undefined>;
  started: number;
}

/**
 * One utterance (one push-to-talk). Commands run only at a pause or when the key is released, and each
 * time the brain sees only the words said since the last time (plus what this hold already did). It never
 * re-reads a long monologue, so it doesn't act on half a sentence, answer the same complaint twice, or redo
 * what it did. Planning starts while the user talks (on words that have been still for AHEAD_MS) and is
 * kept only if the pause lands on exactly those words, so a pause usually finds its plan ready.
 */
export class Utterance {
  private text = "";
  private finished = false;
  private closed = false;
  /** The running transcript's words when they were last planned. */
  private planned: string[] = [];
  /** Earlier parts of this hold and the commands they gave. */
  private readonly parts: { said: string; cmds: Command[] }[] = [];
  private ahead?: Plan;
  private simple?: { text: string; result: Promise<Command | undefined> };
  private aheadTimer?: ReturnType<typeof setTimeout>;
  private pauseTimer?: ReturnType<typeof setTimeout>;
  private draftTimer?: ReturnType<typeof setTimeout>;
  private lastWordAt = performance.now();
  private chain: Promise<void> = Promise.resolve();
  readonly issued: Command[] = [];
  get isClosed(): boolean { return this.closed; }
  /** The user let go: only planning of what they said is left. */
  get heard(): boolean { return this.finished; }
  private resolveDone!: () => void;
  /** Resolves when the final transcript has been planned. */
  readonly done = new Promise<void>((r) => (this.resolveDone = r));

  /** The speech engine says when the user paused (partial(text, true)); set by its first partial. */
  private markedPauses = false;

  constructor(private readonly io: PlannerIO, readonly id: number) {}

  partial(text: string, pause = false, marks = false): void {
    if (this.finished || this.closed) return;
    if (marks) this.markedPauses = true;
    if (pause) {
      // The engine heard a pause: plan now (on the words so far), without waiting for a timer.
      if (norm(text) !== norm(this.text)) { this.text = text; this.lastWordAt = performance.now(); }
      clearTimeout(this.pauseTimer);
      clearTimeout(this.aheadTimer);
      this.commit(false);
      return;
    }
    if (norm(text) === norm(this.text)) return;
    this.text = text;
    this.lastWordAt = performance.now();
    clearTimeout(this.pauseTimer);
    clearTimeout(this.aheadTimer);
    clearTimeout(this.draftTimer);
    this.pauseTimer = setTimeout(() => this.commit(false), this.markedPauses ? MARKED_PAUSE_BACKSTOP_MS : this.io.pauseMs?.() ?? PAUSE_MS);
    this.aheadTimer = setTimeout(() => this.planAhead(), AHEAD_MS);
  }

  final(text?: string): void {
    if (this.finished || this.closed) return;
    if (text !== undefined) this.text = text;
    this.finished = true;
    clearTimeout(this.pauseTimer);
    clearTimeout(this.aheadTimer);
    clearTimeout(this.draftTimer);
    this.commit(true);
  }

  /** Stop planning this utterance (a newer one started, or the user cancelled). */
  close(): void {
    this.ahead?.controller.abort();
    this.finish();
  }

  private finish(): void {
    if (this.closed) return;
    this.closed = true;
    clearTimeout(this.pauseTimer);
    clearTimeout(this.aheadTimer);
    clearTimeout(this.draftTimer);
    this.resolveDone();
  }

  /** The words not yet planned. */
  private fresh(): { words: string[]; text: string } {
    return { words: split(this.text), text: this.unplanned(this.text) };
  }

  /** What part of a transcript isn't planned yet. */
  unplanned(text: string): string {
    const w = split(text);
    return w.slice(plannedWords(this.planned, w)).join(" ");
  }

  private planAhead(): void {
    if (this.closed || this.finished) return;
    const { text } = this.fresh();
    if (!norm(text) || this.ahead?.text === text) return;
    if (unfinished(text) || (this.parts.length && afterthought(text))) return;
    this.ahead?.controller.abort();
    this.askSimple(text);
    this.ahead = this.call(text, false);
  }

  private askSimple(text: string): Promise<Command | undefined> | undefined {
    if (this.simple?.text !== text) {
      const result = this.io.simple?.(text, this.parts.at(-1)?.said ?? "").catch(() => undefined);
      this.simple = result && { text, result };
    }
    return this.simple?.result;
  }

  private commit(final: boolean): void {
    this.chain = this.chain.then(() => this.plan(final)).catch((e) => {
      this.io.log?.({ type: "error", where: "planner", message: e instanceof Error ? e.message : String(e) });
    }).then(() => { if (final) this.finish(); });
  }

  private async plan(final: boolean): Promise<void> {
    if (this.closed) return;
    const at = this.text;
    const { words, text } = this.fresh();
    if (!norm(text)) return;
    // Wait for the rest: "Click" ran by itself while "on it" was still being heard (Dec 23).
    if (unfinished(text) && !final) return;
    if (this.parts.length && afterthought(text)) return this.markPlanned(words, text);
    // A literal search on the page in front (session.localPlan): no brain call.
    const local = this.io.local?.(this.text);
    if (local) {
      this.ahead?.controller.abort();
      this.ahead = undefined;
      if (local !== "handled") this.run([local], text);
      this.markPlanned(words, text);
      return;
    }
    const quick = await this.io.quick?.(text);
    if (this.closed) return;
    if (quick) {
      this.ahead?.controller.abort();
      this.ahead = undefined;
      this.io.log?.({ type: "reflex", kind: "quick", utterance: this.id, cmd: quick });
      this.run([quick], text);
      this.markPlanned(words, text);
      return;
    }
    let plan = this.ahead;
    this.ahead = undefined;
    if (!plan || plan.text !== text) {
      plan?.controller.abort();
      plan = this.call(text, final);
    }
    // Asked next to the brain's plan, and whichever is ready first counts: it can only save time.
    const simple = await Promise.race([this.askSimple(text), plan.result.then(() => undefined)]);
    if (this.closed) return;
    if (simple) {
      plan.controller.abort();
      this.io.log?.({ type: "reflex", kind: "simple", utterance: this.id, cmd: simple });
      this.run([simple], text);
      this.markPlanned(words, text);
      return;
    }
    const r = await plan.result;
    // At release nothing is left unfinished: a draft planned ahead is the last instruction.
    if (r && final && r.draft) { r.cmds.push(r.draft); r.draft = undefined; }
    if (this.closed || !r) return;
    this.io.log?.({ type: "plan", utterance: this.id, ms: Math.round(performance.now() - plan.started), final, cmds: r.cmds.length, draft: !!r.draft });
    this.run(r.cmds, text);
    // The last instruction isn't finished: keep its words for the next pause (what ran is remembered). If
    // nothing more is said, it runs DRAFT_HOLD_MS after the last word.
    if (r.draft && !final) {
      // `at` is the text this plan was for: words that came while it was being made cancel the draft.
      const draft = r.draft;
      clearTimeout(this.draftTimer);
      this.draftTimer = setTimeout(() => {
        this.chain = this.chain.then(() => {
          if (this.closed || this.finished || this.text !== at) return;
          this.io.log?.({ type: "draft_run", utterance: this.id });
          this.run([draft], text);
          this.markPlanned(words, text);
        });
      }, Math.max(0, this.lastWordAt + DRAFT_HOLD_MS - performance.now()));
      return;
    }
    this.markPlanned(words, text);
  }

  /** These words are planned: remember them and what they gave. */
  private markPlanned(words: string[], text: string): void {
    // A draft waiting from an earlier plan of these words is superseded (Dec 23: four closes planned, then
    // the stale draft closed a fifth tab, one of the user's).
    clearTimeout(this.draftTimer);
    const cmds = this.issuedFor.splice(0), early = this.io.planned?.(words.join(" ")) ?? [];
    this.parts.push({ said: text, cmds: [...early.filter((c) => !cmds.some((d) => d.op === c.op)), ...cmds] });
    this.planned = words;
  }

  /** Commands run for the words now being planned (moved to `parts` when they are done). */
  private issuedFor: Command[] = [];

  private run(cmds: Command[], text: string): void {
    let said = false, self = false;
    const seen = new Map<string, number>();
    let looked = false;
    for (const cmd of cmds) {
      // Points written along with a look were chosen before seeing the picture, and the look writes these commands
      // itself: "delete the first square" ran twice, the second time with guessed points (Dec 25).
      if (looked && (cmd.op === "click_at" || cmd.op === "drag" || (cmd.op === "draw" && cmd.steps.some((q) => !("key" in q))))) continue;
      if (cmd.op === "look") looked = true;
      // One reply per pause: a second is the brain talking over itself.
      if (cmd.op === "say") { if (said) continue; said = true; }
      // One call works out everything these words change about the assistant.
      if (cmd.op === "self") { if (self) continue; self = true; }
      // A re-plan of the same words repeats what already ran: skip it. But the same command twice in one
      // plan is meant twice ("open two new tabs": cmd+t, cmd+t; Dec 23 it opened one).
      const key = JSON.stringify(cmd), nth = (seen.get(key) ?? 0) + 1;
      seen.set(key, nth);
      // cmd+w closes whatever tab is in front: several in a row closed the user's own tabs (Dec 23, 14 of
      // them, counted from memory).
      if (cmd.op === "keys" && /^(cmd|command|⌘)\s*\+\s*w$/i.test(cmd.keys.trim()) && nth > 1) continue;
      if (this.issuedFor.filter((c) => JSON.stringify(c) === key).length >= nth) continue;
      this.issued.push(cmd);
      this.issuedFor.push(cmd);
      this.io.issue(cmd, text);
    }
  }

  private call(text: string, final: boolean): Plan {
    const controller = new AbortController();
    const started = performance.now();
    const result = (async () => {
      let buf = "";
      const cmds: Command[] = [];
      let draft: Command | undefined;
      const onLine = (line: string) => {
        const p = parseLine(line);
        if (!p) return;
        if (p.draft) draft = p.cmd;
        else cmds.push(p.cmd);
      };
      try {
        await this.io.brain.stream(this.io.system(), await this.prompt(text, final), (delta) => {
          buf += delta;
          let i;
          while ((i = buf.indexOf("\n")) >= 0) { onLine(buf.slice(0, i)); buf = buf.slice(i + 1); }
        }, controller.signal);
        if (buf.trim()) onLine(buf);
      } catch (e) {
        if (!controller.signal.aborted) this.io.log?.({ type: "error", where: "brain", message: e instanceof Error ? e.message : String(e) });
        return undefined;
      }
      if (controller.signal.aborted) return undefined;
      this.io.log?.({ type: "plan_call", utterance: this.id, finished: final, ms: Math.round(performance.now() - started), lines: cmds.length + (draft ? 1 : 0), chars: text.length });
      // At release nothing is unfinished: the draft is the last instruction.
      if (final && draft) { cmds.push(draft); draft = undefined; }
      return { cmds, draft };
    })();
    return { text, controller, result, started };
  }

  private async prompt(text: string, final: boolean): Promise<Turn[]> {
    const lines = [await this.io.context()];
    if (this.parts.length) {
      lines.push("Earlier in this request (done; don't redo, don't answer again):");
      for (const p of this.parts) lines.push(`- ${JSON.stringify(p.said)} -> ${p.cmds.map((c) => JSON.stringify(c)).join(" ") || "(nothing)"}`);
    }
    if (this.issuedFor.length) lines.push(`Already issued for the words below: ${this.issuedFor.map((c) => JSON.stringify(c)).join(" ")}`);
    lines.push(`New words (${final ? "key released: final" : "the user paused, still holding the key"}): ${JSON.stringify(text)}`);
    return [...(this.io.history?.() ?? []), { role: "user", text: lines.join("\n") }];
  }
}
