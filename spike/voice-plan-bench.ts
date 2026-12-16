// Planner-only timing: simulated speech (words at --wps), no execution. Per utterance: when each command
// was issued, and the gap from the end of speech to the last command.
//   bun spike/voice-plan-bench.ts [--n 2] [--wps 2.5]
import { parseArgs } from "node:util";
import * as cua from "../src/driver/cua";
import { makeBrain } from "../src/voice/brain";
import { systemPrompt, Utterance, type Command } from "../src/voice/planner";

const { values } = parseArgs({ options: { n: { type: "string" }, wps: { type: "string" } } });
const N = Number(values.n ?? 2), WPS = Number(values.wps ?? 2.5);
const SPEECH = [
  "open chrome and then go to youtube and then search for funny cat videos",
  "open calculator and multiply twelve by thirty four",
  "go to wikipedia and search for the eiffel tower and then open the history section",
  "open system settings and turn on bluetooth",
];
const { apps } = await cua.call("list_apps");
await cua.shutdown();
const brain = makeBrain();
const system = systemPrompt({ host: "jevdrive voice", brain: await brain.about(), engine: "jevdrive", os: "macOS", apps: [...new Set(apps.map((a: any) => a.name))] as string[], browsers: ["Google Chrome", "Brave Browser"] });
const gaps: number[] = [];
for (let i = 0; i < N; i++) for (const text of SPEECH) {
  const t0 = performance.now();
  const got: [number, Command][] = [];
  let calls = 0;
  const u = new Utterance({ brain, system: () => system, context: async () => "Front window: Finder", issue: (c) => got.push([performance.now() - t0, c]), log: (e) => { if (e.type === "plan_call") calls++; if (e.type === "error") console.log(e); } }, 1);
  const words = text.split(" ");
  for (let w = 1; w <= words.length; w++) { u.partial(words.slice(0, w).join(" ")); await new Promise((r) => setTimeout(r, 1000 / WPS)); }
  const end = performance.now() - t0;
  u.final(text);
  await u.done;
  const gap = Math.round((got.at(-1)?.[0] ?? end) - end);
  gaps.push(gap);
  console.log(`${text.slice(0, 40).padEnd(40)} speech ${Math.round(end)} ms, last cmd +${gap} ms, ${calls} calls: ${got.map(([t, c]) => `${Math.round(t)}:${c.op}`).join(" ")}`);
}
gaps.sort((a, b) => a - b);
console.log(`median end->last command ${gaps[Math.floor(gaps.length / 2)]} ms; all ${gaps.join(", ")}`);
