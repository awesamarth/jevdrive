// Compare cua-driver transports: CLI subprocess vs SDK daemon connection. Read-only + Calculator clicks.
import { CuaDriver } from "@trycua/cua-driver";
import { call, openApp } from "../src/driver/cua";

const win = await openApp("com.apple.calculator");
const args = { pid: win.pid, window_id: win.window_id, include_screenshot: false };

const time = async (label: string, n: number, fn: () => Promise<unknown>) => {
  const ms: number[] = [];
  for (let i = 0; i < n; i++) {
    const t = performance.now();
    await fn();
    ms.push(performance.now() - t);
  }
  ms.sort((a, b) => a - b);
  console.log(`${label}: median ${ms[Math.floor(n / 2)]!.toFixed(0)}ms, min ${ms[0]!.toFixed(0)}ms, max ${ms[n - 1]!.toFixed(0)}ms (n=${n})`);
};

let t = performance.now();
const driver = CuaDriver.connect(undefined);
console.log(`connect: ${(performance.now() - t).toFixed(0)}ms, available=${driver.isAvailable()}`);

const first = await driver.callTool("get_window_state", JSON.stringify(args));
const parsed = JSON.parse(first.structuredJson ?? first.rawJson);
console.log("sdk result keys:", Object.keys(first), "| isError:", first.isError, "| snapshot:", parsed.snapshot_id ?? Object.keys(parsed));

await time("CLI get_window_state", 5, () => call("get_window_state", args));
await time("SDK get_window_state", 5, () => driver.callTool("get_window_state", JSON.stringify(args)));

const clickArgs = (s: string) =>
  JSON.stringify({ pid: win.pid, window_id: win.window_id, steps: [{ click: { role: "button", name: "All Clear" } }], observe: { since: null } });
await time("SDK run_steps click+observe", 5, () => driver.callTool("run_steps", clickArgs("")));
await time("CLI run_steps click+observe", 5, () => call("run_steps", JSON.parse(clickArgs(""))));

await driver.shutdown();
