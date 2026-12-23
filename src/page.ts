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

type Ref = { ref: string; name?: string; role: string; actions: string[]; states?: { checked?: unknown; disabled?: boolean } };
type Snapshot = { status: string; page?: { title: string; url: string }; snapshot?: { complete: boolean }; outline?: string; refs?: Ref[] };
type Target = { target_id: string; tab_id: string };

async function onPage<T>(input: ReadPageInput, fn: (win: cua.WindowRef, target: Target) => Promise<T>) {
  const app = resolveBrowser(input.app);
  if (!app) throw new Error("Choose a supported Chromium browser, e.g. Brave or Chrome");
  const { windows } = await cua.call<{ windows: any[] }>("list_windows", {});
  const win = cua.pickWindow(windows.filter(w => w.app_name === app.name && w.layer === 0 && w.is_on_screen &&
    w.on_current_space !== false && w.kind !== "window_sharing_indicator" && w.title), input.window?.toLowerCase());
  if (!win) throw new Error(`No visible ${app.name} window matches`);
  const release = await acquireAppLock(locksDir(), win.pid, randomUUID());
  try {
    const surface = await BrowserSurface.selected(app, win.pid, win.window_id);
    return await fn(win, surface.pageTarget());
  } finally { await release(); }
}

async function snapshot(win: cua.WindowRef, target: Target) {
  const s = await cua.call<Snapshot>("get_browser_state", { ...target, snapshot_format: "semantic_v2" });
  if (s.status !== "ok" || !s.page?.url || !s.snapshot || !s.refs) throw new Error("No semantic page snapshot available");
  // Rank and ref numbers may change between reads. Match only unique, named
  // controls; never infer which of several identical labels the caller meant.
  const controls = new Map<string, Ref | null>();
  for (const r of s.refs) {
    if (!r.name?.trim() || !["checkbox", "radio", "button"].includes(r.role)) continue;
    const key = `${r.role}:${r.name}`;
    controls.set(key, controls.has(key) ? null : r);
  }
  const entries = [];
  for (const key of [...controls.keys()].sort()) {
    const r = controls.get(key);
    if (!r || r.states?.disabled || !r.actions.includes("click")) continue;
    const raw = r.states?.checked;
    const checked = raw === true || raw === "true" ? true : raw === false || raw === "false" ? false : undefined;
    if (r.role !== "button" && checked === undefined) continue;
    entries.push({ key, ref: r.ref, control: { id: entries.length + 1, role: r.role, name: r.name!, checked } });
  }
  const visible = entries.map(e => e.control);
  const page_id = createHash("sha256").update(JSON.stringify([win.pid, win.window_id, s.page.url, s.page.title, s.outline, visible])).digest("hex").slice(0, 24);
  return { entries, page: { page_id, url: s.page.url, title: s.page.title, complete: s.snapshot.complete, outline: s.outline, controls: visible } };
}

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
        if (r.status !== "ok" || r.effect === "refused") { failed = a.id; break; }
        sent.push(a.id);
      } catch { failed = a.id; break; } // delivery may be uncertain; never replay
    }
    const after = await snapshot(win, target).catch(() => undefined);
    const states = new Map(after?.entries.map(e => [e.key, e.control.checked]));
    const unverified = plan.filter(a => a.checked === undefined || after?.page.url !== before.page.url || states.get(a.key) !== a.checked).map(a => a.id);
    return { status: failed ? "stopped" : unverified.length ? "unverified" : "done", sent, skipped, failed, unverified,
      ...(failed ? { not_attempted: plan.slice(sent.length + skipped.length + 1).map(a => a.id) } : {}) };
  });
}
