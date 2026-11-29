// Browser regression + timing, in a fresh isolated Chrome per case (never the user's browser).
//   bun spike/browser-regress.ts [case...]       cases: abacus atlas local mdn
// JEVDRIVE_BROWSER_SNAPSHOT=semantic runs the old semantic_v2 snapshots for an A/B.
import { runTask, close } from "../src/index";

const ATLAS: Record<string, [string, string][]> = {
  "/": [["History", "/history"], ["Science", "/science"], ["Geography", "/geography"], ["Arts", "/arts"], ["Sports", "/sports"]],
  "/geography": [["Africa", "/africa"], ["Asia", "/asia"], ["Europe", "/europe"], ["Oceans", "/oceans"], ["South America", "/south-america"]],
  "/europe": [["France", "/france"], ["Italy", "/italy"], ["Norway", "/norway"], ["Poland", "/poland"], ["Spain", "/spain"]],
  "/norway": [["Cities", "/norway-cities"], ["Coastal landforms", "/norway-coast"], ["Cuisine", "/norway-food"], ["Language", "/norway-language"]],
  "/norway-coast": [["Beaches", "/beaches"], ["Cliffs", "/cliffs"], ["Fjord", "/fjord"], ["Islands", "/islands"], ["Skerries", "/skerries"]],
};
const TITLES: Record<string, string> = { "/": "Atlas of Everything", "/norway-coast": "Coastal landforms of Norway" };
const site = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(req) {
  const p = new URL(req.url).pathname;
  if (p === "/local") return html("Herbarium", `<h1>Herbarium</h1><p>Specimens.</p><a href="/guide">Open Field Guide</a>`);
  if (p === "/guide") return html("Field Guide", `<h1>Field Guide Ready</h1>`);
  const title = TITLES[p] ?? (p.slice(1).replace(/-/g, " ").replace(/^./, (c) => c.toUpperCase()) || "Page");
  const links = ATLAS[p] ?? [["Back to the atlas", "/"]];
  return html(title, `<h1>${title}</h1><ul>${links.map(([t, h]) => `<li><a href="${h}">${t}</a></li>`).join("")}</ul>`);
} });
function html(title: string, body: string) {
  return new Response(`<!doctype html><title>${title}</title><body style="font: 20px sans-serif">${body}</body>`, { headers: { "Content-Type": "text/html" } });
}
const u = (p: string) => new URL(p, site.url).href;

const CASES: Record<string, Parameters<typeof runTask>[0]> = {
  abacus: { url: "https://en.wikipedia.org/wiki/Calculator", goal: "Find and follow an Abacus link in the Calculator article and leave the Abacus article displayed.", success: { url_is: "https://en.wikipedia.org/wiki/Abacus" } },
  atlas: { url: u("/"), goal: "Find this site's page about the Fjord by following its links from the home page, and leave that page displayed.", success: { url_is: u("/fjord") } },
  local: { url: u("/local"), goal: "Follow the Open Field Guide link and leave the guide page open.", success: { url_is: u("/guide") } },
  mdn: { url: "https://developer.mozilla.org/en-US/", goal: "The MDN reference page for AbortController is open.", inputs: [{ text: "AbortController", submit: true }], success: { url_is: "https://developer.mozilla.org/en-US/docs/Web/API/AbortController" } },
};

const picked = process.argv.slice(2).length ? process.argv.slice(2) : Object.keys(CASES);
try {
  for (const name of picked) {
    const t = performance.now();
    const r: any = await runTask({ ...CASES[name]!, options: { maxSteps: 12 } });
    await close(); // fresh browser per case
    const steps = r.totals?.steps;
    console.log(JSON.stringify({ case: name, mode: process.env.JEVDRIVE_BROWSER_SNAPSHOT ?? "ax", status: r.status, reason: r.reason, steps, inner_ms: r.totals?.wall_ms, cua_ms: Math.round(r.totals?.cua_ms ?? 0), jev_ms: Math.round(r.totals?.jev_ms ?? 0), total_ms: Math.round(performance.now() - t), usd: r.totals?.cost_usd?.toFixed(6), path: r.steps_taken?.map((s: string) => s.slice(0, 60)) }));
  }
} finally {
  site.stop(true);
  await close();
}
