import * as cua from "../driver/cua";
import { parseTree, windowOnly } from "../candidates/tree";

// Match the spoken segment, not a planner paraphrase or the entire dictation.
export function scrollIntent(text: string) {
  const m = /^(?:please |can you )?scroll (up|down)( again| more| a (?:little|bit)| slightly)?(?: (?:in |on )?(?:the )?(main(?: (?:playlist|content|list|pane|thing)){0,2}|sidebar))?[.!?]*$/i.exec(text.trim());
  if (!m) return;
  return { direction: m[1]!.toLowerCase(), small: /bit|little|slightly/i.test(m[2] ?? ""), sidebar: m[3]?.toLowerCase() === "sidebar" };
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
      positions.set(`${r.role}:${name}`, box.y - top);
      if (r.role === "AXRow") items.set(name, box.y - top);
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

export async function scrollList(win: cua.WindowRef, intent: NonNullable<ReturnType<typeof scrollIntent>>) {
  // The driver takes window-local screenshot pixels. Use this same read's
  // dimensions for Retina scaling; no screenshot is sent to a model.
  const state = await cua.observe(win, { screenshot: true }), before = scrollPane(state, intent.sidebar);
  if (!before) return;
  const x = Math.round(before.x * Number(state.screenshot_width)), y = Math.round(before.y * Number(state.screenshot_height));
  if (!(x > 0 && y > 0) || !(await cua.isFrontmost(win.pid))) return "FAILED:scroll_unconfirmed";
  await cua.call("scroll", { pid: win.pid, window_id: win.window_id, x, y,
    direction: intent.direction, by: intent.small ? "line" : "page", amount: 1, post_action_wait: "none" });
  // The wheel is asynchronous. The first read often still shows the old rows.
  // Read again only if unchanged; never send a second wheel event.
  const deadline = performance.now() + 750;
  for (let read = 0; read < 4 && performance.now() < deadline; read++) {
    const after = scrollPane(await cua.observe(win), intent.sidebar);
    if (!after) continue;
    let gone = 0;
    for (const [name, y] of before.positions) {
      const next = after.positions.get(name);
      if (next === undefined) gone++;
      else if ((y - next) * (intent.direction === "down" ? 1 : -1) > 2) return "acted";
    }
    if (gone > before.positions.size / 2) return "acted";
  }
  return "FAILED:scroll_unconfirmed";
}
