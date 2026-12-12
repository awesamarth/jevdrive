import { expect, spyOn, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { acquireAppLock } from "../src/loop/lock";
import { resolveRunOptions, resumeRun, type RunRecord } from "../src/loop/run";
import { BrowserSurface, selectBrowserTab } from "../src/surface/browser";
import { NativeSurface } from "../src/surface/native";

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
