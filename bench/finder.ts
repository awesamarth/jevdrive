// Finder: open a folder two levels down in a dedicated fixture window. A fresh fixture folder and
// window per sample; after grading, every fixture window is closed through its own AXCloseButton.
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import * as cua from "../src/driver/cua";
import { windowOnly } from "../src/candidates/tree";
import { place, type Task } from "./tasks";

const TITLE = "Jev Finder Bench";
const MARKER = "Archive verification folder";
// Names a fixture window can show. Anything else that appears during a sample stops the batch.
const FIXTURE_TITLES = new Set([TITLE, "Projects", "Archive", "Current", "Reference", MARKER]);

interface Listed extends Omit<cua.WindowRef, "title"> { title: string; layer: number; is_on_screen: boolean; z_index?: number | null; on_current_space?: boolean; bounds?: { width: number } }

async function finderWindows(): Promise<Listed[]> {
  const { windows } = await cua.call<{ windows: Listed[] }>("list_windows", { app: "Finder" });
  // Finder keeps a closed window listed, off screen, so "open" means on screen.
  return windows.filter((w) => w.layer === 0 && w.is_on_screen && (w.bounds?.width ?? 0) >= 200);
}

async function closeWindow(w: cua.WindowRef): Promise<void> {
  const s = await cua.call<{ elements?: { subrole?: string; element_token?: string; depth?: number }[] }>("get_window_state", {
    pid: w.pid, window_id: w.window_id, include_screenshot: false, tree_format: "elements", max_elements: 2000,
  });
  const close = (s.elements ?? []).filter((e) => e.subrole === "AXCloseButton" && e.depth === 1);
  if (close.length !== 1 || !close[0]!.element_token) throw new Error("Finder cleanup: no unique close button on the fixture window.");
  await cua.call("click", { pid: w.pid, window_id: w.window_id, element_token: close[0]!.element_token });
  for (let n = 0; n < 50; n++) {
    if (!(await finderWindows()).some((x) => x.window_id === w.window_id)) return;
    await Bun.sleep(100);
  }
  throw new Error("Finder cleanup: fixture window did not close.");
}

let before = new Set<number>(); // Finder windows that existed before this sample's fixture opened
let fixtureDir: string | undefined;

export const finderArchive: Task = {
  id: "finder-open-archive",
  prompt: `In the Finder window titled "${TITLE}", open the Archive folder inside Projects, so that the Archive folder itself is open in that window. Do not type a path, open another window, or change any files.`,
  async reset() {
    const existing = await finderWindows();
    if (existing.some((w) => FIXTURE_TITLES.has(w.title ?? ""))) {
      throw new Error("Finder: a window with a fixture folder name is already open; close it first (no contents read).");
    }
    before = new Set(existing.map((w) => w.window_id));
    fixtureDir = await mkdtemp(join(tmpdir(), "jev-finder-bench-"));
    const root = join(fixtureDir, TITLE);
    await mkdir(join(root, "Projects", "Archive", MARKER), { recursive: true });
    await mkdir(join(root, "Projects", "Current"), { recursive: true });
    await mkdir(join(root, "Reference"));
    const opened = await cua.call<{ pid: number }>("launch_app", { bundle_id: "com.apple.finder", urls: [pathToFileURL(root).href] });
    for (let n = 0; n < 40; n++) {
      const fresh = (await finderWindows()).filter((w) => !before.has(w.window_id));
      if (fresh.length > 1) throw new Error("Finder: more than one new window appeared at reset.");
      const w = fresh[0];
      if (w && w.pid === opened.pid && w.title === TITLE) {
        await place(w);
        const s = await cua.observe(w);
        if (s.window_title !== TITLE || !windowOnly(s.tree_markdown ?? "").includes("Projects")) throw new Error("Finder start was not verified.");
        return { pid: w.pid, window_id: w.window_id, title: TITLE } as cua.WindowRef;
      }
      await Bun.sleep(100);
    }
    throw new Error("Finder fixture window did not open.");
  },
  async grade(w) {
    const fresh = (await finderWindows()).filter((x) => !before.has(x.window_id));
    if (fresh.some((x) => !FIXTURE_TITLES.has(x.title ?? ""))) throw new Error("Finder: a non-fixture window appeared during the sample.");
    if (!fresh.some((x) => x.window_id === w.window_id)) return { pass: false, observed: { originalWindow: false } };
    const s = await cua.call<{ window_title?: string; tree_markdown?: string }>("get_window_state", {
      pid: w.pid, window_id: w.window_id, include_screenshot: false, query: MARKER, max_elements: 250,
    });
    const title = s.window_title ?? "";
    const showsMarker = windowOnly(s.tree_markdown ?? "").includes(MARKER);
    return { pass: title === "Archive" && showsMarker, observed: { title: FIXTURE_TITLES.has(title) ? title : "[other]", showsMarker, extraWindows: fresh.length - 1 } };
  },
  async cleanup() {
    for (const w of (await finderWindows()).filter((x) => !before.has(x.window_id))) {
      if (!FIXTURE_TITLES.has(w.title ?? "")) throw new Error("Finder cleanup: refusing to close a non-fixture window.");
      await closeWindow(w);
    }
    if (fixtureDir) await rm(fixtureDir, { recursive: true, force: true });
    fixtureDir = undefined;
  },
};

/** Close leftover fixture windows from earlier smoke tests: only windows whose contents prove they are ours. */
export async function closeStaleFixtures(): Promise<number> {
  let closed = 0;
  for (const w of await finderWindows()) {
    const title = w.title ?? "";
    if (!/^(Archive|Projects|Jev (Deep|Finder|Completion)\b.*)$/.test(title)) continue;
    const s = await cua.observe(w);
    const items = windowOnly(s.tree_markdown ?? "");
    const ours = title === "Archive" ? items.includes(MARKER)
      : title === "Projects" ? items.includes("Archive") && items.includes("Current")
      : true; // the Jev … names are only ever our temp fixtures
    if (!ours) continue;
    await closeWindow(w);
    closed++;
  }
  return closed;
}
