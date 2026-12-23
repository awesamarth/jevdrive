// Native window surface: Cua's accessibility tree, clicks by element token.
import * as cua from "../driver/cua";
import { sleep } from "../util/rt";
import { buildCandidates, plainTree, dropRows, editableFields, FIELD_ROLES, fieldName, unreadableLists, offscreenListRows, parseTree, scrollContainers, windowOnly, type Candidate, type Row } from "../candidates/tree";
import type { ActOutcome, Frame, Observation, Surface, SurfaceRef, VisionShot } from "./types";

/** How long a click whose effect is not visible yet is re-read for (Cua's own post-action wait). */
const SETTLE_MS = 300;
/** A window this much uncovered by any element offers "look at the window" (see uncovered()). */
const UNREAD_SHARE = 0.5;
/** How long a closed window's replacement may take to appear (a project opening after its dialog closes). */
const REPLACEMENT_WAIT_MS = 4000;

const unindexed = (text: string) => text.replace(/\[\d+\] /g, "");

/** The window's controls by role and label, enabled or not: a control turning on or off (Finder's Share
 * once nothing is selected) is not the window changing under a decision. */
const controlsOf = new Map<string, Map<string, number>>(); // by snapshot id (the run copies observations)

/** How a window's controls (role and label; not positions, other text or enabled state) moved since `seen`. */
/** `before`: the seen read's controls, taken once by the caller. Looking them up by snapshot id on every
 * comparison failed on fast windows: a 15 ms read every ~30 ms evicts the seen read from the 8-entry cache
 * within one Jev decision, every comparison then said "changed", and Resolve's Skip button was decided 18
 * times over 6 s before it was pressed (Dec 19). */
function compareControls(seen: Observation, now: Observation, before = controlsOf.get(seen.snapshotId)): "same" | "grew" | "changed" {
  if (now.title !== seen.title) return "changed";
  const after = controlsOf.get(now.snapshotId);
  if (!before || !after) return "changed";
  for (const [k, n] of before) if (after.get(k) !== n) return "changed";
  return after.size > before.size ? "grew" : "same";
}

/** Characters of tree text above which Jev gets the plain one: ~20k tokens, where a decision starts to take longer. */
const BIG_TREE = 30_000;

export class NativeSurface implements Surface {
  readonly kind = "native" as const;
  private last?: Observation;
  /** Text fields of the latest read: name as listed in `fields`, row index, current value. */
  private fieldRows: { name: string; index: number; value?: string }[] = [];
  /** A read started while Jev was deciding; the next action waits for it (its tokens replace the older ones). */
  private pendingRead?: Promise<unknown>;
  private rows: Row[] = [];
  /** On-screen frames of the latest read's rows, by row index. */
  private frames = new Map<number, Frame>();
  /** Where the rows of the latest read are on screen: changes when a list scrolls. */
  private where = "";
  /** The latest read's window text, without a listed menu. */
  private windowText = "";
  /** A menu Jev opened: its items are the options until one is chosen. (Listed, not left open on screen.) */
  private menu?: { title: string; items: string[] };
  /** Scroll options that moved nothing (that end reached), until another action changes the window. */
  private readonly stuck = new Set<string>();

  private constructor(
    private readonly app: string,
    private win: cua.WindowRef,
  ) {}

  static async open(app: string, windowTitle?: string, launch = true): Promise<NativeSurface> {
    const s = new NativeSurface(app, await cua.openApp(app, windowTitle, launch));
    await s.followWindow();
    // Start in the window the app has focused when that is another one on screen (a dialog left open, such as
    // Resolve's Project Manager): the main window behind it is not what the user faces, and its button for
    // that dialog is a toggle that closes it.
    if (!windowTitle) {
      s.toObs(await cua.observe(s.win));
      if (s.focusedWindow !== undefined && s.focusedWindow !== s.win.window_id) await s.followWindow(0, false, true);
    }
    return s;
  }

  /** Reattach to a persisted window, or reopen the app if that window is gone. */
  static async reopen(ref: Extract<SurfaceRef, { kind: "native" }>, windowTitle?: string, requireOriginal = false): Promise<NativeSurface> {
    const win: cua.WindowRef = { pid: ref.pid, window_id: ref.window_id, app_name: ref.app, title: ref.title };
    if (await cua.windowExists(win)) return new NativeSurface(ref.app, win);
    if (requireOriginal) throw new Error("the original window is gone; refusing to resume on a replacement");
    return NativeSurface.open(ref.app, windowTitle);
  }

  /**
   * Real keystrokes and clicks when the app is the one in front (voice: the user is watching it). Off for
   * agents: they work in the background and must never take over the user's pointer or keyboard.
   */
  foreground = false;

  get appName() {
    return this.win.app_name;
  }
  get pid() {
    return this.win.pid;
  }

  private toObs(state: cua.WindowState): Observation {
    let text = windowOnly(state.tree_markdown ?? "");
    this.win.title = String(state.window_title ?? this.win.title);
    this.focusedWindow = typeof (state as any).focused_window_id === "number" ? (state as any).focused_window_id : undefined;
    // Only what is on screen in a list: items scrolled out of view are in the tree but can't be acted on.
    const frames = new Map((state.elements ?? []).map((e) => [e.element_index, e.frame] as const));
    this.frames = new Map([...frames].filter((e): e is [number, Frame] => !!e[1]));
    const all = parseTree(text);
    this.winFrame = all[0]?.role === "AXWindow" ? this.frames.get(all[0].index) : undefined;
    const hidden = frames.size ? offscreenListRows(all, frames) : new Set<number>();
    if (hidden.size) text = dropRows(text, hidden);
    // Selection is not in the tree text: mark selected rows and items (a selected file is what Edit > Copy
    // or Move acts on; without the mark, selecting looked like nothing happened).
    const selected = new Set((state.elements ?? []).filter((e) => e.selected && /^AX(Row|Cell|Image)$/.test(e.role)).map((e) => e.element_index));
    if (selected.size) text = text.replace(/^(\s*- \[(\d+)\] [^\n]*)$/gm, (line, _l, n) => (selected.has(Number(n)) ? `${line} (selected)` : line));
    // Whether a switch is on isn't in the tree text either: with the queue open, "play X from the queue" pressed
    // Queue again and closed it, over and over (Spotify, Dec 24).
    const on = new Map((state.elements ?? []).filter((e) => e.role === "AXCheckBox" && (e.value === "1" || e.value === "0")).map((e) => [e.element_index, e.value === "1"] as const));
    if (on.size) text = text.replace(/^(\s*- \[(\d+)\] [^\n]*)$/gm, (line, _l, n) => (on.get(Number(n)) ? `${line} (on)` : line));
    this.where = all.map((r) => `${r.index}@${frames.get(r.index)?.y ?? ""}`).join("|");
    const rows = (this.rows = hidden.size ? parseTree(text) : all);
    this.fieldRows = rows.filter((r) => r.enabled && FIELD_ROLES.has(r.role))
      .map((r) => ({ name: fieldName(r), index: r.index, value: r.value }));
    const controls = new Map<string, number>();
    for (const c of buildCandidates(rows.map((r) => ({ ...r, enabled: true })))) controls.set(`${c.role}:${c.label}`, (controls.get(`${c.role}:${c.label}`) ?? 0) + 1);
    controlsOf.set(state.snapshot_id, controls);
    if (controlsOf.size > 8) controlsOf.delete(controlsOf.keys().next().value!);
    // Say so where the list is: an enabled Open button with an unreadable file list looked like the right
    // file was already selected, and Jev pressed it (imported the wrong video, Dec 19).
    for (const l of unreadableLists(rows, (i) => { const f = this.frames.get(i); return f ? { w: f.w, h: f.h } : undefined; })) {
      text = text.replace(new RegExp(`^(\\s*- \\[${l.index}\\] [^\\n]*)$`, "m"),
        `$1 (shows items on screen that are not in this text, nor which of them is selected: "look in the ${l.label}" shows them)`);
    }
    const unseen = this.uncovered(rows);
    if (unseen >= UNREAD_SHARE) {
      text += `\n\nAbout ${Math.round(unseen * 100)}% of this window shows things that are not in this text (clips, a timeline, a canvas, pictures or messages may be there). "look at the window" shows it.`;
    }
    const menu = this.menu;
    this.windowText = text;
    if (text.length > BIG_TREE) text = plainTree(text);
    return (this.last = {
      snapshotId: state.snapshot_id,
      text: menu ? `${text}\n\nThe "${menu.title}" menu is open. Its items:\n${menu.items.map((i) => `- ${JSON.stringify(i)}`).join("\n")}` : text,
      title: state.window_title ?? "",
      candidates: menu
        ? menu.items.map((item) => ({ id: `menu:${menu.title} > ${item}`, label: item, role: "menuitem", kind: "menu" as const, index: -1, path: [menu.title, item] }))
        : [...buildCandidates(rows).map((c) => (on.has(c.index)
          ? { ...c, description: `${c.description ?? JSON.stringify(c.label)}. It is ${on.get(c.index) ? "on (open or chosen) now: pressing it turns it off" : "off now: pressing it turns it on"}.` } : c)),
          ...this.scrollOptions(rows), ...this.lookOptions(rows, unseen >= UNREAD_SHARE)],
      fields: editableFields(rows),
    });
  }

  /** A list that shows items the tree doesn't have: pick one from a screenshot instead. */
  private lookOptions(rows: Row[], window: boolean): Candidate[] {
    const whole: Candidate[] = window ? [{
      id: "look@window", label: "look at the window", role: "look", kind: "look", index: -1,
      description: "Much of the window shows things that can't be read as text here. Choose this to see the window and " +
        "pick from a screenshot when what the goal needs is not among the other options.",
    }] : [];
    return [...whole, ...unreadableLists(rows, (i) => { const f = this.frames.get(i); return f ? { w: f.w, h: f.h } : undefined; }).map((l) => ({
      id: `look@${l.label}`, label: `look in the ${l.label}`, role: "look", kind: "look" as const, index: l.index,
      description: `The ${JSON.stringify(l.label)} shows items on screen that can't be read as text here (files, clips). ` +
        "Choose this to see it and pick from a screenshot when what the goal needs may be in it.",
    }))];
  }

  /**
   * The share of the window (below its title bar) that no element covers: content drawn without accessibility
   * (DaVinci Resolve's media pool, viewer and timeline: 96%; Finder 1%, System Settings 21%; Dec 19).
   */
  private uncovered(rows: Row[]): number {
    const win = rows[0]?.role === "AXWindow" ? this.frames.get(rows[0].index) : undefined;
    if (!win || win.w < 200 || win.h < 150) return 0;
    const SKIP = new Set(["AXWindow", "AXGroup", "AXSplitGroup", "AXLayoutArea", "AXUnknown", "AXMenuBar", "AXMenuBarItem", "AXMenu", "AXMenuItem"]);
    const boxes = rows.filter((r) => !SKIP.has(r.role)).map((r) => this.frames.get(r.index)).filter((f): f is Frame => !!f);
    const G = 20, top = 28;
    let open = 0;
    for (let i = 0; i < G; i++) for (let j = 0; j < G; j++) {
      const x = win.x + ((i + 0.5) * win.w) / G, y = win.y + top + ((j + 0.5) * (win.h - top)) / G;
      if (!boxes.some((f) => x >= f.x && x <= f.x + f.w && y >= f.y && y <= f.y + f.h)) open++;
    }
    return open / (G * G);
  }

  /** Scroll each list of the window (Cua lists only the items on screen, plus a few). */
  private scrollOptions(rows: Row[]): Candidate[] {
    const lists = scrollContainers(rows);
    return lists.flatMap((l) => (["down", "up"] as const).flatMap((dir) => {
      const where = lists.length > 1 ? ` the list ${JSON.stringify(l.label)}` : "";
      const id = `scroll_${dir}${lists.length > 1 ? `@${l.label}` : ""}`;
      if (this.stuck.has(id)) return [];
      return [{
        id, label: `scroll${where} ${dir}`, role: "scroll", kind: dir === "down" ? "scroll_down" as const : "scroll_up" as const, index: l.index,
        description: `Scroll${where || " the list"} ${dir} to show more of its items` +
          (dir === "down" ? (l.last ? `, after ${JSON.stringify(l.last)} (the last one listed now)` : "") : (l.first ? `, before ${JSON.stringify(l.first)} (the first one listed now)` : "")) +
          ". Use it when the item the goal needs is not among the listed options.",
      }];
    }));
  }

  frameOf(c: Candidate): Frame | undefined {
    if (c.kind === "type") {
      const f = this.fieldRows.find((r) => r.name === c.label);
      return f ? this.frames.get(f.index) : undefined;
    }
    return c.index >= 0 && c.kind !== "scroll_down" && c.kind !== "scroll_up" ? this.frames.get(c.index) : undefined;
  }

  /** The app's menus, offered when nothing in the window fits (see the run loop). */
  menuOptions(): Candidate[] {
    // With a menu open whose items didn't fit, the other menus not yet opened (Resolve: split is under
    // Timeline, not Clip; Jev's first guess was Clip and the run stopped there; Dec 19).
    return this.rows.filter((r) => r.role === "AXMenuBarItem" && r.title && r.title !== "Apple" && !this.menusListed.has(r.title)).map((r) => ({
      id: `menu:${r.title}`, label: r.title!, role: "menu", kind: "menu" as const, index: -1, path: [r.title!],
      description: `Open the app's ${JSON.stringify(r.title)} menu to see its commands.`,
    }));
  }

  async observe(): Promise<Observation> {
    const state = await cua.observe(this.win).catch((e) => e as Error);
    // The window was closed (a dialog answered: Resolve's "Create New Project" closes, then the project's
    // window opens a moment later): continue in the app's window that replaces it.
    if (state instanceof Error || !(state.tree_markdown ?? "").trim()) {
      // A closing window can still be listed on screen with nothing left in it: it counts as gone.
      const followed = await this.followWindow(REPLACEMENT_WAIT_MS, true);
      if (followed) return followed;
      if (state instanceof Error) throw state;
    }
    return this.toObs(state as cua.WindowState);
  }

  /**
   * Read the window again while Jev decides, at half duty, and say whether its controls moved: a page or
   * pane still loading after the last action (Safari: the click navigated, the read right after it still
   * showed the old page) makes that decision about a view that is gone. No load signal exists, so it is
   * watched, not waited for: a window that holds still costs nothing.
   */
  async watch(seen: Observation, until: Promise<unknown>): Promise<"same" | "grew" | "changed"> {
    let decided = false;
    const arrived = until.then(() => { decided = true; }, () => { decided = true; });
    let grew = false;
    const before = controlsOf.get(seen.snapshotId);
    while (!decided) {
      const started = performance.now();
      const read = this.watchRead().then((o) => o, () => undefined);
      const got = await Promise.race([read, arrived.then(() => "decided" as const)]);
      if (got === "decided") { this.pendingRead = read; break; }
      if (!got) return "changed";
      const moved = compareControls(seen, got, before);
      if (moved === "changed") return moved;
      grew ||= moved === "grew";
      if (!decided) await Promise.race([sleep(performance.now() - started), arrived]);
    }
    return grew ? "grew" : "same";
  }

  /** The window was still filling in while Jev decided (Finder, at every folder opened: all six answers were
   * thrown away and asked again, the same each time). A press stands while the newer read of the same window
   * still offers that one control; act() finds it there by its id. */
  keepsChoice(seen: Observation, chosen: Candidate): boolean {
    const now = this.last;
    return !!now && now.title === seen.title && (chosen.kind === "click" || chosen.kind === "open") &&
      now.candidates.filter((c) => c.id === chosen.id).length === 1;
  }

  /**
   * Before trusting "nothing here" on a window that may still be filling in (an app jevdrive just launched:
   * Spotify showed 7 controls on the first read, 165 a moment later), read it again until its controls
   * change or the budget runs out. Returns the newer view, or undefined if it held still.
   */
  /** A read while waiting for change: a dialog that comes up late (Resolve's File > New Project… shows its
   * panel 0.5-1.4 s after the menu returns) is a change, in the window the user now faces. */
  private async watchRead(): Promise<Observation> {
    const obs = await this.observe();
    return (await this.followWindow()) ?? obs;
  }

  async awaitChange(budgetMs: number): Promise<Observation | undefined> {
    if (this.pendingRead) { await this.pendingRead; this.pendingRead = undefined; }
    const seen = this.last;
    if (!seen) return undefined;
    const before = controlsOf.get(seen.snapshotId);
    const started = performance.now();
    while (performance.now() - started < budgetMs) {
      const t = performance.now();
      const now = await this.watchRead().catch(() => undefined);
      if (now && compareControls(seen, now, before) !== "same") return now;
      await sleep(Math.min(performance.now() - t, Math.max(0, budgetMs - (performance.now() - started))));
    }
    return undefined;
  }

  async act(c: Candidate): Promise<ActOutcome> {
    if (this.pendingRead) { await this.pendingRead; this.pendingRead = undefined; }
    // Tokens belong to the latest read: address the chosen control by its id there.
    const now = this.last?.candidates.find((x) => x.id === c.id);
    if ((c.kind === "click" || c.kind === "open") && !now) return { ok: false, retryable: true, message: `"${c.label}" is no longer in the window` };
    if (now) c = { ...c, index: now.index };
    if (c.kind === "menu") return this.runMenu(c.path ?? []);
    this.menu = undefined;
    if (c.kind === "scroll_down" || c.kind === "scroll_up") {
      // Did it move? Not from the text: an AppKit list keeps items it has shown in its tree (Finder's icon
      // view), so scrolling back over them changes no text. From where the items are on screen.
      const before = this.where;
      await cua.call("scroll", { pid: this.win.pid, post_action_wait: "none", element_token: `${this.last!.snapshotId}:${c.index}`, direction: c.kind === "scroll_down" ? "down" : "up", by: "page", amount: 5 }); // 1 moved Finder's icon view about a row
      let obs = await this.observe();
      let moved = this.where !== before;
      for (let waited = 0, backoff = 40; !moved && waited < SETTLE_MS * 2; waited += backoff, backoff = Math.min(backoff * 2, 160)) {
        await sleep(backoff);
        obs = await this.observe();
        moved = this.where !== before;
      }
      if (!moved) { this.stuck.add(c.id); obs = await this.observe(); }
      return { ok: true, moved, obs };
    }
    this.stuck.clear();
    this.menusListed.clear();
    if (c.kind === "type" && c.input) {
      try {
        await this.type(c.input.text, { field: c.label === "(unnamed)" ? undefined : c.label, submit: c.input.submit });
      } catch (e) {
        if (e instanceof cua.NeedsUserError) throw e;
        return { ok: false, message: e instanceof Error ? e.message.slice(0, 300) : String(e) };
      }
      const obs = await this.observe();
      return { ok: true, obs: (c.input.submit ? await this.followWindow() : undefined) ?? obs };
    }
    if ((c.kind !== "click" && c.kind !== "open") || !this.last) return { ok: false, message: `unsupported action ${c.kind}` };
    const act = await cua.clickAndObserve(this.win, `${this.last.snapshotId}:${c.index}`, c.kind === "open" ? "double_click" : "click");
    const before = this.last?.text;
    if (!act.ok || !act.state?.tree_markdown) {
      const step = act.steps[0];
      if (cua.isStaleElementRefusal(step)) return { ok: false, message: step?.message, retryable: true };
      // Cua can report an action as failed that did take effect (Finder's AXOpen returns -25205 and opens
      // the folder). What the window shows now decides, not the error code.
      const now = await this.observe();
      // Nothing changed: the action did not happen (Finder's AXOpen can also fail for real with -25205),
      // so one fresh look and decision is safe (the loop retries once per run).
      if (before === undefined || unindexed(now.text) === unindexed(before)) return { ok: false, message: step?.message, retryable: before !== undefined };
      return { ok: true, message: `Cua reported an error, but the window changed: ${step?.message ?? ""}`.slice(0, 300), obs: now };
    }
    const read = this.toObs(act.state);
    const followed = await this.followWindow();
    if (followed) return { ok: true, message: act.steps[0]?.message, obs: followed };
    const after = await this.settle(before, read);
    if (c.kind === "click" && before !== undefined && unindexed(after.text) === unindexed(before)) {
      const pointer = await this.pointerClick(c.index);
      if (pointer) return { ok: true, message: "the accessibility press did nothing visible, so it was clicked with the pointer", obs: pointer };
    }
    return { ok: true, message: act.steps[0]?.message, obs: after };
  }

  /**
   * Some controls ignore an accessibility press (DaVinci Resolve's page bar: "Project Manager" did nothing
   * pressed, opened its window clicked; Dec 19). With the user watching the app (voice, app in front), a
   * press that changed nothing is followed by one real click at the control's center.
   */
  private async pointerClick(index: number): Promise<Observation | undefined> {
    const frame = this.frames.get(index);
    if (!this.foreground || !frame || !this.winFrame || !(await cua.isFrontmost(this.win.pid))) return undefined;
    const before = this.last?.text;
    try {
      const shot = await cua.call<any>("get_window_state", { pid: this.win.pid, window_id: this.win.window_id, include_screenshot: true, include_accessibility_tree: false });
      const scale = Number(shot.screenshot_width) / this.winFrame.w;
      if (!shot.capture_id || !(scale > 0)) return undefined;
      const x = Math.round((frame.x + frame.w / 2 - this.winFrame.x) * scale), y = Math.round((frame.y + frame.h / 2 - this.winFrame.y) * scale);
      await cua.call("click", { pid: this.win.pid, window_id: this.win.window_id, x, y, capture_id: shot.capture_id, delivery_mode: "foreground", post_action_wait: "none" });
    } catch (e) {
      if (e instanceof cua.NeedsUserError) throw e;
      return undefined;
    }
    const read = await this.observe();
    return (await this.followWindow()) ?? await this.settle(before, read);
  }

  /** The window's own frame at the latest read (screen points). */
  private winFrame?: Frame;

  /** How many menus were read since the last action in the window. */
  menusRead(): number {
    return this.menusListed.size;
  }

  /** Menus listed since the last action in the window (not offered again). */
  private menusListed = new Set<string>();

  /** The app's focused window at the latest read (Cua's focused_window_id). */
  private focusedWindow?: number;

  /** Windows of the app on screen at the last look (to tell a window an action brought up from one already there). */
  private known = new Set<number>();

  /**
   * An action that opened a dialog or a new window of the app (Resolve's "New Project" opens a separate
   * "Create New Project" panel), or closed the one being worked in: work continues in the window the user
   * now faces. Without this the run kept reading the old window, saw nothing change, and stopped (Dec 19).
   */
  private async followWindow(waitMs = 0, emptied = false, toFocused = false): Promise<Observation | undefined> {
    // The latest read says which window the app has focused: still this one, nothing to look for (no window
    // list per action). Unknown (an older Cua) or another window: check the list.
    if (!waitMs && !emptied && !toFocused && this.focusedWindow === this.win.window_id) return undefined;
    const started = performance.now();
    let windows: any[], current: any, front: any;
    const seen = this.known;
    for (;;) {
      ({ windows } = await cua.call<{ windows: any[] }>("list_windows", { pid: this.win.pid }).catch(() => ({ windows: [] as any[] })));
      current = windows.find((w) => w.window_id === this.win.window_id);
      // The app's focused window when it is on screen (Resolve's Project Manager sits at layer 4, which the
      // ordinary-window pick skips); else the best ordinary window.
      const focused = windows.find((w) => w.window_id === this.focusedWindow && w.is_on_screen && !(emptied && w.window_id === this.win.window_id));
      front = focused ?? cua.pickWindow(windows.filter((w) => !(emptied && w.window_id === this.win.window_id)));
      // Only a window that is gone waits for its replacement.
      const gone = emptied || !current || !current.is_on_screen;
      if (!gone || (front && front.is_on_screen && front.window_id !== this.win.window_id) || performance.now() - started >= waitMs) break;
      await sleep(150);
    }
    if (!windows.length) return undefined;
    // On screen, not merely existing: Resolve keeps its dialogs as hidden windows and shows them again.
    this.known = new Set(windows.filter((w) => w.is_on_screen).map((w) => w.window_id));
    if (!seen.size && !waitMs && !toFocused) return undefined;
    if (!front || front.window_id === this.win.window_id || !front.is_on_screen) return undefined;
    const opened = !seen.has(front.window_id);
    const left = emptied || !current || !current.is_on_screen;
    if (!opened && !left && !(toFocused && front.window_id === this.focusedWindow)) return undefined;
    this.win = { pid: front.pid, window_id: front.window_id, app_name: front.app_name ?? this.win.app_name, title: front.title };
    this.menu = undefined;
    return this.toObs(await cua.observe(this.win));
  }

  /** [title]: list the menu's items (Cua names them when a path misses; the menu is not left open).
   * [title, item]: run the item. */
  private async runMenu(path: string[]): Promise<ActOutcome> {
    const at = { pid: this.win.pid, window_id: this.win.window_id };
    if (path.length === 1) {
      const miss: any = await cua.call("invoke_menu", { ...at, path: [path[0], "\u0001"] }).catch((e) => (e instanceof cua.CuaError ? e.payload : { refusal: { message: String(e) } }));
      const listed = /Items there: (.*)$/s.exec(miss?.refusal?.message ?? "")?.[1] ?? "";
      const items = [...listed.matchAll(/"([^"]+)"/g)].map((m) => m[1]!);
      if (!items.length) return { ok: false, message: `could not list the "${path[0]}" menu: ${String(miss?.refusal?.message ?? "").slice(0, 200)}` };
      this.menu = { title: path[0]!, items };
      this.menusListed.add(path[0]!);
      return { ok: true, obs: await this.observe() };
    }
    this.menu = undefined;
    this.stuck.clear();
    const before = this.windowText; // the window as it was, not with the menu's items listed
    try {
      await cua.call("invoke_menu", { ...at, path });
    } catch (e) {
      if (e instanceof cua.NeedsUserError) throw e;
      return { ok: false, message: e instanceof cua.CuaError ? String((e.payload as any)?.refusal?.message ?? e.message).slice(0, 300) : String(e) };
    }
    const read = await this.observe();
    return { ok: true, obs: (await this.followWindow()) ?? await this.settle(before, read) };
  }

  /** A read taken straight after an action. If the window looks the same, read again briefly (the
   * 300 ms Cua itself used to wait), stopping at the first change. */
  private async settle(before: string | undefined, obs: Observation): Promise<Observation> {
    const same = (o: Observation) => before !== undefined && unindexed(o.text) === unindexed(before);
    for (let waited = 0, backoff = 40; same(obs) && waited < SETTLE_MS; waited += backoff, backoff = Math.min(backoff * 2, 120)) {
      await sleep(backoff);
      obs = await this.observe();
      // A dialog the action opened can appear a moment later, as a window of its own.
      const followed = await this.followWindow();
      if (followed) return followed;
    }
    return obs;
  }

  async type(text: string, opts: { field?: string; submit?: boolean }): Promise<string> {
    const name = opts.field?.replace(/^textfield:/, "");
    // The field itself, by its element token from the latest read: an unnamed field (App Store's search box)
    // can't be found by name, and "the focused field" is often none (Cua: no_focused_text_input).
    const hits = this.fieldRows.filter((f) => (name ? f.name === name : true));
    const field = hits.length === 1 && this.last ? hits[0] : undefined;
    const target = field ? { element_token: `${this.last!.snapshotId}:${field.index}` } : name ? { role: "textfield", name } : {};
    // No post-action wait (300 ms on the last step): type_text itself waits until the text lands, and we read back.
    const steps: unknown[] = [{ type_text: { pid: this.win.pid, window_id: this.win.window_id, ...target, text, post_action_wait: "none" } }];
    if (opts.submit) steps.push({ press_key: { pid: this.win.pid, window_id: this.win.window_id, key: "return", post_action_wait: "none" } });
    const at = { pid: this.win.pid, window_id: this.win.window_id };
    const run = (steps: unknown[]) => cua.call("run_steps", { ...at, steps }).catch((e) => {
      if (e instanceof cua.CuaError) return e.payload;
      throw e;
    });
    let res = await run(steps);
    const refused = res.steps?.find((s: any) => !s.ok);
    // Some apps never move accessibility focus into a field (Qt: DaVinci Resolve's fields stay "AXWindow"
    // focused after a click), so Cua won't type in the background. If the app is the one in front (the
    // user is looking at it), click the field and type as real keystrokes, replacing what it held.
    if (!res.ok && field && /no_focused_text_input|target_focus_unconfirmed/.test(refused?.code ?? "") && this.foreground && await cua.isFrontmost(this.win.pid)) {
      const fg = { ...at, delivery_mode: "foreground", post_action_wait: "none" };
      res = await run([
        { click: { ...at, element_token: `${this.last!.snapshotId}:${field.index}`, post_action_wait: "none" } },
        { hotkey: { ...fg, keys: ["cmd", "a"] } },
        { type_text: { ...fg, text } },
        ...(opts.submit ? [{ press_key: { ...fg, key: "return" } }] : []),
      ]);
    }
    if (!res.ok) throw new Error(`typing failed: ${JSON.stringify(res.steps?.find((s: any) => !s.ok) ?? res).slice(0, 300)}`);
    const where = name ? `the field "${name}"` : field ? "the text field" : "the focused field";
    // Cua reports typing as unverified: read the field back (not after Enter, which may clear or leave it).
    if (field && !opts.submit) {
      await this.observe();
      const now = this.fieldRows.find((f) => f.index === field.index);
      if (now?.value !== undefined && !now.value.includes(text)) {
        throw new Error(`typed into ${where}, but it does not show the text afterwards`);
      }
    }
    return where;
  }

  async visionShot(): Promise<VisionShot> {
    const { json, images } = await cua.callWithImages("get_window_state", {
      pid: this.win.pid,
      window_id: this.win.window_id,
      include_screenshot: true,
      include_accessibility_tree: false,
    });
    const img = images[0];
    if (!img?.dataBase64 || !json.capture_id) throw new Error("could not capture the window for vision");
    return {
      png: Buffer.from(img.dataBase64, "base64"),
      width: Number(json.screenshot_width),
      height: Number(json.screenshot_height),
      captureId: String(json.capture_id),
    };
  }

  /** Pixel click bound to the screenshot it was chosen on (Cua refuses it if that capture is stale). */
  async clickAt(x: number, y: number, captureId: string): Promise<ActOutcome> {
    try {
      const before = this.last?.text;
      // A click from a screenshot lands on what is drawn there, which isn't always the app's own view (the
      // Open panel's file list is drawn by a system service and ignores a background click). With the app
      // in front, where the user is looking, it is a real click.
      const front = this.foreground && await cua.isFrontmost(this.win.pid);
      const r = await cua.call("click", { pid: this.win.pid, window_id: this.win.window_id, x, y, capture_id: captureId, post_action_wait: "none", ...(front ? { delivery_mode: "foreground" } : {}) });
      return { ok: true, message: r.summary, obs: await this.settle(before, await this.observe()) };
    } catch (e) {
      if (e instanceof cua.NeedsUserError) throw e;
      const message = e instanceof Error ? e.message.slice(0, 300) : String(e);
      // Seen once in 10 Spotify runs: "window ... is not among the process's current AXWindows".
      return { ok: false, message, retryable: /off_space_or_ax_unresolved/.test(message) };
    }
  }

  screenshot(path: string) {
    return cua.screenshot(this.win, path);
  }

  alive() {
    return cua.windowExists(this.win);
  }

  ref(): SurfaceRef {
    return { kind: "native", app: this.app, pid: this.win.pid, window_id: this.win.window_id, title: this.win.title };
  }
}
