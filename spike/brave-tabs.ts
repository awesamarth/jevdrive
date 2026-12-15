// Test hygiene for the user's Brave: list its tabs (AX tab strip), and close the selected tab only if the
// page it shows matches --close <regex> (checked on the window's AXWebArea URL right before Cmd+W).
//   bun spike/brave-tabs.ts [--close <regex>] [--max 10]
import { parseArgs } from "node:util";
import * as cua from "../src/driver/cua";
const { values } = parseArgs({ options: { close: { type: "string" }, app: { type: "string" } } });
const name = values.app ?? "Brave Browser";
const { apps } = await cua.call("list_apps");
const pid = apps.find((a: any) => a.running && a.name === name)?.pid;
if (!pid) { console.log(`${name} is not running`); process.exit(0); }
const { windows } = await cua.call("list_windows", { pid });
for (const w of windows.filter((w: any) => w.layer === 0)) {
  await cua.call("browser_prepare", { pid, window_id: w.window_id, strategy: { kind: "existing_profile" } }).catch(() => {});
  const b = await cua.call("get_browser_state", { pid, window_id: w.window_id }).catch(() => ({}));
  console.log(`window ${w.window_id}: ${(b.tabs ?? []).length} tabs${(b.tabs ?? []).length ? ":\n  " + b.tabs.map((t: any) => `${t.active ? "*" : " "} ${String(t.url).slice(0, 90)}`).join("\n  ") : ""}`);
  for (let round = 0; round < 15; round++) {
    const st = await cua.call("get_window_state", { pid, window_id: w.window_id, tree_format: "elements", max_elements: 400, include_screenshot: false });
    const web = (st.elements ?? []).find((e: any) => e.role === "AXWebArea" && e.in_web_content);
    if (round === 0) console.log(`  showing ${web?.url}`);
    if (!values.close || !web?.url || !new RegExp(values.close).test(web.url)) break;
    await cua.call("hotkey", { pid, window_id: w.window_id, keys: ["cmd", "w"] });
    console.log(`closed ${web.url}`);
    await new Promise((r) => setTimeout(r, 400));
  }
}
await cua.shutdown();
