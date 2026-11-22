// Spike: Cua's typed browser route with a driver-owned isolated Chrome profile.
// prepare → bind → navigate → semantic_v2 snapshot; print the shape and size of what comes back.
import { CuaDriver } from "@trycua/cua-driver";

const d = CuaDriver.connect(undefined);
const S = "jevspike";
const call = async (tool: string, args: Record<string, unknown>) => {
  const t = performance.now();
  const r = await d.callTool(tool, JSON.stringify({ session: S, ...args }));
  const ms = Math.round(performance.now() - t);
  let j: any;
  try { j = JSON.parse(r.structuredJson ?? r.rawJson); } catch { j = { text: r.text }; }
  console.log(`\n## ${tool} ${ms}ms isError=${r.isError} ${r.errorCode ?? ""}`);
  return { j, r, ms };
};
const show = (v: unknown, n = 1500) => console.log(JSON.stringify(v, null, 1).slice(0, n));

const prep = await call("browser_prepare", { allow_launch: true, profile: { mode: "isolated_new" } });
show(prep.j, 1200);
const pid = prep.j.prepared_pid ?? prep.j.pid;
await Bun.sleep(1500);
const wins = await call("list_windows", { pid });
const win = wins.j.windows.filter((w: any) => w.layer === 0).sort((a: any, b: any) => (b.z_index ?? -1) - (a.z_index ?? -1))[0];
console.log("window", win?.window_id, win?.title);

const bind = await call("get_browser_state", { pid, window_id: win.window_id });
show(bind.j, 1500);
const target = bind.j.target_id;
const tab = (bind.j.tabs ?? []).find((t: any) => t.active)?.tab_id ?? bind.j.tabs?.[0]?.tab_id;

await call("browser_navigate", { target_id: target, tab_id: tab, url: "https://en.wikipedia.org/wiki/Calculator" });
await Bun.sleep(1500);
const snap = await call("get_browser_state", { target_id: target, tab_id: tab, snapshot_format: "semantic_v2" });
const s = snap.j;
console.log("top-level keys:", Object.keys(s));
console.log("snapshot keys:", s.snapshot && Object.keys(s.snapshot), "complete:", s.snapshot?.complete, "omitted:", JSON.stringify(s.snapshot?.omitted)?.slice(0, 200));
console.log("outline chars:", JSON.stringify(s.outline ?? s.snapshot?.outline ?? "").length, "refs:", (s.refs ?? s.snapshot?.refs ?? []).length);
console.log("--- outline head ---");
console.log(String(s.outline ?? s.snapshot?.outline ?? "").slice(0, 2500));
console.log("--- first refs ---");
show((s.refs ?? s.snapshot?.refs ?? []).slice(0, 4), 1500);
await Bun.write("/tmp/jevspike/browser-snap.json", JSON.stringify(s, null, 1));
await Bun.write("/tmp/jevspike/browser-ids.json", JSON.stringify({ pid, window_id: win.window_id, target, tab }));
await d.shutdown();
