// Spike: scroll a page with browser_pointer and watch which refs are in view; then click a ref.
import { CuaDriver } from "@trycua/cua-driver";
const d = CuaDriver.connect(undefined);
const S = "jevspike2";
const call = async (tool: string, args: Record<string, unknown>) => {
  const t = performance.now();
  const r = await d.callTool(tool, JSON.stringify({ session: S, ...args }));
  let j: any; try { j = JSON.parse(r.structuredJson ?? r.rawJson); } catch { j = { text: r.text }; }
  return { j, ms: Math.round(performance.now() - t), err: r.isError ? `${r.errorCode} ${r.text.slice(0, 300)}` : undefined };
};
const prep = await call("browser_prepare", { allow_launch: true, profile: { mode: "isolated_new" } });
const pid = prep.j.prepared_pid;
await Bun.sleep(1500);
const wins = await call("list_windows", { pid });
const win = wins.j.windows.filter((w: any) => w.layer === 0)[0];
const bind = await call("get_browser_state", { pid, window_id: win.window_id });
const T = { target_id: bind.j.target_id, tab_id: bind.j.tabs[0].tab_id };
await call("browser_navigate", { ...T, url: "https://en.wikipedia.org/wiki/Calculator" });
await Bun.sleep(1500);

const snap = async () => {
  const s = await call("get_browser_state", { ...T, snapshot_format: "semantic_v2" });
  const clickable = s.j.refs.filter((r: any) => r.actions.includes("click") && r.name);
  return { s, clickable, sig: clickable.map((r: any) => r.name).join("|") };
};
let cur = await snap();
console.log(`snapshot ${cur.s.ms}ms: ${cur.clickable.length} clickable named refs, abacus=${cur.clickable.some((r: any) => /abacus/i.test(r.name))}, vis=${[...new Set(cur.s.j.refs.map((r: any) => r.visibility))]}`);
for (let i = 1; i <= 25; i++) {
  const sc = await call("browser_pointer", { ...T, action: "scroll", x: 600, y: 400, delta_y: 700 });
  if (sc.err) { console.log("scroll error:", sc.err); break; }
  const next = await snap();
  const ab = next.clickable.find((r: any) => /^abacus$/i.test(r.name));
  console.log(`scroll ${i}: ${sc.ms}ms + snap ${next.s.ms}ms, ${next.clickable.length} refs, changed=${next.sig !== cur.sig}, abacus=${ab ? ab.ref + " " + ab.visibility : "no"}, chars=${JSON.stringify(next.s.j.outline).length}`);
  if (ab) {
    const c = await call("browser_click", { ...T, ref: ab.ref });
    await Bun.sleep(1200);
    const after = await call("get_browser_state", { ...T, snapshot_format: "semantic_v2" });
    console.log(`click ${c.ms}ms err=${c.err ?? "none"} → page: ${after.j.page?.title}`);
    break;
  }
  if (next.sig === cur.sig) { console.log("no change after scroll (end of page?)"); }
  cur = next;
}
// bottom-of-page behaviour
await call("browser_navigate", { ...T, url: "https://example.com" });
await Bun.sleep(1000);
let a = await snap();
for (let i = 1; i <= 2; i++) {
  const sc = await call("browser_pointer", { ...T, action: "scroll", x: 400, y: 300, delta_y: 700 });
  const b = await snap();
  console.log(`example.com scroll ${i}: err=${sc.err ?? "none"} result=${JSON.stringify(sc.j).slice(0, 300)} changed=${a.sig !== b.sig}`);
  a = b;
}
await call("end_session", {});
await d.shutdown();
