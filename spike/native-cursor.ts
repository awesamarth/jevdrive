import { CuaDriver } from "@trycua/cua-driver";
import { openApp } from "../src/driver/cua";
const d = CuaDriver.connect(undefined);
const mode = process.argv[2] ?? "off";
const S = "jevnat-" + Math.random().toString(36).slice(2, 7);
const call = async (tool: string, args: Record<string, unknown>) => {
  const t = performance.now();
  const r = await d.callTool(tool, JSON.stringify({ session: S, ...args }));
  return { j: JSON.parse(r.structuredJson ?? r.rawJson), ms: Math.round(performance.now() - t), err: r.isError ? r.text.slice(0, 200) : undefined };
};
await call("start_session", {});
if (mode === "off") await call("set_agent_cursor_enabled", { enabled: false });
const w = await openApp("Calculator");
const times: number[] = [];
for (const b of ["All Clear", "4", "Add", "2", "Equals", "All Clear"]) {
  const st = await call("get_window_state", { pid: w.pid, window_id: w.window_id, include_screenshot: false });
  const m = new RegExp(`\\[(\\d+)\\] AXButton \\((?:${b}|Clear)\\)`).exec(st.j.tree_markdown)!;
  const r = await call("run_steps", { pid: w.pid, window_id: w.window_id, steps: [{ tool: "click", args: { pid: w.pid, window_id: w.window_id, element_token: `${st.j.snapshot_id}:${m[1]}` } }], observe: { since: null, timeout_ms: 3000, max_elements: 800 } });
  times.push(r.ms);
}
times.sort((a, b) => a - b);
console.log(mode, "click+observe ms:", times.join(", "), "median", times[3]);
await call("end_session", {});
await d.shutdown();
