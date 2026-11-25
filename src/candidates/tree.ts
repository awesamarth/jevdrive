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
}

export interface Candidate {
  id: string; // stable across snapshots: role + label (+ ancestor / ordinal when needed)
  label: string;
  role: string;
  kind: "click" | "open" | "find_link" | "scroll_down" | "scroll_up" | "type" | "wait"; // open = double-click (Finder items: AXOpen)
  /** kind "type": caller-supplied text (never Jev's), index into the run's inputs, and whether to press Enter. */
  input?: { slot: number; text: string; submit: boolean };
  index: number; // native: row index in the snapshot it was built from (-1 otherwise)
  ref?: string; // browser: page ref from get_browser_state
  description?: string; // extra meaning shown to Jev for this option
}

const ROW = /^(\s*)- \[(\d+)\] (\S+)(?: "([^"]*)")?(?: \(([^)]*)\))?(?: = "([^"]*)")?(?: \[(.*)\])?/;

export function parseTree(markdown: string): Row[] {
  const rows: Row[] = [];
  const stack: { depth: number; label?: string }[] = [];
  for (const line of markdown.split("\n")) {
    const m = ROW.exec(line);
    const depth = (line.length - line.trimStart().length) / 2;
    while (stack.length && stack[stack.length - 1]!.depth >= depth) stack.pop();
    if (!m) {
      if (line.trim()) stack.push({ depth });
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
    stack.push({ depth, label: row.title ?? row.description });
  }
  return rows;
}

const SKIP_ROLES = new Set(["AXMenuBar", "AXMenuBarItem", "AXWindow", "AXApplication"]);
// Clickable even without an AXPress action (e.g. sidebar / list rows that select on click).
const CLICKABLE_ROLES = new Set(["AXRow", "AXCell", "AXLink"]);

/** A row's own label, or for containers like AXRow, the first label/value among its descendants. */
function labelOf(rows: Row[], i: number): string | undefined {
  const r = rows[i]!;
  const own = r.title ?? r.description;
  if (own || !CLICKABLE_ROLES.has(r.role)) return own;
  for (let j = i + 1; j < rows.length && rows[j]!.depth > r.depth; j++) {
    const d = rows[j]!;
    const l = d.title ?? d.description ?? d.value;
    if (l) return l.replace(/[\u200e\u200f]/g, "");
  }
  return undefined;
}

const FIELD_ROLES = new Set(["AXTextField", "AXSearchField", "AXTextArea", "AXComboBox"]);

/** Enabled text fields, by visible name, for the caller's `type` on resume. */
export function editableFields(rows: Row[]): string[] {
  return [...new Set(rows.filter((r) => r.enabled && FIELD_ROLES.has(r.role)).map((r) => r.title ?? r.description ?? "(unnamed)"))];
}

export function shortRole(role: string): string {
  return role.replace(/^AX/, "").toLowerCase();
}

export function buildCandidates(rows: Row[]): Candidate[] {
  const out: Candidate[] = [];
  const seen = new Map<string, number>();
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i]!;
    if (!r.enabled || SKIP_ROLES.has(r.role)) continue;
    const opens = r.actions.includes("open") && !r.actions.includes("press");
    if (!r.actions.includes("press") && !opens && !CLICKABLE_ROLES.has(r.role)) continue;
    const label = labelOf(rows, i);
    if (!label) continue;
    let id = `${shortRole(r.role)}:${label}`;
    const n = seen.get(id) ?? 0;
    seen.set(id, n + 1);
    if (n > 0) {
      const parent = r.ancestors[r.ancestors.length - 1];
      id = parent ? `${id}@${parent}#${n}` : `${id}#${n}`;
    }
    out.push({ id, label, role: r.role, kind: opens ? "open" : "click", index: r.index });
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
