// Can one Jev request plan several presses? Ask K independent questions on the same state:
// "which element is press #i?". Compare the plan with the correct sequence. No UI actions.
import { choice } from "@typesafe-ai/sdk";
import { createTypeSafeClient } from "../src/decide/client";
import { buildCandidates, parseTree } from "../src/candidates/tree";

const tree = await Bun.file(new URL("../test/fixtures/calculator.md", import.meta.url)).text(); // display shows "2"
const cands = buildCandidates(parseTree(tree));
const options: Record<string, string | null> = {};
for (const c of cands) options[c.id] = null;
options["no_more_presses"] = "The sequence is already finished before this position; nothing to press here.";

const cases: { goal: string; expected: string[] }[] = [
  { goal: "Compute 5 + 3", expected: ["All Clear", "5", "Add", "3", "Equals"] },
  { goal: "Compute 12 × 4", expected: ["All Clear", "1", "2", "Multiply", "4", "Equals"] },
  { goal: "Compute 9 − 6", expected: ["All Clear", "9", "Subtract", "6", "Equals"] },
  { goal: "Compute 70 ÷ 7", expected: ["All Clear", "7", "0", "Divide", "7", "Equals"] },
  { goal: "Compute 305 + 48", expected: ["All Clear", "3", "0", "5", "Add", "4", "8", "Equals"] },
];
const ordinal = ["first", "second", "third", "fourth", "fifth", "sixth", "seventh", "eighth", "ninth", "tenth"];
const K = 10;

const client = createTypeSafeClient();
const norm = (id: string) => id.replace(/^button:/, "");
for (const c of cases) {
  const questions: Record<string, ReturnType<typeof choice>> = {};
  for (let i = 0; i < K; i++) {
    questions[`p${i}`] = choice(
      `The goal is to be reached by pressing Calculator buttons one after another, starting from the window shown now ` +
        `(the display currently shows 2, so it must be cleared first). Which button is the ${ordinal[i]} press of that whole sequence?`,
      options,
    );
  }
  const t = performance.now();
  const res = await client.systemOne({
    model: "jev-1.14.0",
    state: { goal: `${c.goal} in Calculator and show the result.`, current_window: tree },
    questions,
  });
  const ms = Math.round(performance.now() - t);
  const plan = Array.from({ length: K }, (_, i) => res.answers[`p${i}`]!);
  const ids = plan.map((a) => norm(a.choice)).filter((x) => x !== "no_more_presses");
  const ok = JSON.stringify(ids) === JSON.stringify(c.expected);
  console.log(
    `${ok ? "OK  " : "FAIL"} ${c.goal.padEnd(18)} ${ms}ms ${res.usage?.input_tokens}tok\n     plan: ${plan
      .map((a) => `${norm(a.choice)}(${(a.confidence ?? 0).toFixed(2)})`)
      .join(" → ")}\n     want: ${c.expected.join(" → ")}`,
  );
}
