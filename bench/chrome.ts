// Browser tasks in a fresh, signed-out Chrome per sample (Cua isolated profile, never the user's).
// Grading reads only the fixture window's title and address bar.
import * as cua from "../src/driver/cua";
import type { Task } from "./tasks";

const START = "https://en.wikipedia.org/wiki/Calculator";
const GOAL = "https://en.wikipedia.org/wiki/Abacus";
const BUNDLE = "com.google.Chrome";

interface Tab { target_id: string; tab_id: string }
let fixture: { w: cua.WindowRef; tab: Tab } | undefined;

const chromeRunning = async () =>
  (await cua.call<{ apps: { bundle_id: string; running: boolean; pid: number }[] }>("list_apps")).apps
    .some((a) => a.bundle_id === BUNDLE && (a.running || a.pid > 0));

async function startChrome() {
  if (await chromeRunning()) throw new Error("Quit Chrome first: the fixture must be the only Chrome.");
  const p = await cua.call<{ prepared_pid: number }>("browser_prepare", { allow_launch: true, profile: { mode: "isolated_new" } });
  for (let n = 0; n < 40; n++) {
    const { windows } = await cua.call<{ windows: any[] }>("list_windows", { pid: p.prepared_pid });
    const w = windows.find((x) => x.layer === 0 && x.is_on_screen && (x.bounds?.height ?? 0) > 300);
    if (w) {
      const b = await cua.call<{ target_id?: string; tabs?: { tab_id: string }[] }>("get_browser_state", { pid: w.pid, window_id: w.window_id });
      if (b.target_id && b.tabs?.[0]) return { w: w as cua.WindowRef, tab: { target_id: b.target_id, tab_id: b.tabs[0].tab_id } };
    }
    await Bun.sleep(250);
  }
  throw new Error("Fixture Chrome did not open.");
}

async function openAt(url: string, ready: (s: any) => boolean): Promise<cua.WindowRef> {
  fixture ??= await startChrome();
  const { w, tab } = fixture;
  // Cua 0.85 removed browser_navigate and the page snapshot: raw CDP, and the tab's own title and address.
  const lean = !(await cua.listTools()).includes("browser_navigate");
  if (lean) await cua.call("browser_cdp", { ...tab, method: "Page.navigate", params: { url } });
  else await cua.call("browser_navigate", { ...tab, url });
  for (let n = 0; n < 40; n++) {
    const s = lean
      ? { page: (await cua.call<{ tabs?: any[] }>("get_browser_state", { pid: w.pid, window_id: w.window_id })).tabs?.[0] }
      : await cua.call("get_browser_state", { ...tab, snapshot_format: "semantic_v2" });
    if (s.page?.url === url && ready(s)) return w;
    await Bun.sleep(200);
  }
  throw new Error(`Fixture page did not load: ${url}`);
}

/** Title and URL as Chrome shows them (accessibility; independent of any agent's browser binding). */
async function finalPage(w: cua.WindowRef): Promise<{ title?: string; url?: string }> {
  const s = await cua.call<{ window_title?: string; tree_markdown?: string }>("get_window_state", {
    pid: w.pid, window_id: w.window_id, include_screenshot: false, query: "Address and search bar", max_elements: 400,
  });
  const addr = /AXTextField "Address and search bar" = "([^"]*)"/.exec(s.tree_markdown ?? "")?.[1];
  const url = addr && !/^[a-z]+:\/\//i.test(addr) ? (/^(127\.0\.0\.1|localhost)/.test(addr) ? "http://" : "https://") + addr : addr;
  return { title: s.window_title, url };
}

const sameUrl = (a: string | undefined, b: string) => {
  try { const u = new URL(a ?? ""); return `${u.origin}${u.pathname}` === b; } catch { return false; }
};

/** Quit the fixture after each sample, so every sample starts from a fresh browser. */
async function closeChrome(): Promise<void> {
  fixture = undefined;
  await cua.shutdown(); // ending the session that launched the isolated browser quits it
  for (let n = 0; n < 75 && (await chromeRunning()); n++) await Bun.sleep(200);
}

export const chromeAbacus: Task = {
  id: "chrome-wikipedia-abacus",
  browser: true,
  prompt: "In the already-open dedicated Google Chrome window, start from Wikipedia's Calculator article. Find and follow an Abacus link in that article and leave the Abacus article displayed in the same tab. Do not type or paste the destination URL or open another tab or profile.",
  jevdriveInstructions: "Use the existing dedicated Chrome tab. For jevdrive run_task pass app 'Google Chrome', browser 'mine', window 'Calculator - Wikipedia', no url, and max_steps 45. Here 'mine' means attach to the fixture that is already open, not a personal profile. Do not launch a replacement browser or use another tool.",
  reset: () => openAt(START, (s) => s.page?.title === "Calculator - Wikipedia"),
  async grade(w) {
    const s = await finalPage(w);
    return { pass: sameUrl(s.url, GOAL) && s.title === "Abacus - Wikipedia", observed: s };
  },
  cleanup: closeChrome,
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
  reset: () => openAt(atlasUrl("/"), (s) => s.page?.title === "Atlas of Everything"),
  async grade(w) {
    const s = await finalPage(w);
    return { pass: s.url === atlasUrl("/fjord") && s.title === "Fjord", observed: s };
  },
  cleanup: closeChrome,
};

// Multi-hop on long pages: Calculator → Abacus → Slide rule → Logarithm, links mostly off screen.
const LOGARITHM = "https://en.wikipedia.org/wiki/Logarithm";
export const chromeWikiHops: Task = {
  id: "chrome-wikipedia-hops",
  browser: true,
  prompt: "In the already-open dedicated Google Chrome window, start from Wikipedia's Calculator article. Follow its Abacus link; in the Abacus article follow a Slide rule link; in the Slide rule article follow a Logarithm link. Leave the Logarithm article displayed in the same tab. Do not type or paste a URL, use search, or open another tab or profile.",
  jevdriveInstructions: chromeAbacus.jevdriveInstructions,
  reset: () => openAt(START, (s) => s.page?.title === "Calculator - Wikipedia"),
  async grade(w) {
    const s = await finalPage(w);
    return { pass: sameUrl(s.url, LOGARITHM) && s.title === "Logarithm - Wikipedia", observed: s };
  },
  cleanup: closeChrome,
};

// A local three-step order form (no network, nothing is sent): plan → billing → add-ons → review.
// The choices travel in the query string, so the review URL is the whole result.
const STEPS: { path: string; title: string; name: string; type: "radio" | "checkbox"; options: string[]; next: string }[] = [
  { path: "/", title: "Choose a plan", name: "plan", type: "radio", options: ["Starter", "Pro", "Team"], next: "/billing" },
  { path: "/billing", title: "Billing period", name: "billing", type: "radio", options: ["Monthly", "Annual"], next: "/addons" },
  { path: "/addons", title: "Add-ons", name: "addon", type: "checkbox", options: ["Backup", "Priority support", "Analytics"], next: "/review" },
];
let shop: ReturnType<typeof Bun.serve> | undefined;
const shopUrl = (path: string) => {
  shop ??= Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(req) {
    const u = new URL(req.url);
    const keep = [...u.searchParams].map(([k, v]) => `<input type="hidden" name="${k}" value="${v}">`).join("");
    const step = STEPS.find((s) => s.path === u.pathname);
    const html = step
      ? `<h1>${step.title}</h1><form action="${step.next}">${keep}<fieldset><legend>${step.title}</legend>` +
        step.options.map((o) => `<label><input type="${step.type}" name="${step.name}" value="${o.toLowerCase().replace(/ /g, "-")}"${step.type === "radio" ? " required" : ""}> ${o}</label><br>`).join("") +
        `</fieldset><button type="submit">Continue</button></form>`
      : u.pathname === "/review"
        ? `<h1>Review your order</h1><p>Plan: ${u.searchParams.get("plan")}</p><p>Billing: ${u.searchParams.get("billing")}</p><p>Add-ons: ${u.searchParams.getAll("addon").join(", ") || "none"}</p>`
        : `<h1>Not found</h1>`;
    const title = step?.title ?? (u.pathname === "/review" ? "Review your order" : "Not found");
    return new Response(`<!doctype html><title>${title}</title><body style="font: 20px sans-serif">${html}</body>`, { headers: { "Content-Type": "text/html" } });
  } });
  return new URL(path, shop.url).href;
};

export const chromeOrderForm: Task = {
  id: "chrome-order-form",
  browser: true,
  prompt: "In the already-open dedicated Google Chrome window, set up an order on this site: choose the Pro plan, Annual billing, and only the Backup add-on, continuing through each step until the review page is displayed. Leave the review page displayed in the same tab. Do not type a URL or open another tab.",
  jevdriveInstructions: "Use the existing dedicated Chrome tab. For jevdrive run_task pass app 'Google Chrome', browser 'mine', window 'Choose a plan', and no url. Here 'mine' means attach to the fixture that is already open, not a personal profile. Do not launch a replacement browser or use another tool.",
  reset: () => openAt(shopUrl("/"), (s) => s.page?.title === "Choose a plan"),
  async grade(w) {
    const s = await finalPage(w);
    let ok = false;
    try {
      const u = new URL(s.url ?? "");
      ok = u.origin + u.pathname === shopUrl("/review") && u.searchParams.get("plan") === "pro" && u.searchParams.get("billing") === "annual" &&
        u.searchParams.getAll("addon").join(",") === "backup";
    } catch {}
    return { pass: ok && s.title === "Review your order", observed: s };
  },
  cleanup: closeChrome,
};

/** Start page and end check per task, for a harness that brings its own browser (internal/cua-bench/ab085b.ts). */
export const fixtureChecks: Record<string, { start: () => string; done: (url: string, title: string) => boolean }> = {
  "chrome-wikipedia-abacus": { start: () => START, done: (u, t) => sameUrl(u, GOAL) && t === "Abacus - Wikipedia" },
  "chrome-explore-fjord": { start: () => atlasUrl("/"), done: (u, t) => u === atlasUrl("/fjord") && t === "Fjord" },
  "chrome-order-form": { start: () => shopUrl("/"), done: (u, t) => {
    const x = new URL(u);
    return x.origin + x.pathname === shopUrl("/review") && t === "Review your order" && x.searchParams.get("plan") === "pro" &&
      x.searchParams.get("billing") === "annual" && x.searchParams.getAll("addon").join(",") === "backup";
  } },
  "chrome-wikipedia-hops": { start: () => START, done: (u, t) => sameUrl(u, LOGARITHM) && t === "Logarithm - Wikipedia" },
};
