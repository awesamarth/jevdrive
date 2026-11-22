import { CuaDriver } from "@trycua/cua-driver";
const d = CuaDriver.connect(undefined);
const S = "jevcur-" + Math.random().toString(36).slice(2, 7);
const call = async (tool: string, args: Record<string, unknown>) => {
  const t = performance.now();
  const r = await d.callTool(tool, JSON.stringify({ session: S, ...args }));
  let j: any; try { j = JSON.parse(r.structuredJson ?? r.rawJson); } catch { j = { text: r.text }; }
  return { j, ms: Math.round(performance.now() - t), err: r.isError ? `${r.errorCode} ${r.text.slice(0, 200)}` : undefined };
};
const mode = process.argv[2] ?? "off";
if (mode === "off") console.log("cursor off:", (await call("set_agent_cursor_enabled", { enabled: false })).err ?? "ok");
const prep = await call("browser_prepare", { allow_launch: true, profile: { mode: "isolated_new" } });
await Bun.sleep(1500);
const win = (await call("list_windows", { pid: prep.j.prepared_pid })).j.windows.filter((w: any) => w.layer === 0)[0];
const bind = await call("get_browser_state", { pid: prep.j.prepared_pid, window_id: win.window_id });
const T = { target_id: bind.j.target_id, tab_id: bind.j.tabs[0].tab_id };
await call("browser_navigate", { ...T, url: "https://en.wikipedia.org/wiki/Calculator" });
await Bun.sleep(1500);
const times: string[] = [];
for (let i = 0; i < 3; i++) times.push("scroll " + (await call("browser_pointer", { ...T, action: "scroll", x: 600, y: 400, delta_y: 500 })).ms + "ms");
const s = await call("get_browser_state", { ...T, snapshot_format: "semantic_v2" });
const link = s.j.refs.find((r: any) => r.role === "link" && r.visibility === "in_viewport" && r.name && !/^\[/.test(r.name));
const c = await call("browser_click", { ...T, ref: link.ref });
times.push(`click "${link.name}" ${c.ms}ms ${c.err ?? ""}`);
console.log(mode, times.join(" | "));
await call("end_session", {});
await d.shutdown();
