import * as cua from "../src/driver/cua";
import { BrowserSurface } from "../src/surface/browser";
import type { Task } from "./tasks";

const START = "https://en.wikipedia.org/wiki/Calculator";
const GOAL = "https://en.wikipedia.org/wiki/Abacus";
const CHROME = "Google Chrome";
const BUNDLE = "com.google.Chrome";

type WindowEntry = cua.WindowRef & {
  layer: number;
  is_on_screen: boolean;
  z_index?: number | null;
  bounds?: { width: number; height: number };
};
interface Tab { target_id: string; tab_id: string }
interface BrowserRead {
  status: string;
  binding_quality: string;
  mutation_allowed: boolean;
  target_id: string;
  tabs?: { tab_id: string; active?: boolean; url?: string }[];
}
interface PageRead {
  status: string;
  page?: { title?: string; url?: string };
  content_refs?: { role: string; name?: string; visibility?: string }[];
}

function urlIs(url: string | undefined, expected: string) {
  if (!url) return false;
  try {
    const u = new URL(url);
    return `${u.origin}${u.pathname}` === expected;
  } catch { return false; }
}

async function chromeWindows() {
  const { windows } = await cua.call<{ windows: WindowEntry[] }>("list_windows");
  return windows.filter((w) => w.app_name === CHROME && w.layer === 0);
}

async function assertChromeOnly(w: cua.WindowRef) {
  const wins = await chromeWindows();
  const pinned = wins.find((x) => x.pid === w.pid && x.window_id === w.window_id);
  // OpenAI CUA can cause a 66×20 AppKit surface titled “Window” to appear,
  // including on-screen. Ignore only that observed shape in the isolated PID.
  // Never ignore another Chrome PID or a document-sized window.
  const extra = wins.filter((x) => x !== pinned && !(
    x.pid === w.pid && x.title === "Window" && x.bounds?.width === 66 && x.bounds.height === 20
  ));
  if (!pinned?.is_on_screen || extra.length) {
    const metadata = wins.map((x) => ({
      pid: x.pid, id: x.window_id, onScreen: x.is_on_screen, z: x.z_index,
      size: x.bounds && [x.bounds.width, x.bounds.height], titleKind: !x.title ? "empty" : x.title === "Window" ? "Window" : "other",
    }));
    throw new Error(`Chrome fixture guard: expected only the pinned test window; window metadata: ${JSON.stringify(metadata)}. No other window content was read.`);
  }
}

async function browser(w: cua.WindowRef) {
  await assertChromeOnly(w);
  const b = await cua.call<BrowserRead>("get_browser_state", { pid: w.pid, window_id: w.window_id });
  if (b.status !== "ok" || b.binding_quality !== "exact" || !b.mutation_allowed || !b.target_id) {
    throw new Error("Chrome fixture guard: exact, mutable browser binding required.");
  }
  return b;
}

function uniqueTab(b: BrowserRead): Tab | undefined {
  const t = b.tabs?.[0];
  if (b.tabs?.length !== 1 || !t?.active || !t.tab_id) return undefined;
  return { target_id: b.target_id, tab_id: t.tab_id };
}

async function startChrome() {
  const { apps } = await cua.call<{ apps: { bundle_id: string; running: boolean; pid: number }[] }>("list_apps");
  if (apps.some((a) => a.bundle_id === BUNDLE && (a.running || a.pid > 0)) || (await chromeWindows()).length > 0) {
    throw new Error("A Chrome instance is already running. Refusing to risk binding any existing Chrome profile.");
  }
  // Session-owned, signed-out and disposable. It is neither the user's Chrome profile nor their Brave.
  const p = await cua.call<{ prepared_pid?: number }>("browser_prepare", { allow_launch: true, profile: { mode: "isolated_new" } });
  if (!p.prepared_pid) throw new Error("Driver did not return a dedicated Chrome PID.");
  for (let n = 0; n < 30; n++) {
    const wins = await chromeWindows();
    const w = wins[0];
    if (wins.length > 0 && (wins.length !== 1 || w?.pid !== p.prepared_pid)) throw new Error("Unexpected additional Chrome window; refusing to continue.");
    if (w?.is_on_screen) {
      const tab = uniqueTab(await browser(w));
      if (!tab) throw new Error("The dedicated browser did not open with one active tab.");
      return { w, tab };
    }
    await Bun.sleep(250);
  }
  throw new Error("Dedicated Chrome window did not become ready.");
}

const readPage = (tab: Tab) => cua.call<PageRead>("get_browser_state", { ...tab, snapshot_format: "semantic_v2" });
const leadIs = (s: PageRead, title: string) => !!s.content_refs?.some((r) =>
  r.role === "heading" && r.name === title && r.visibility === "in_viewport",
);

async function waitForArticle(tab: Tab, url: string, title: string) {
  for (let n = 0; n < 30; n++) {
    const s = await readPage(tab);
    if (s.status === "ok" && urlIs(s.page?.url, url) && s.page?.title === `${title} - Wikipedia` && leadIs(s, title)) return;
    await Bun.sleep(350);
  }
  throw new Error(`Dedicated Chrome did not reach the visible ${title} article from the top.`);
}

let fixture: Awaited<ReturnType<typeof startChrome>> | undefined;

export const chromeAbacus: Task = {
  id: "chrome-wikipedia-abacus",
  browser: true,
  prompt: "In the already-open dedicated Google Chrome window, start from Wikipedia's Calculator article. Find and follow an Abacus link in that article and leave the Abacus article displayed in the same tab. Do not type or paste the destination URL or open another tab or profile.",
  jevdriveInstructions: "Use the existing dedicated Chrome tab. For jevdrive run_task pass app 'Google Chrome', browser 'mine', window 'Calculator - Wikipedia', no url, and max_steps 45. Here 'mine' means attach to the fixture that is already open, not a personal profile. Do not launch a replacement browser or use another tool.",
  async preflight() {
    const w = await chromeAbacus.reset();
    const product = await BrowserSurface.open("mine", { browser: CHROME, windowTitle: "Calculator - Wikipedia" });
    const s = await product.observe();
    if (product.pid !== w.pid || product.ref().window_id !== w.window_id || !urlIs(s.url, START)) {
      throw new Error("jevdrive did not bind the exact existing dedicated tab; browser arms would not be comparable.");
    }
    console.log(`Chrome fixture: dedicated PID ${w.pid}, window ${w.window_id}, one tab; Cua Driver and jevdrive bound the same page`);
  },
  async reset() {
    fixture ??= await startChrome();
    const { w, tab } = fixture;
    if (!uniqueTab(await browser(w))) throw new Error("Expected only one active tab in dedicated Chrome.");
    // Rebinding mints new IDs even for the same tab. Keep using the original capability.
    await readPage(tab);
    // An intermediate document avoids restoring the former scroll position by reloading the same URL.
    await cua.call("browser_navigate", { ...tab, url: "about:blank" });
    await cua.call("browser_navigate", { ...tab, url: START });
    await waitForArticle(tab, START, "Calculator");
    return w;
  },
  async grade(w) {
    if (!fixture || !uniqueTab(await browser(w))) {
      return { pass: false, observed: { originalTab: false } };
    }
    const s = await readPage(fixture.tab);
    if (s.status !== "ok") throw new Error("No readable final browser state.");
    const url = s.page?.url;
    const isPublicFixture = urlIs(url, START) || urlIs(url, GOAL);
    return {
      pass: urlIs(url, GOAL) && s.page?.title === "Abacus - Wikipedia",
      observed: { originalTab: true, url: isPublicFixture ? url : "[outside fixture]", title: isPublicFixture ? s.page?.title : undefined },
    };
  },
};
