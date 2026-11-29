// Native regression + timing with the benchmark's own reset and grading (no Codex).
//   bun spike/native-regress.ts [calculator-add|finder-open-archive ...] [--n 3]
import { runTask, close } from "../src/index";
import * as cua from "../src/driver/cua";
import { tasks } from "../bench/tasks";

const args = process.argv.slice(2);
const n = Number(args[args.indexOf("--n") + 1] || 1) || 1;
const ids = args.filter((a, i) => !a.startsWith("--") && args[i - 1] !== "--n");
const picked = tasks.filter((t) => !t.browser && (ids.length === 0 || ids.includes(t.id)));
try {
  for (const task of picked) {
    for (let i = 0; i < n; i++) {
      const w = await task.reset();
      const t = performance.now();
      const r: any = await runTask({ app: w.app_name ?? (task.id.startsWith("finder") ? "Finder" : "Calculator"), window: w.title, goal: task.prompt });
      const ms = Math.round(performance.now() - t);
      const g = await task.grade(w);
      await task.cleanup?.(w);
      console.log(JSON.stringify({ task: task.id, pass: g.pass, status: r.status, reason: r.reason, steps: r.totals?.steps, inner_ms: r.totals?.wall_ms, cua_ms: Math.round(r.totals?.cua_ms ?? 0), jev_ms: Math.round(r.totals?.jev_ms ?? 0), total_ms: ms, observed: g.observed }));
    }
  }
} finally {
  await close();
  await cua.shutdown();
}
