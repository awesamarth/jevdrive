// One selected Chromium tab, no planning model. Read and batch may be separate
// CLI processes: never persist or accept driver refs across a session boundary.
import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import * as cua from "./driver/cua";
import { acquireAppLock } from "./loop/lock";
import { locksDir } from "./loop/run";
import { BrowserSurface } from "./surface/browser";
import { resolveBrowser } from "./surface/browsers";

export const pageArgs = {
  app: z.string().min(1).describe("Running Chromium browser, e.g. Brave or Chrome. Uses its selected tab."),
  window: z.string().optional().describe("Optional part of the browser window title."),
};
export const batchArgs = {
  ...pageArgs,
  page_id: z.string().min(1).describe("From read_page. A changed page requires another read."),
  actions: z.array(z.object({
    id: z.number().int().positive().describe("Control id from read_page."),
    checked: z.boolean().optional().describe("Required for checkboxes and radios (true only for radios). Omit for a button click."),
  }).strict()).min(1).max(100),
};
const readSchema = z.object(pageArgs).strict(), batchSchema = z.object(batchArgs).strict();
export type ReadPageInput = z.infer<typeof readSchema>;
export type BatchInput = z.infer<typeof batchSchema>;

type Ref = { ref: string; name?: string | null; value?: string | null; role: string; actions: string[]; order?: number; states?: { checked?: unknown; disabled?: boolean } };
type Snapshot = {
  status: string; page?: { title: string; url: string }; snapshot?: { continuation?: string | null; omitted?: { page_occluded?: number } };
  refs?: Ref[]; content_refs?: Ref[];
};
type Target = { target_id: string; tab_id: string };

async function onPage<T>(input: ReadPageInput, fn: (win: cua.WindowRef, target: Target) => Promise<T>) {
  const app = resolveBrowser(input.app);
  if (!app) throw new Error("Choose a supported Chromium browser, e.g. Brave or Chrome");
  const { windows } = await cua.call<{ windows: any[] }>("list_windows", {});
  // Not only windows on screen: the browser can be on another Space while the user works. Those in view come first.
  const win = cua.pickWindow(windows.filter((w) => w.app_name === app.name && w.layer === 0 && w.kind !== "window_sharing_indicator" && w.title),
    input.window?.toLowerCase());
  if (!win) throw new Error(`No ${app.name} window${input.window ? ` titled like "${input.window}"` : ""} is open`);
  const release = await acquireAppLock(locksDir(), win.pid, randomUUID());
  try {
    const surface = await BrowserSurface.selected(app, win.pid, win.window_id);
    return await fn(win, surface.pageTarget());
  } finally { await release(); }
}

/** The driver returns up to 300 nodes at a time, most visible first; this many reads cover a very long page. */
const MAX_READS = 12;

async function snapshot(win: cua.WindowRef, target: Target) {
  const refs: Ref[] = [], content: Ref[] = [];
  let page: { title: string; url: string } | undefined, more: string | null | undefined, covered = 0;
  for (let i = 0; i < MAX_READS && (i === 0 || more); i++) {
    const s = await cua.call<Snapshot>("get_browser_state", { ...target, snapshot_format: "semantic_v2", ...(more ? { continuation: more } : {}) });
    if (s.status !== "ok" || !s.page?.url || !s.refs) throw new Error("No semantic page snapshot available");
    page ??= s.page;
    covered = s.snapshot?.omitted?.page_occluded ?? 0;
    refs.push(...s.refs);
    content.push(...(s.content_refs ?? []));
    more = s.snapshot?.continuation;
  }
  if (refs.some((r) => r.order === undefined)) throw new Error("This needs a newer Poltergeist; run `jevdrive setup` to update it");
  // Everything in page order, each control numbered where it stands: options with the same name ("True" under
  // every question) are told apart by the question above them.
  const usable = new Set(refs.filter((r) => ["checkbox", "radio", "button"].includes(r.role) && r.name?.trim() && !r.states?.disabled &&
    r.actions.includes("click") && (r.role === "button" || isChecked(r) !== undefined)));
  const entries: { ref: string; order: number; control: { id: number; role: string; name: string; checked?: boolean } }[] = [];
  const lines: string[] = [];
  let last = "";
  for (const r of [...refs, ...content].sort((a, b) => a.order! - b.order!)) {
    const name = r.name?.trim() || (typeof r.value === "string" ? r.value.trim() : "");
    if (usable.has(r)) {
      const control = { id: entries.length + 1, role: r.role, name, checked: r.role === "button" ? undefined : isChecked(r) };
      entries.push({ ref: r.ref, order: r.order!, control });
      lines.push(`[${control.id}] ${r.role} ${JSON.stringify(name)}${control.checked ? " (checked)" : ""}`);
      last = name;
    } else if (name && name !== last) { // a label repeats its control's name, a legend its group's
      lines.push(r.role === "statictext" ? name : `${r.role}: ${name}`);
      last = name;
    }
  }
  const text = lines.join("\n");
  const page_id = createHash("sha256").update(JSON.stringify([win.pid, win.window_id, page!.url, page!.title, text])).digest("hex").slice(0, 24);
  return { entries, page: { page_id, url: page!.url, title: page!.title, complete: !more,
    ...(covered ? { covered } : {}), text, controls: entries.map((e) => e.control) } };
}

const isChecked = (r: Ref) => {
  const v = String(r.states?.checked);
  return v === "true" ? true : v === "false" ? false : undefined;
};
export async function readPage(input: ReadPageInput) {
  return onPage(readSchema.parse(input), async (win, target) => (await snapshot(win, target)).page);
}

export async function batch(input: BatchInput) {
  const { actions, page_id, ...location } = batchSchema.parse(input);
  return onPage(location, async (win, target) => {
    const before = await snapshot(win, target);
    if (before.page.page_id !== page_id) throw new Error("Page changed. Nothing clicked; call read_page again.");
    if (new Set(actions.map(a => a.id)).size !== actions.length) throw new Error("Use each control only once per batch");
    // Validate every action before the first click. No re-targeting on a re-render.
    const plan = actions.map(({ id, checked }) => {
      const entry = before.entries[id - 1];
      if (!entry) throw new Error(`Unknown control ${id}`);
      const { role } = entry.control;
      if (role === "button" ? checked !== undefined : checked === undefined || (role === "radio" && !checked)) {
        throw new Error(`Invalid checked state for ${role} ${id}`);
      }
      return { ...entry, id, checked };
    });
    const sent: number[] = [], skipped: number[] = [];
    let failed: number | undefined;
    for (const a of plan) {
      if (a.checked !== undefined && a.control.checked === a.checked) { skipped.push(a.id); continue; }
      try {
        const r = await cua.call("browser_click", { ...target, ref: a.ref, input_route: "dom_event" });
        // A click that opened a dialog blocks the page: nothing after it can land.
        if (r.effect === "refused" || r.dialog) { failed = a.id; break; }
        sent.push(a.id);
      } catch { failed = a.id; break; } // delivery may be uncertain; never replay
    }
    const after = await snapshot(win, target).catch(() => undefined);
    // Matched by place in the page: ids can shift, since a sticky bar may cover other options by now.
    const now = new Map(after?.page.url === before.page.url ? after.entries.map((e) => [e.order, e.control]) : []);
    const unverified = plan.filter((a) => {
      const c = now.get(a.order);
      return a.checked === undefined || c?.role !== a.control.role || c.name !== a.control.name || c.checked !== a.checked;
    }).map((a) => a.id);
    return { status: failed ? "stopped" : unverified.length ? "unverified" : "done", sent, skipped, failed, unverified,
      ...(failed ? { not_attempted: plan.slice(sent.length + skipped.length + 1).map(a => a.id) } : {}) };
  });
}
