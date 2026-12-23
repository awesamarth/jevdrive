import { expect, spyOn, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { acquireAppLock } from "../src/loop/lock";
import { resolveRunOptions, resumeRun, type RunRecord } from "../src/loop/run";
import { BrowserSurface, selectBrowserTab } from "../src/surface/browser";
import { NativeSurface } from "../src/surface/native";
import { batch, readPage } from "../src/page";
import * as cua from "../src/driver/cua";

const scratch = () => mkdtemp(join(tmpdir(), "jevdrive-test-safety-"));

test("browser target selection rejects unproven tabs and URL lookalikes; expired existing tab is never replaced", async () => {
  const correct = { url: "https://example.test/doc", active: true };
  const lookalike = { url: "https://example.test/document", active: null };
  expect(selectBrowserTab([lookalike, correct], correct.url)).toBe(correct);
  expect(selectBrowserTab([lookalike], correct.url)).toBeUndefined();
  expect(selectBrowserTab([lookalike])).toBeUndefined();
  expect(selectBrowserTab([correct, { ...correct }], correct.url)).toBeUndefined();
  expect(selectBrowserTab([correct, { ...correct }])).toBeUndefined();
  const expired = { kind: "browser", browser: "com.google.Chrome", mode: "mine", pid: 42, window_id: 43, title: "Original", url: correct.url } as const;
  await expect(BrowserSurface.reopen(expired)).rejects.toThrow("original browser tab");
  const claim = spyOn({ claim: async (_pid: number) => {} }, "claim");
  await expect(BrowserSurface.reopen({ ...expired, exact_new_tab: true }, claim)).rejects.toThrow("original tab binding expired");
  expect(claim).not.toHaveBeenCalled();

  // Separate page reads mint different refs. Batch must use the fresh ones,
  // refuse a changed page before input and never toggle a correct checkbox.
  const win = { pid: 984321, window_id: 55, app_name: "Google Chrome", layer: 0, is_on_screen: true, title: "Test" };
  const selected = spyOn(BrowserSurface, "selected").mockResolvedValue({
    pageTarget: () => ({ target_id: "browser", tab_id: "tab" }),
  } as BrowserSurface);
  let reads = 0, url = correct.url;
  const checks = [true, false, false, false, false];
  const clicks: number[] = [];
  const driver = spyOn(cua, "call").mockImplementation(async (tool, args): Promise<any> => {
    if (tool === "list_windows") return { windows: [win] };
    if (tool === "get_browser_state") {
      reads++;
      return { status: "ok", page: { url, title: "Test" }, snapshot: {},
        refs: checks.map((checked, i) => ({ name: ["A", "B", "C", "D", "D"][i], role: i === 2 ? "radio" : "checkbox",
          ref: `p${reads}:${i}`, order: i, states: { checked: String(checked) }, actions: ["click"] })) };
    }
    if (tool !== "browser_click" || args?.tab_id !== "tab") throw new Error("unexpected driver call");
    const [snapshot, id] = String(args.ref).split(":");
    if (snapshot !== `p${reads}`) throw new Error("expired ref");
    clicks.push(Number(id));
    checks[Number(id)] = !checks[Number(id)];
    return { effect: "confirmed", route: "dom" }; // what the driver really answers: no status
  });
  try {
    const app = "Chrome";
    const { page_id, controls } = await readPage({ app });
    expect(controls.map(c => c.name)).toEqual(["A", "B", "C", "D", "D"]);
    const actions = controls.filter(c => c.id !== 4).map(({ id }) => ({ id, checked: true }));
    await expect(batch({ app, page_id, actions: [...actions, { id: 99, checked: true }] })).rejects.toThrow("Unknown control");
    url = lookalike.url;
    await expect(batch({ app, page_id, actions })).rejects.toThrow("Page changed");
    expect(clicks).toEqual([]);
    url = correct.url;
    expect(await batch({ app, page_id, actions })).toMatchObject({ status: "done", skipped: [1], sent: [2, 3, 5] });
    expect(clicks).toEqual([1, 2, 4]); // the second "D", not the first
    await expect(batch({ app, page_id, actions })).rejects.toThrow("Page changed");
  } finally { driver.mockRestore(); selected.mockRestore(); }
});

test("resume takes the app lock before input and secret mode never reads or captures the result", async () => {
  const dir = await scratch();
  const oldDir = process.env.JEVDRIVE_RUNS_DIR;
  process.env.JEVDRIVE_RUNS_DIR = dir;
  const runId = `safety-test-${process.pid}-${Date.now()}`;
  const runDir = join(dir, runId);
  const target = { kind: "native", app: "Test App", pid: process.pid, window_id: 1, title: "Test" } as const;
  const marker = "fake-audit-secret-902";
  const events: string[] = [];
  let typed = false;
  let unlock: (() => Promise<void>) | undefined;
  const surface = {
    appName: target.app, kind: target.kind, pid: target.pid, ref: () => target,
    observe: async () => { events.push("observe"); return { snapshotId: "test", title: "Test", text: typed ? marker : "empty", candidates: [] }; },
    type: async (text: string) => { expect(text).toBe(marker); events.push("type"); typed = true; return "field"; },
    screenshot: async () => { events.push("screenshot"); return "unexpected.png"; },
  } as unknown as NativeSurface;
  const reopen = spyOn(NativeSurface, "reopen").mockResolvedValue(surface);
  try {
    await mkdir(runDir);
    const stamp = new Date().toISOString();
    const prior: RunRecord = {
      run_id: runId, run_dir: runDir, model: "test", goal: "input", app: target.app, surface: target,
      status: "handoff", reason: "model_abstained", options: resolveRunOptions({ maxSteps: 3 }),
      history: [], steps: [], top_candidates: [], final_view: ["old view"], screenshot: "old.png",
      totals: { steps: 0, jev_ms: 0, cua_ms: 0, wall_ms: 0, input_tokens: 0, cost_usd: 0 },
      created_at: stamp, updated_at: stamp,
    };
    await Bun.write(join(runDir, "run.json"), JSON.stringify(prior));
    unlock = await acquireAppLock(join(homedir(), ".jevdrive", "locks"), target.pid, "other-test-controller");
    const input = { type: { text: marker, secret: true } };
    const busy = await resumeRun(runId, input);
    expect(busy.error).toContain("busy");
    expect(events).toEqual([]);
    await unlock();
    const handedOff = await resumeRun(runId, input, { maxSteps: undefined });
    expect(handedOff.reason).toBe("secret_entered");
    expect(handedOff.options.maxSteps).toBe(3);
    expect(handedOff.final_view).toBeUndefined();
    expect(handedOff.screenshot).toBeUndefined();
    expect(handedOff.totals.steps).toBe(0);
    expect(events).toEqual(["observe", "type"]);
    expect(await Bun.file(join(runDir, "run.json")).text()).not.toContain(marker);
    await expect(resumeRun(runId)).rejects.toThrow("attempted secret input");
  } finally {
    await unlock?.();
    reopen.mockRestore();
    if (oldDir === undefined) delete process.env.JEVDRIVE_RUNS_DIR;
    else process.env.JEVDRIVE_RUNS_DIR = oldDir;
    await rm(dir, { recursive: true, force: true });
  }
});
