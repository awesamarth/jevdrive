import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import * as cua from "../src/driver/cua";
import { parseTree } from "../src/candidates/tree";
import { BrowserSurface } from "../src/surface/browser";
import { place, type Task } from "./tasks";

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
  refs?: { role: string; name?: string }[];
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

// Ignore only observed auxiliary/zero-size startup surfaces in the isolated PID.
// Any other process or document-sized window still fails the guard.
const isAuxiliary = (x: WindowEntry, pid: number) => x.pid === pid && (
  (x.title === "Window" && x.bounds?.width === 66 && x.bounds.height === 20) ||
  (!x.is_on_screen && x.z_index == null && !x.title) // off-screen untitled surfaces (tooltips, startup shells)
);
const windowMetadata = (wins: WindowEntry[]) => JSON.stringify(wins.map((x) => ({
  pid: x.pid, id: x.window_id, onScreen: x.is_on_screen, z: x.z_index,
  size: x.bounds && [x.bounds.width, x.bounds.height], titleKind: !x.title ? "empty" : x.title === "Window" ? "Window" : "other",
})));

async function assertChromeOnly(w: cua.WindowRef) {
  const wins = (await chromeWindows()).filter((x) => !isAuxiliary(x, w.pid));
  const pinned = wins[0];
  if (wins.length !== 1 || !pinned?.is_on_screen || pinned.pid !== w.pid || pinned.window_id !== w.window_id) {
    throw new Error(`Chrome fixture guard: expected only the pinned test window; window metadata: ${windowMetadata(wins)}. No other window content was read.`);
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
  // A named profile is killed when the session ends, so Chrome would show a "Restore pages?" bubble
  // (an extra window) on the next launch; mark the last exit normal first.
  if (process.env.BENCH_CHROME_PROFILE) {
    const prefs = join(homedir(), "Library/Application Support/CuaDriver/BrowserProfiles", process.env.BENCH_CHROME_PROFILE, "Default/Preferences");
    if (existsSync(prefs)) {
      const p = JSON.parse(readFileSync(prefs, "utf8"));
      p.profile = { ...p.profile, exit_type: "Normal", exited_cleanly: true };
      writeFileSync(prefs, JSON.stringify(p));
    }
  }
  const p = await cua.call<{ prepared_pid?: number }>("browser_prepare", { allow_launch: true, profile: process.env.BENCH_CHROME_PROFILE ? { mode: "isolated_named", name: process.env.BENCH_CHROME_PROFILE } : { mode: "isolated_new" } });
  if (!p.prepared_pid) throw new Error("Driver did not return a dedicated Chrome PID.");
  for (let n = 0; n < 30; n++) {
    const wins = (await chromeWindows()).filter((x) => !isAuxiliary(x, p.prepared_pid!));
    const w = wins[0];
    if (wins.length > 0 && (wins.length !== 1 || w?.pid !== p.prepared_pid)) {
      throw new Error(`Unexpected additional Chrome window; metadata: ${windowMetadata(wins)}. Refusing to continue.`);
    }
    if (w?.is_on_screen) {
      // A just-opened window can report its tab before it is marked active; keep polling.
      const tab = uniqueTab(await browser(w));
      if (tab) { await place(w); return { w, tab }; }
      if (n === 29) throw new Error("The dedicated browser did not open with one active tab.");
    }
    await Bun.sleep(250);
  }
  throw new Error("Dedicated Chrome window did not become ready.");
}

const readPage = (tab: Tab) => cua.call<PageRead>("get_browser_state", { ...tab, snapshot_format: "semantic_v2" });

/** Check the native tab strip without asking Cua to mint another mutable browser binding. */
async function oneNativeTab(w: cua.WindowRef) {
  await assertChromeOnly(w);
  const s = await cua.observe(w);
  const rows = parseTree(s.tree_markdown ?? "");
  if (!rows.some((r) => r.role === "AXPopUpButton" && r.title === "Tab search") ||
    !rows.some((r) => r.role === "AXButton" && r.title === "New tab")) {
    throw new Error("Dedicated Chrome tab strip was not observed.");
  }
  return rows.filter((r) => r.role === "AXRadioButton" && r.ancestors.includes("Tab search")).length === 1;
}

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

// Grade through accessibility (window title + address bar), not CDP: an arm's browser_prepare or
// end_session can invalidate or demote the harness's browser binding.
async function finalPage(w: cua.WindowRef): Promise<{ title?: string; url?: string }> {
  const s = await cua.call<{ window_title?: string; tree_markdown?: string }>("get_window_state", { pid: w.pid, window_id: w.window_id, include_screenshot: false, query: "Address and search bar", max_elements: 400 });
  const addr = /AXTextField "Address and search bar" = "([^"]*)"/.exec(s.tree_markdown ?? "")?.[1];
  const url = addr && !/^[a-z]+:\/\//i.test(addr) ? (addr.startsWith("127.0.0.1") || addr.startsWith("localhost") ? "http://" : "https://") + addr : addr;
  return { title: s.window_title, url };
}

// A fresh fixture Chrome per sample: an arm ending its own Cua session can close or detach a shared one.
async function closeChrome(): Promise<void> {
  fixture = undefined;
  await cua.shutdown(); // ends the session that launched the isolated browser, which quits it
  for (let n = 0; n < 75; n++) {
    const { apps } = await cua.call<{ apps: { bundle_id: string; running: boolean; pid: number }[] }>("list_apps");
    if (!apps.some((a) => a.bundle_id === BUNDLE && (a.running || a.pid > 0))) return;
    await Bun.sleep(200);
  }
  throw new Error("Fixture Chrome did not exit after the sample.");
}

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
    if (!(await oneNativeTab(w))) throw new Error("Expected only one tab in dedicated Chrome.");
    // The retained tab capability must still be readable; don't silently bind a replacement.
    await readPage(tab);
    // An intermediate document avoids restoring the former scroll position by reloading the same URL.
    await cua.call("browser_navigate", { ...tab, url: "about:blank" });
    await cua.call("browser_navigate", { ...tab, url: START });
    await waitForArticle(tab, START, "Calculator");
    return w;
  },
  cleanup: closeChrome,
  async grade(w) {
    if (!fixture || !(await oneNativeTab(w))) {
      return { pass: false, observed: { originalTab: false } };
    }
    const s = await finalPage(w);
    const url = s.url;
    const isPublicFixture = urlIs(url, START) || urlIs(url, GOAL);
    return {
      pass: urlIs(url, GOAL) && s.title === "Abacus - Wikipedia",
      observed: { originalTab: true, url: isPublicFixture ? url : "[outside fixture]", title: isPublicFixture ? s.title : undefined },
    };
  },
};

// Link exploration on a small local site (no network): home → Geography → Europe → Norway →
// Coastal landforms → Fjord, five pages of 4–5 links each. The agent must find the path itself.
const ATLAS: Record<string, { title: string; links: [string, string][] }> = {
  "/": { title: "Atlas of Everything", links: [["History", "/history"], ["Science", "/science"], ["Geography", "/geography"], ["Arts", "/arts"], ["Sports", "/sports"]] },
  "/geography": { title: "Geography", links: [["Africa", "/africa"], ["Asia", "/asia"], ["Europe", "/europe"], ["Oceans", "/oceans"], ["South America", "/south-america"]] },
  "/europe": { title: "Europe", links: [["France", "/france"], ["Italy", "/italy"], ["Norway", "/norway"], ["Poland", "/poland"], ["Spain", "/spain"]] },
  "/norway": { title: "Norway", links: [["Cities", "/norway-cities"], ["Coastal landforms", "/norway-coast"], ["Cuisine", "/norway-food"], ["Language", "/norway-language"]] },
  "/norway-coast": { title: "Coastal landforms of Norway", links: [["Beaches", "/beaches"], ["Cliffs", "/cliffs"], ["Fjord", "/fjord"], ["Islands", "/islands"], ["Skerries", "/skerries"]] },
  "/fjord": { title: "Fjord", links: [["Back to the atlas", "/"]] },
};
let atlas: ReturnType<typeof Bun.serve> | undefined;
const atlasUrl = (path: string) => {
  atlas ??= Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(req) {
    const p = new URL(req.url).pathname;
    const page = ATLAS[p] ?? { title: p.slice(1).replace(/-/g, " ") || "Page", links: [["Back to the atlas", "/"]] as [string, string][] };
    const body = `<h1>${page.title}</h1>` + (p === "/fjord" ? "<p>A fjord is a long, narrow inlet with steep sides, created by a glacier.</p>" : "") +
      `<ul>${page.links.map(([t, h]) => `<li><a href="${h}">${t}</a></li>`).join("")}</ul>`;
    return new Response(`<!doctype html><title>${page.title}</title><body style="font: 20px sans-serif">${body}</body>`, { headers: { "Content-Type": "text/html" } });
  } });
  return new URL(path, atlas.url).href;
};

export const chromeExplore: Task = {
  id: "chrome-explore-fjord",
  browser: true,
  prompt: "In the already-open dedicated Google Chrome window, find this site's page about the Fjord by following its links from the home page, and leave that page displayed in the same tab. Do not type a URL or open another tab.",
  jevdriveInstructions: "Use the existing dedicated Chrome tab. For jevdrive run_task pass app 'Google Chrome', browser 'mine', window 'Atlas of Everything', and no url. Here 'mine' means attach to the fixture that is already open, not a personal profile. Do not launch a replacement browser or use another tool.",
  async preflight() {
    const w = await chromeExplore.reset();
    const product = await BrowserSurface.open("mine", { browser: CHROME, windowTitle: "Atlas of Everything" });
    const s = await product.observe();
    if (product.pid !== w.pid || product.ref().window_id !== w.window_id || s.url !== atlasUrl("/")) {
      throw new Error("jevdrive did not bind the exact existing dedicated tab; browser arms would not be comparable.");
    }
    console.log(`Chrome fixture: dedicated PID ${w.pid}, window ${w.window_id}, one tab at the local atlas`);
  },
  async reset() {
    fixture ??= await startChrome();
    const { w, tab } = fixture;
    if (!(await oneNativeTab(w))) throw new Error("Expected only one tab in dedicated Chrome.");
    await readPage(tab);
    const start = atlasUrl("/");
    await cua.call("browser_navigate", { ...tab, url: "about:blank" });
    await cua.call("browser_navigate", { ...tab, url: start });
    for (let n = 0; n < 40; n++) {
      const s = await readPage(tab);
      if (s.status === "ok" && s.page?.url === start && s.page.title === "Atlas of Everything" && s.refs?.some((r) => r.role === "link" && r.name === "Geography")) return w;
      await Bun.sleep(150);
    }
    throw new Error("Dedicated Chrome did not show the atlas home page.");
  },
  cleanup: closeChrome,
  async grade(w) {
    if (!fixture || !(await oneNativeTab(w))) return { pass: false, observed: { originalTab: false } };
    const s = await finalPage(w);
    const onSite = !!s.url?.startsWith(atlasUrl("/"));
    return {
      pass: s.url === atlasUrl("/fjord") && s.title === "Fjord",
      observed: { originalTab: true, url: onSite ? s.url : "[outside fixture]", title: onSite ? s.title : undefined },
    };
  },
};
