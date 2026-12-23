// A browser page read through the window's accessibility tree, shaped like Cua's semantic_v2
// snapshot so the rest of BrowserSurface is unchanged.
//
// Why: on long pages semantic_v2 costs ~2.5 s per read (Wikipedia's Calculator article, every
// read), while Chrome's AX tree costs ~2.4 s once per browser process (Chrome turning accessibility
// on) and then ~0.03–0.5 s per read, on any page. Only elements inside the page's web area
// (`in_web_content`) are used, plus the bookmarks bar: never the tab strip (other tabs' titles), toolbar or
// menus.
import type { BrowserSnapshot } from "./browser-readiness";
import type { PageLinkRef } from "./link-search";

interface Frame { x: number; y: number; w: number; h: number }
export interface AxElement {
  element_index: number;
  element_token: string;
  role: string;
  label?: string;
  title?: string;
  description?: string;
  placeholder?: string;
  value?: string;
  url?: string;
  depth?: number;
  parent_index?: number;
  enabled?: boolean;
  in_web_content?: boolean;
  frame?: Frame;
  actions?: string[];
}
export interface AxRead {
  snapshot_id?: string;
  window_title?: string;
  truncated?: boolean;
  /** Off-screen page subtrees skipped by a `web_viewport_only` read. */
  offscreen_pruned?: number;
  elements_complete?: boolean;
  elements?: AxElement[];
}

const ROLE: Record<string, string> = {
  AXLink: "link",
  AXButton: "button",
  AXDisclosureTriangle: "button",
  AXPopUpButton: "combobox",
  AXComboBox: "combobox",
  AXTextField: "textbox",
  AXSearchField: "searchbox",
  AXTextArea: "textbox",
  AXCheckBox: "checkbox",
  AXRadioButton: "radio",
  AXTab: "tab",
  AXMenuItem: "menuitem",
  AXMenuButton: "button",
  AXSwitch: "switch",
  AXSlider: "slider",
};
const TEXT_ROLES = new Set(["AXTextField", "AXSearchField", "AXTextArea", "AXComboBox"]);
const MAX_OUTLINE_LINES = 600;

/** A field with no name of its own is labelled with the text in it (YouTube's search box while a search is
 * open): its placeholder is its name. */
const nameOf = (e: AxElement) => ((TEXT_ROLES.has(e.role) && e.value && e.label === e.value && (e.title || e.description || e.placeholder)) ||
  e.label || e.title || e.description || e.placeholder || "").replace(/\s+/g, " ").trim();

/** Chrome clamps an element outside the viewport to the viewport's top or bottom edge with a height
 * (or width) of 1 px, so a 1 px frame means off-screen (or visually hidden, like skip links). */
function visibility(f: Frame | undefined, view: Frame): string {
  if (!f || f.w <= 1 || f.h <= 1) return "offscreen";
  const inside = f.x + f.w > view.x && f.x < view.x + view.w && f.y + f.h > view.y && f.y < view.y + view.h;
  return inside ? "in_viewport" : "offscreen";
}

/** Can it be clicked? AXPress, or a named control drawn on screen: Chrome gives AXPress only to an element
 * with its own click handler or a native control, so tabs whose page listens higher up (Gmail's Promotions)
 * have none. Jev read them but couldn't choose them (Dec 23). They are clicked where they are drawn. */
const clickable = (e: AxElement, view: Frame) => !!e.actions?.includes("AXPress") ||
  (!!ROLE[e.role] && e.role !== "AXLink" && e.enabled !== false && !!nameOf(e) && visibility(e.frame, view) === "in_viewport");

/** Page controls (what axSnapshot makes refs of) drawn inside the viewport. */
export function axControlsInView(read: AxRead): number {
  const els = read.elements ?? [];
  const view = els.find((e) => e.role === "AXWebArea" && e.in_web_content)?.frame;
  if (!view) return 0;
  return els.filter((e) => e.in_web_content && ROLE[e.role] && (clickable(e, view) || TEXT_ROLES.has(e.role)) &&
    visibility(e.frame, view) === "in_viewport").length;
}

/** Experiment (JEVDRIVE_WHOLE_PAGE=1): Jev reads the whole page, not just the visible part. */
export const WHOLE_PAGE = process.env.JEVDRIVE_WHOLE_PAGE === "1";

export function axSnapshot(read: AxRead, url?: string): BrowserSnapshot {
  const els = read.elements ?? [];
  const web = els.find((e) => e.role === "AXWebArea" && e.in_web_content);
  if (!web?.frame) return { status: "loading", page: { url }, refs: [], content_refs: [], outline: "" };
  const view = web.frame;
  const byIndex = new Map(els.map((e) => [e.element_index, e]));
  const inPage = els.filter((e) => e.in_web_content && e !== web);
  const refs: PageLinkRef[] = [];
  const lines: string[] = [];
  // The bookmarks bar: the toolbar drawn right on top of the page (found by place, not by its localized
  // name). Its bookmarks are what the user sees and asks for ("open the Reddit bookmark": Jev only had the
  // page and couldn't find it, Dec 20). Pressed with AXPress (they are outside the page).
  const bar = els.find((e) => e.role === "AXToolbar" && !e.in_web_content && e.frame && e.frame.w >= view.w * 0.5 &&
    Math.abs(e.frame.y + e.frame.h - view.y) <= 8);
  if (bar) {
    const marks = els.filter((e) => e.parent_index === bar.element_index && (e.role === "AXButton" || e.role === "AXPopUpButton") &&
      e.actions?.includes("AXPress") && nameOf(e));
    for (const e of marks) {
      refs.push({ ref: e.element_token, name: nameOf(e), role: "bookmark", actions: ["click"], visibility: "in_viewport", states: { disabled: false }, ...(e.frame ? { frame: e.frame } : {}) });
      lines.push(`- bookmark ${JSON.stringify(nameOf(e))}`);
    }
  }
  const content: { ref?: string; role: string; name?: string; visibility?: string }[] = [];
  let offscreen = 0;
  for (const e of inPage) {
    const vis = visibility(e.frame, view);
    if (vis === "offscreen") offscreen++;
    const role = ROLE[e.role];
    const name = nameOf(e);
    const click = clickable(e, view);
    if (role && (click || TEXT_ROLES.has(e.role))) {
      const actions = [...(click ? ["click"] : []), ...(TEXT_ROLES.has(e.role) ? ["type"] : [])];
      refs.push({ ref: e.element_token, name: name || null, role, actions, visibility: vis, states: { disabled: e.enabled === false }, ...(e.url ? { url: e.url } : {}), ...(e.frame ? { frame: e.frame } : {}) });
    } else if (e.role === "AXHeading" || e.role === "AXStaticText") {
      content.push({ ref: e.element_token, role: e.role === "AXHeading" ? "heading" : "statictext", name: name || e.value, visibility: vis });
    }
    if ((!WHOLE_PAGE && vis !== "in_viewport") || lines.length >= (WHOLE_PAGE ? 4000 : MAX_OUTLINE_LINES)) continue;
    // What Jev reads: the visible page, indented by depth. Text that only repeats its parent's name
    // (a link's own text) is dropped.
    const indent = "  ".repeat(Math.max(0, Math.min(8, (e.depth ?? 3) - 3)));
    if (role) {
      const value = e.value && e.value !== name ? ` = ${JSON.stringify(e.value.slice(0, 120))}` : "";
      lines.push(`${indent}- ${role} ${JSON.stringify(name)}${value}${e.enabled === false ? " [disabled]" : ""}`);
    } else if (e.role === "AXHeading") {
      lines.push(`${indent}- heading ${JSON.stringify(name || e.value || "")}`);
    } else if (e.role === "AXStaticText" && e.value?.trim()) {
      const parent = e.parent_index === undefined ? undefined : byIndex.get(e.parent_index);
      if (parent && nameOf(parent) === e.value.trim()) continue;
      lines.push(`${indent}- text ${JSON.stringify(e.value.replace(/\s+/g, " ").trim().slice(0, 300))}`);
    } else if (e.role === "AXImage" && name) {
      lines.push(`${indent}- image ${JSON.stringify(name)}`);
    }
  }
  return {
    viewport: view,
    status: "ok",
    page: { title: web.title || web.label, url },
    outline: lines.join("\n"),
    refs,
    content_refs: content,
    snapshot: { id: read.snapshot_id, complete: read.truncated !== true, omitted: { offscreen: offscreen + (read.offscreen_pruned ?? 0) } }, // elements_complete is false for any Chrome window
  };
}
