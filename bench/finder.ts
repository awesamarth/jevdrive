// Finder: open a folder some levels down in a dedicated fixture window. A fresh fixture folder and
// window per sample; after grading, every fixture window is closed through its own AXCloseButton.
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import * as cua from "../src/driver/cua";
import { windowOnly } from "../src/candidates/tree";
import type { Task } from "./tasks";

const TITLE = "Jev Finder Bench";
const MARKER = "Archive verification folder";
// Every folder of every fixture (relative to TITLE). The target is the last path of a task; its marker
// folder proves the window shows the target itself.
const ARCHIVE = ["Projects/Archive/" + MARKER, "Projects/Current", "Reference"];
const DEEP_TARGET = "Clients/Northwind/2026/Q3/Invoices/Drafts";
const DEEP_MARKER = "Drafts verification folder";
const DEEP = [
  DEEP_TARGET + "/" + DEEP_MARKER, "Clients/Northwind/2026/Q3/Invoices/Sent", "Clients/Northwind/2026/Q3/Receipts",
  "Clients/Northwind/2026/Q2", "Clients/Northwind/2026/Q4", "Clients/Northwind/2025", "Clients/Contoso/2026", "Clients/Fabrikam",
  "Templates", "Notes",
];
// Names a fixture window can show.
const FIXTURE_TITLES = new Set([TITLE, ...[...ARCHIVE, ...DEEP].flatMap((p) => p.split("/"))]);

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

function finderTask(id: string, prompt: string, folders: string[], target: string, marker: string): Task {
  const name = target.split("/").at(-1)!;
  return {
    id,
    prompt,
    async reset() {
      const existing = await finderWindows();
      if (existing.some((w) => FIXTURE_TITLES.has(w.title ?? ""))) await closeStaleFixtures();
      before = new Set(existing.map((w) => w.window_id));
      fixtureDir = await mkdtemp(join(tmpdir(), "jev-finder-bench-"));
      const root = join(fixtureDir, TITLE);
      for (const p of folders) await mkdir(join(root, ...p.split("/")), { recursive: true });
      const opened = await cua.call<{ pid: number }>("launch_app", { bundle_id: "com.apple.finder", urls: [pathToFileURL(root).href] });
      for (let n = 0; n < 40; n++) {
        const fresh = (await finderWindows()).filter((w) => !before.has(w.window_id));
        if (fresh.length > 1) throw new Error("Finder: more than one new window appeared at reset.");
        const w = fresh[0];
        if (w && w.pid === opened.pid && w.title === TITLE) {
          const s = await cua.observe(w);
          if (s.window_title !== TITLE || !windowOnly(s.tree_markdown ?? "").includes(folders[0]!.split("/")[0]!)) throw new Error("Finder start was not verified.");
          return { pid: w.pid, window_id: w.window_id, title: TITLE } as cua.WindowRef;
        }
        await Bun.sleep(100);
      }
      throw new Error("Finder fixture window did not open.");
    },
    async grade(w) {
      const fresh = (await finderWindows()).filter((x) => !before.has(x.window_id));
      if (!fresh.some((x) => x.window_id === w.window_id)) return { pass: false, observed: { originalWindow: false } };
      const s = await cua.call<{ window_title?: string; tree_markdown?: string }>("get_window_state", {
        pid: w.pid, window_id: w.window_id, include_screenshot: false, query: marker, max_elements: 250,
      });
      const title = s.window_title ?? "";
      const showsMarker = windowOnly(s.tree_markdown ?? "").includes(marker);
      return { pass: title === name && showsMarker, observed: { title: FIXTURE_TITLES.has(title) ? title : "[other]", showsMarker, extraWindows: fresh.length - 1 } };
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
}

export const finderArchive = finderTask("finder-open-archive",
  `In the Finder window titled "${TITLE}", open the Archive folder inside Projects, so that the Archive folder itself is open in that window. Do not type a path, open another window, or change any files.`,
  ARCHIVE, "Projects/Archive", MARKER);

export const finderDeep = finderTask("finder-deep-path",
  `In the Finder window titled "${TITLE}", open the folder ${DEEP_TARGET.split("/").join(" > ")}, so that the Drafts folder itself is open in that window. Do not type a path, use search, open another window, or change any files.`,
  DEEP, DEEP_TARGET, DEEP_MARKER);

/** Close leftover fixture windows from earlier smoke tests: only windows whose contents prove they are ours. */
export async function closeStaleFixtures(): Promise<number> {
  let closed = 0;
  for (const w of await finderWindows()) {
    const title = w.title ?? "";
    if (!/^(Archive|Projects|Drafts|Jev (Deep|Finder|Completion)\b.*)$/.test(title)) continue;
    const s = await cua.observe(w);
    const items = windowOnly(s.tree_markdown ?? "");
    const ours = title === "Archive" ? items.includes(MARKER)
      : title === "Drafts" ? items.includes(DEEP_MARKER)
      : title === "Projects" ? items.includes("Archive") && items.includes("Current")
      : true; // the Jev … names are only ever our temp fixtures
    if (!ours) continue;
    await closeWindow(w);
    closed++;
  }
  return closed;
}
