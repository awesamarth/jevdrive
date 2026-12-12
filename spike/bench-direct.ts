// A benchmark task straight through jevdrive (no Codex), with the benchmark's own reset, grading and cleanup.
// Checks a task's harness and jevdrive's own time on it.
//   bun spike/bench-direct.ts <task id ...> [--n 3]
import { runTask, close } from "../src/index";
import * as cua from "../src/driver/cua";
import { tasks } from "../bench/tasks";

const args = process.argv.slice(2);
const n = Number(args[args.indexOf("--n") + 1] || 1) || 1;
const ids = args.filter((a, i) => !a.startsWith("--") && args[i - 1] !== "--n");
try {
  for (const task of tasks.filter((t) => ids.includes(t.id))) {
    for (let i = 0; i < n; i++) {
      const w = await task.reset();
      const before = await task.grade(w);
      if (before.pass) throw new Error(`${task.id}: passes before the run`);
      // Same arguments the benchmark tells the jevdrive arm to pass.
      const window = /window '([^']+)'/.exec(task.jevdriveInstructions ?? "")?.[1];
      const t = performance.now();
      const r: any = task.browser
        ? await runTask({ app: "Google Chrome", browser: "mine", window, goal: task.prompt, options: { maxSteps: 45 } })
        : await runTask({ app: w.app_name ?? (task.id.startsWith("finder") ? "Finder" : "Calculator"), window: w.title, goal: task.prompt });
      const ms = Math.round(performance.now() - t);
      const g = await task.grade(w);
      await close();
      await task.cleanup?.(w);
      console.log(JSON.stringify({ task: task.id, pass: g.pass, status: r.status, reason: r.reason, steps: r.totals?.steps, total_ms: ms, cua_ms: Math.round(r.totals?.cua_ms ?? 0), jev_ms: Math.round(r.totals?.jev_ms ?? 0), history: r.steps_taken?.length, observed: g.observed }));
    }
  }
} catch (e) {
  console.error(e);
  process.exitCode = 1;
} finally {
  await close();
  await cua.shutdown();
  process.exit(process.exitCode ?? 0); // the local fixture sites keep a server open
}
