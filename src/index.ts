// Library entry point, for agent frameworks that call jevdrive in-process instead of over MCP or the CLI.
//
//   import { runTask, resume } from "jevdrive";
//   const result = await runTask({ goal: "The Bluetooth page is open in System Settings", app: "System Settings" });
//   // result.status: "done" | "unverified" | "handoff" | "stopped" | "error"
//   await close(); // ends the Cua session (closes isolated browsers this process opened)
//
// Results are the same JSON the MCP tools return. Needs the Cua Driver daemon and a TypeSafe key
// (`jevdrive setup`, or TYPESAFE_API_KEY).
import { loadKeyIntoEnv } from "./config";
import { listRuns, loadRun, requestStop, resumeRun, startRun, summarize, type StartInput, type TypeInput } from "./loop/run";
import { shutdown } from "./driver/cua";

export type { RunInput, RunOptions, RunRecord, RunStatus, StartInput, StopReason, TypeInput } from "./loop/run";
export type { SuccessCondition } from "./loop/success";
export { batch, readPage, type BatchInput, type ReadPageInput } from "./page";

export type TaskResult = ReturnType<typeof summarize>;

let keyLoaded = false;
const ready = () => {
  if (!keyLoaded) loadKeyIntoEnv();
  keyLoaded = true;
};

/** Do one GUI task. Same arguments as the MCP `run_task` tool (with `options.maxSteps` for max_steps). */
export async function runTask(input: StartInput): Promise<TaskResult> {
  ready();
  return summarize(await startRun(input));
}

/** Several independent tasks at the same time, each in its own app or browser tab. One result per task, in order. */
export async function runTasks(inputs: StartInput[]): Promise<(TaskResult | { error: string })[]> {
  ready();
  return Promise.all(inputs.map((i) => startRun(i).then(summarize, (e) => ({ error: e instanceof Error ? e.message : String(e) }))));
}

/** Continue a handoff, or correct an unverified stop with guidance. */
export async function resume(runId: string, opts: { guidance?: string; type?: TypeInput; maxSteps?: number } = {}): Promise<TaskResult> {
  ready();
  return summarize(await resumeRun(runId, { guidance: opts.guidance, type: opts.type }, { maxSteps: opts.maxSteps }));
}

export async function status(runId: string): Promise<TaskResult> {
  return summarize(await loadRun(runId));
}

export { listRuns, requestStop as stop };

/** End the Cua session. Call before your process exits, or isolated browsers it opened stay open. */
export const close = shutdown;
