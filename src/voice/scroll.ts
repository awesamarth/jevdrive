import * as cua from "../driver/cua";
import { parseTree, windowOnly } from "../candidates/tree";

// Match the spoken segment, not a planner paraphrase or the entire dictation.
export interface ScrollIntent { direction: string; small: boolean; sidebar: boolean; end?: boolean }
const WHERE = String.raw`(?: (?:in |on |of )?(?:the |this )?(main(?: (?:playlist|content|list|pane|thing)){0,2}|sidebar|playlist|list|page))?`;
const STEP = new RegExp(`^(?:please |can you )?scroll (up|down)( again| more| a (?:little|bit)| slightly)?${WHERE}[.!?]*$`, "i");
const END = new RegExp(`^(?:please |can you )?(?:(?:scroll|go)(?: all the way)?(?: down| up)? to the (?:very )?(bottom|top|end|start|beginning)|scroll all the way (down|up))${WHERE}[.!?]*$`, "i");
export function scrollIntent(text: string): ScrollIntent | undefined {
  const side = (w?: string) => w?.toLowerCase() === "sidebar";
  const e = END.exec(text.trim());
  if (e) return { direction: /^(bottom|end|down)$/i.test(e[1] ?? e[2]!) ? "down" : "up", small: false, sidebar: side(e[3]), end: true };
  const m = STEP.exec(text.trim());
  if (!m) return;
  return { direction: m[1]!.toLowerCase(), small: /bit|little|slightly/i.test(m[2] ?? ""), sidebar: side(m[3]) };
}

// Use the visible bounds of the list, not an element token. The element path
// calls AXScrollToVisible before every wheel event, even for a visible table.
export function scrollPane(state: cua.WindowState, sidebar: boolean) {
  const rows = parseTree(windowOnly(state.tree_markdown ?? ""));
  const frames = new Map(state.elements?.map(e => [e.element_index, e.frame]));
  const win = rows[0]?.role === "AXWindow" && frames.get(rows[0].index);
  if (!win) return;
  const panes = [];
  for (const [i, list] of rows.entries()) {
    if (!/^AX(List|Outline|Table|Collection|ScrollArea|Browser)$/.test(list.role)) continue;
    const f = frames.get(list.index);
    if (!f) continue;
    const left = Math.max(win.x, f.x), right = Math.min(win.x + win.w, f.x + f.w);
    const top = Math.max(win.y, f.y), bottom = Math.min(win.y + win.h, f.y + f.h);
    if (right <= left || bottom <= top) continue;
    const positions = new Map<string, number>(), items = new Map<string, number>();
    for (let j = i + 1; j < rows.length && rows[j]!.depth > list.depth; j++) {
      const r = rows[j]!, box = frames.get(r.index), name = r.title ?? r.description ?? r.text;
      if (!name || !box || !box.h || box.y >= bottom || box.y + box.h <= top) continue;
      // Where it is on screen, not in the list: a list under a header moves up with the page, and its rows stayed put
      // inside it, so a scroll that worked was reported as failed (Spotify playlist, Dec 24).
      positions.set(`${r.role}:${name}`, box.y);
      if (r.role === "AXRow") items.set(name, box.y);
    }
    if (positions.size >= 2) panes.push({ area: (right - left) * (bottom - top), left, right, positions: items.size >= 2 ? items : positions,
      x: ((left + right) / 2 - win.x) / win.w, y: ((top + bottom) / 2 - win.y) / win.h });
  }
  const [main, ...others] = panes.sort((a, b) => b.area - a.area);
  if (!main || main.right - main.left < win.w / 3) return;
  if (!sidebar) return main;
  const sides = others.filter(p => p.right <= main.left || p.left >= main.right);
  // Don't guess between similarly sized side panels.
  if (sides[1] && sides[1].area > sides[0]!.area / 2) return;
  return sides[0];
}

type Pane = NonNullable<ReturnType<typeof scrollPane>>;

/** Whether the rows moved the way asked: a row still shown is elsewhere, or most of them are gone. */
function moved(before: Pane, after: Pane, direction: string): boolean {
  let gone = 0;
  for (const [name, y] of before.positions) {
    const next = after.positions.get(name);
    if (next === undefined) gone++;
    else if ((y - next) * (direction === "down" ? 1 : -1) > 2) return true;
  }
  return gone > before.positions.size / 2;
}

/** `stopped`: the user said stop, or let go of the work, during a long scroll. */
export async function scrollList(win: cua.WindowRef, intent: ScrollIntent, stopped: () => boolean = () => false) {
  // The driver takes window-local screenshot pixels. Use this same read's
  // dimensions for Retina scaling; no screenshot is sent to a model.
  const state = await cua.observe(win, { screenshot: true });
  let before = scrollPane(state, intent.sidebar);
  if (!before) return;
  if (!(await cua.isFrontmost(win.pid))) return "FAILED:scroll_unconfirmed";
  const roll = async (from: Pane, amount: number): Promise<Pane | undefined> => {
    const x = Math.round(from.x * Number(state.screenshot_width)), y = Math.round(from.y * Number(state.screenshot_height));
    if (!(x > 0 && y > 0)) return;
    await cua.call("scroll", { pid: win.pid, window_id: win.window_id, x, y,
      direction: intent.direction, by: intent.small ? "line" : "page", amount, post_action_wait: "none" });
    // The wheel is asynchronous. The first read often still shows the old rows.
    // Read again only if unchanged; never send a second wheel event for the same step.
    const deadline = performance.now() + 750;
    for (let read = 0; read < 4 && performance.now() < deadline; read++) {
      const after = scrollPane(await cua.observe(win), intent.sidebar);
      if (after && moved(from, after, intent.direction)) return after;
    }
  };
  if (!intent.end) return (await roll(before, intent.small ? 1 : 2)) ? "acted" : "FAILED:scroll_unconfirmed";
  // To the end: until it stops moving. Already there counts as done.
  for (const until = performance.now() + 15_000; performance.now() < until && !stopped();) {
    const after = await roll(before, 20);
    if (!after) return "acted";
    before = after;
  }
  return stopped() ? "stopped" : "FAILED:scroll_unconfirmed";
}
