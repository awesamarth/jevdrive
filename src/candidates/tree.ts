// Parse cua-driver's markdown AX tree into rows, then into stable, safe candidates.

export interface Row {
  index: number;
  depth: number;
  role: string;
  title?: string;
  description?: string;
  value?: string;
  axId?: string;
  enabled: boolean;
  actions: string[];
  ancestors: string[]; // labels of labelled ancestors, outermost first
  /** First text of an un-indexed child line (e.g. `- AXStaticText = "Recents"` under a sidebar cell). */
  text?: string;
}

export interface Candidate {
  id: string; // stable across snapshots: role + label (+ ancestor / ordinal when needed)
  label: string;
  role: string;
  kind: "click" | "open" | "find_link" | "scroll_down" | "scroll_up" | "type" | "wait" | "menu" | "look"; // open = double-click (Finder items: AXOpen)
  /** kind "menu": [menu title] opens the menu (lists its items), [title, item] runs the item. */
  path?: string[];
  /** kind "type": caller-supplied text (never Jev's), index into the run's inputs, and whether to press Enter. */
  input?: { slot: number; text: string; submit: boolean };
  index: number; // native: row index in the snapshot it was built from (-1 otherwise)
  ref?: string; // browser: page ref from get_browser_state
  href?: string; // browser: an http(s) link's destination (pressing it navigates without the page's scripts)
  description?: string; // extra meaning shown to Jev for this option
}

// A description can hold one level of parentheses, e.g. VS Code's `(Extensions (⇧⌘X))`; without that the
// row's [actions=...] went unread and the control was dropped.
const ROW = /^(\s*)- \[(\d+)\] (\S+)(?: "([^"]*)")?(?: \(((?:[^()]|\([^()]*\))*)\))?(?: = "([^"]*)")?(?: \[(.*)\])?/;
// A row Cua lists without an index (not actionable), e.g. `- AXStaticText = "Recents"`: its text still names its parent.
const TEXT_ROW = /^\s*- \S+(?: "([^"]*)")?(?: \((?:[^()]|\([^()]*\))*\))?(?: = "([^"]*)")?/;

export function parseTree(markdown: string): Row[] {
  const rows: Row[] = [];
  const stack: { depth: number; label?: string; row?: Row }[] = [];
  for (const line of markdown.split("\n")) {
    const m = ROW.exec(line);
    const depth = (line.length - line.trimStart().length) / 2;
    while (stack.length && stack[stack.length - 1]!.depth >= depth) stack.pop();
    if (!m) {
      if (!line.trim()) continue;
      const t = TEXT_ROW.exec(line);
      const text = (t?.[1] || t?.[2])?.replace(/[\u200e\u200f]/g, "").trim();
      const parent = stack[stack.length - 1]?.row;
      if (text && parent && parent.text === undefined) parent.text = text;
      stack.push({ depth });
      continue;
    }
    const [, , idx, role, title, description, value, attrs = ""] = m;
    const actions = /(?:^|\s)actions=\[([^\]]*)\]/.exec(attrs)?.[1]?.split(",").filter(Boolean) ?? [];
    const axId = /(?:^|\s)id=(.*?)(?= (?:help|actions|custom_actions|enabled)=|$)/.exec(attrs)?.[1];
    const row: Row = {
      index: Number(idx),
      depth,
      role: role!,
      title: title || undefined,
      description: description || undefined,
      value,
      axId,
      enabled: !/(?:^|\s)enabled=false/.test(attrs),
      actions,
      ancestors: stack.map((s) => s.label).filter((l): l is string => !!l),
    };
    rows.push(row);
    stack.push({ depth, label: row.title ?? row.description, row });
  }
  return rows;
}

const SKIP_ROLES = new Set(["AXMenuBar", "AXMenuBarItem", "AXWindow", "AXApplication"]);
// Clickable even without an AXPress action (e.g. sidebar / list rows that select on click).
const CLICKABLE_ROLES = new Set(["AXRow", "AXCell", "AXLink"]);

/** A row's own label, or for containers like AXRow, its own child text or the first label/value among its descendants. */
function labelOf(rows: Row[], i: number): string | undefined {
  const r = rows[i]!;
  const own = r.title ?? r.description;
  if (own || !CLICKABLE_ROLES.has(r.role)) return own;
  if (r.text) return r.text;
  for (let j = i + 1; j < rows.length && rows[j]!.depth > r.depth; j++) {
    const d = rows[j]!;
    const l = d.title ?? d.description ?? d.value ?? d.text;
    if (l) return l.replace(/[\u200e\u200f]/g, "");
  }
  return undefined;
}

export const FIELD_ROLES = new Set(["AXTextField", "AXSearchField", "AXTextArea", "AXComboBox"]);

/** Enabled text fields, by visible name, for the caller's `type` on resume. */
/** A text field's name for Jev: its title or description; an unnamed field by what it shows now (Resolve's
 * "Create New Project" panel has two unnamed fields, the project name and a folder path). */
export function fieldName(r: Row): string {
  const v = r.value?.trim();
  return r.title ?? r.description ?? (v ? `the field showing ${JSON.stringify(v.length > 60 ? `${v.slice(0, 57)}...` : v)}` : "(unnamed)");
}

export function editableFields(rows: Row[]): string[] {
  return [...new Set(rows.filter((r) => r.enabled && FIELD_ROLES.has(r.role)).map(fieldName))];
}

const SCROLLERS = new Set(["AXList", "AXOutline", "AXTable", "AXBrowser", "AXScrollArea", "AXCollection"]);

/** Outermost scrollable lists of the window (not one nested in another), by row index and a name for Jev. */
const LIST_ITEMS = new Set(["AXRow", "AXCell", "AXImage", "AXStaticText", "AXLink"]);

const ITEM_LISTS = new Set(["AXBrowser", "AXList", "AXOutline", "AXTable", "AXCollection"]);

/**
 * Lists whose items are on screen but not in the tree: the macOS Open panel's file column is drawn by the
 * panel service, so the app's tree shows its column view with nothing in it (Resolve's Import Media, Dec 19).
 * `shown(index)`: the list's size on screen, if it is visible.
 */
export function unreadableLists(rows: Row[], shown: (index: number) => { w: number; h: number } | undefined): { index: number; label: string }[] {
  return rows.flatMap((r, i) => {
    if (!ITEM_LISTS.has(r.role)) return [];
    const next = rows[i + 1];
    if (next && next.depth > r.depth) return []; // something of it is in the tree
    const size = shown(r.index);
    if (!size || size.w < 80 || size.h < 40) return [];
    return [{ index: r.index, label: r.title ?? r.description ?? r.role.replace(/^AX/, "").toLowerCase() }];
  });
}

export function scrollContainers(rows: Row[]): { index: number; label: string; first?: string; last?: string }[] {
  // Each named list is its own container, nested or not (Cua's tree can put Finder's file list under its
  // sidebar). An unnamed list inside one (the icon view's item group) is part of it.
  const out: { index: number; label: string; first?: string; last?: string; depth: number }[] = [];
  const open: (typeof out)[number][] = [];
  for (const r of rows) {
    while (open.length && open[open.length - 1]!.depth >= r.depth) open.pop();
    const label = r.title ?? r.description;
    if (SCROLLERS.has(r.role) && label) {
      const c = { index: r.index, label, depth: r.depth };
      out.push(c);
      open.push(c);
      continue;
    }
    // The items it lists now, first and last: which way to scroll for an item not listed.
    const name = LIST_ITEMS.has(r.role) ? r.title ?? r.description ?? r.text : undefined;
    const c = open[open.length - 1];
    if (c && name) { c.first ??= name; c.last = name; }
  }
  return out.slice(0, 3).map(({ depth: _, ...c }) => c);
}

type Frame = { x: number; y: number; w: number; h: number };
const meets = (a: Frame, b: Frame) => a.x < b.x + b.w && a.x + a.w > b.x && a.y < b.y + b.h && a.y + a.h > b.y;
const clip = (a: Frame, b: Frame): Frame => {
  const x = Math.max(a.x, b.x), y = Math.max(a.y, b.y);
  return { x, y, w: Math.max(0, Math.min(a.x + a.w, b.x + b.w) - x), h: Math.max(0, Math.min(a.y + a.h, b.y + b.h) - y) };
};

/**
 * Rows of a list that are outside the window: a list's tree holds items scrolled out of view too (Finder's
 * icon view: every item it has laid out), and those can't be opened or clicked until scrolled into view.
 */
export function offscreenListRows(rows: Row[], frames: Map<number, Frame | undefined>): Set<number> {
  const hidden = new Set<number>();
  const win = frames.get(rows.find((r) => r.role === "AXWindow")?.index ?? -1);
  if (!win) return hidden;
  const open: { depth: number; view: Frame }[] = [];
  for (const r of rows) {
    while (open.length && open[open.length - 1]!.depth >= r.depth) open.pop();
    const f = r.index >= 0 ? frames.get(r.index) : undefined;
    // Clip by the nearest list and the window only: Cua's tree can nest a list inside one beside it on
    // screen (Finder's file list under its sidebar), so clipping by every ancestor hid the whole file list.
    if (SCROLLERS.has(r.role)) { if (f) open.push({ depth: r.depth, view: clip(win, f) }); continue; }
    const view = open[open.length - 1]?.view;
    if (view && f && !meets(f, view)) hidden.add(r.index);
  }
  return hidden;
}

/** The tree text without these rows (and what is nested under them). */
export function dropRows(markdown: string, hidden: Set<number>): string {
  const out: string[] = [];
  let skipDepth = -1;
  for (const line of markdown.split("\n")) {
    const depth = line.search(/\S/);
    if (skipDepth >= 0 && depth > skipDepth) continue;
    skipDepth = -1;
    const n = /^\s*- \[(\d+)\]/.exec(line)?.[1];
    if (n !== undefined && hidden.has(Number(n))) { skipDepth = depth; continue; }
    out.push(line);
  }
  return out.join("\n");
}

export function shortRole(role: string): string {
  return role.replace(/^AX/, "").toLowerCase();
}

/** What a list row says besides its name, and which row it is: "play the one by ISOxo" and "play the first result" can't
 * be told from "IMESSAGE" and four options called "Play" (Spotify's search, Dec 24). By row index, for all it holds. */
function rowContext(rows: Row[]): Map<number, { at: string; says: string }> {
  const out = new Map<number, { at: string; says: string }>();
  const lists: { depth: number; name?: string; n: number }[] = [];
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i]!;
    while (lists.length && lists[lists.length - 1]!.depth >= r.depth) lists.pop();
    if (SCROLLERS.has(r.role)) { lists.push({ depth: r.depth, name: r.title ?? r.description, n: 0 }); continue; }
    const list = lists[lists.length - 1];
    if (r.role !== "AXRow" || !list) continue;
    const texts: string[] = [];
    let j = i + 1;
    for (; j < rows.length && rows[j]!.depth > r.depth; j++) {
      const d = rows[j]!;
      const t = (d.role === "AXStaticText" ? d.value ?? d.title : d.role === "AXLink" ? d.title ?? d.description : undefined)?.trim();
      if (t && /[\p{L}\p{N}]/u.test(t) && !texts.includes(t)) texts.push(t);
    }
    const name = labelOf(rows, i);
    if (name && !texts.includes(name)) texts.unshift(name);
    if (!texts.length) continue;
    const says = texts.join(", ");
    const c = { at: `row ${++list.n}${list.name ? ` of ${JSON.stringify(list.name)}` : ""}`, says: says.length > 80 ? `${says.slice(0, 77)}...` : says };
    for (let k = i; k < j; k++) out.set(rows[k]!.index, c);
  }
  return out;
}

/** The tree without what only the driver needs (row numbers, actions, internal ids), which was two thirds of its
 * tokens: for a window so full that the whole thing is slow or over Jev's limit. What can be pressed is in the options. */
export function plainTree(text: string): string {
  return text.split("\n").flatMap((line) => {
    const plain = line.replace(/^(\s*- )(?:\[\d+\] )?AX/, "$1").replace(/ \[(?:id=|help=|placeholder=|enabled=|actions=|custom_actions=)(?:[^\[\]]|\[[^\[\]]*\])*\]/, (m) => (/enabled=false/.test(m) ? " (disabled)" : ""));
    return /^\s*- (Cell|Group|Row|Image|Button)\s*$/.test(plain) ? [] : [plain.replace(/^(\s*)- StaticText = /, "$1- ").replace(/^\s+/, (s) => " ".repeat(s.length / 2))];
  }).join("\n");
}

export function buildCandidates(rows: Row[]): Candidate[] {
  const context = rowContext(rows);
  const out: Candidate[] = [];
  const seen = new Map<string, number>();
  // A container (AXRow) and the cell inside it that it takes its label from are one item: offer it once.
  const within: { depth: number; label: string; row: boolean }[] = [];
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i]!;
    while (within.length && within[within.length - 1]!.depth >= r.depth) within.pop();
    if (!r.enabled || SKIP_ROLES.has(r.role)) continue;
    let opens = r.actions.includes("open") && !r.actions.includes("press");
    if (!r.actions.includes("press") && !opens && !CLICKABLE_ROLES.has(r.role)) continue;
    const label = labelOf(rows, i);
    // A row with no action of its own whose labelled cell opens (Finder's sidebar and file list): pressing
    // the row only selects it (macOS 27 Finder: the sidebar location does not open); open the cell.
    let index = r.index;
    if (!r.actions.includes("press") && !opens) {
      for (let j = i + 1; j < rows.length && rows[j]!.depth > r.depth; j++) {
        const d = rows[j]!;
        if (d.actions.includes("open") && !d.actions.includes("press") && labelOf(rows, j) === label) { opens = true; index = d.index; break; }
      }
    }
    if (!label) continue;
    // A list row around a button or link of the same name (Spotify's playlists): the control inside is what
    // responds. The row takes AXPress too, and only gets highlighted (Dec 24).
    // Only a row that claims AXPress: one without it (System Settings' sidebar) is clicked as a row, which works.
    if (!opens && r.actions.includes("press") && (r.role === "AXRow" || r.role === "AXCell")) {
      for (let j = i + 1; j < rows.length && rows[j]!.depth > r.depth; j++) {
        const d = rows[j]!;
        if ((d.role === "AXButton" || d.role === "AXLink") && d.enabled && d.actions.includes("press") && labelOf(rows, j) === label) { index = d.index; break; }
      }
    }
    if (within.some((w) => w.label === label)) continue;
    // A cell with no action of its own, in a row that is offered: what can be pressed in it is offered by itself, and
    // the rest is text (a track's number, its date). A long playlist had over a hundred of them (Dec 24).
    if (r.role === "AXCell" && !opens && !r.actions.includes("press") && within.some((w) => w.row)) continue;
    within.push({ depth: r.depth, label, row: r.role === "AXRow" });
    let id = `${shortRole(r.role)}:${label}`;
    const n = seen.get(id) ?? 0;
    seen.set(id, n + 1);
    if (n > 0) {
      const parent = r.ancestors[r.ancestors.length - 1];
      id = parent ? `${id}@${parent}#${n}` : `${id}#${n}`;
    }
    out.push({ id, label, role: r.role, kind: opens ? "open" : "click", index });
    // A list row that opens through its cell can also just be selected (a click on the row), which is
    // what a menu command on it (copy, move, rename) needs: offering only "open" opened the file instead.
    if (opens && index !== r.index) {
      out.push({ id: `select:${id}`, label, role: r.role, kind: "click", index: r.index,
        description: `Select ${JSON.stringify(label)} without opening it (for example to copy, move, rename or delete it next).` });
    }
  }
  // The window's text already says what is in each row. Only options that share a name ("Play" on every search result)
  // need to say which row they are in. On every option it doubled the request and put a long playlist over Jev's limit.
  const same = new Map<string, number>();
  for (const c of out) same.set(c.label, (same.get(c.label) ?? 0) + 1);
  for (const c of out) {
    const at = c.kind === "click" && !c.description && same.get(c.label)! > 1 ? context.get(c.index) : undefined;
    if (at) c.description = `${c.role === "AXRow" ? "The" : "In"} ${at.at}: ${at.says}`;
  }
  return out;
}

/**
 * Keep only the target window and the app's menu bar. Finder also owns the desktop, so its tree
 * carries a top-level "AXScrollArea (desktop)" with every Desktop file: that is not the window being
 * driven, and the file names should not go to the model.
 */
export function windowOnly(markdown: string): string {
  const out: string[] = [];
  let keep = true;
  for (const line of markdown.split("\n")) {
    if (/^- /.test(line)) keep = !/^- (?:\[\d+\] )?AXScrollArea \(desktop\)/.test(line);
    if (keep) out.push(line);
  }
  return out.join("\n");
}

/** Text the UI shows (static text / values), for the model's state and for verification. */
export function visibleText(markdown: string): string[] {
  return [...markdown.matchAll(/AXStaticText = "([^"]*)"/g)].map((m) => m[1]!.replace(/[\u200e\u200f]/g, ""));
}
