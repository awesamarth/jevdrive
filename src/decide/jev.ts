import { choice } from "@typesafe-ai/sdk";
import { createTypeSafeClient } from "./client";
import type { Candidate } from "../candidates/tree";
import { completionQuestion, HANDOFF, readCompletion, type CompletionJudgment } from "./completion";

export const JEV_MODEL = "jev-1.16.0";
const PRICE_PER_INPUT_TOKEN = 0.042 / 1_000_000; // USD: TypeSafe lists $42 per billion input tokens; output tokens are free
// Jev's Choice takes at most 255 options.
const MAX_CANDIDATES_PER_QUESTION = 250;

export interface Decision {
  choice: string; // candidate id or HANDOFF
  confidence: number;
  probabilities: Record<string, number>;
  completion?: CompletionJudgment;
  inputTokens: number;
  costUsd: number;
  ms: number;
  calls: number; // Jev requests made for this decision (2 when a large window needed a final pick)
}

export interface DecideInput {
  goal: string;
  app: string;
  title: string;
  url?: string;
  /** When supplied, the loop (not the model) checks completion. */
  expected?: string;
  tree: string;
  history: string[];
  candidates: Candidate[];
}

let client: ReturnType<typeof createTypeSafeClient> | undefined;

function optionsFor(cands: Candidate[]): Record<string, string | null> {
  const o: Record<string, string | null> = {};
  for (const c of cands) {
    o[c.id] = c.description ?? (c.kind === "open" ? `Open the listed item ${JSON.stringify(c.label)}.` : null);
  }
  o[HANDOFF] = "None of the listed options is a step toward the goal (for example the goal is already reached, or the next step needs typed text).";
  return o;
}

async function ask(input: DecideInput, groups: Candidate[][], note?: string) {
  client ??= createTypeSafeClient();
  const questions: Record<string, ReturnType<typeof choice>> = {};
  if (!input.expected && !note) questions.completion = completionQuestion();
  groups.forEach((cands, i) => {
    if (!cands.length) return;
    questions[`next_${i}`] = choice(
      // Wording chosen by offline A/B on captured states (Finder deep path, Calculator, MDN; Nov 25):
      // the earlier "assuming work remains / don't repeat" wording put up to 0.54 on none_of_these at
      // the first folder of a nested path, this one 0.15, with no loss elsewhere.
      "Which listed option is the next step toward the goal, given the actions already taken and what the window shows now? " +
        "An item that is only listed has not been opened yet." +
        (cands.some((c) => c.kind === "find_link") ? " If a page-wide link lookup names the intended link, prefer it to scrolling to look for that link." : "") +
        (groups.length > 1 ? " Only some of the window's elements are listed as options here; if the right one is not listed, pick none_of_these." : "") +
        // Browser pages: Jev split ~50/50 between opening a result and its own action menu when the goal could be
        // finished in place (Dec 17). With this line: action menu 0.97-0.99 vs 0.86-0.93 without, same steps on the bench.
        (input.url !== undefined ? " If the goal can be finished from the current page, prefer an option that keeps this page over a link that leaves it." : "") +
        (note ? ` ${note}` : ""),
      optionsFor(cands),
    );
  });
  const res = await client.systemOne({
    model: JEV_MODEL,
    state: {
      goal: input.goal,
      app: input.app,
      current_window_title: input.title,
      ...(input.url !== undefined ? { current_page_url: input.url } : {}),
      ...(input.expected ? { required_end_state: input.expected } : {}),
      actions_taken_so_far: input.history.length ? input.history : ["(none yet)"],
      current_window: input.tree,
    },
    questions,
  });
  return {
    answers: groups.map((_, i) => res.answers[`next_${i}`] ?? { choice: HANDOFF, confidence: 1, probabilities: { [HANDOFF]: 1 } }),
    completion: readCompletion(res.answers.completion),
    inputTokens: res.usage?.input_tokens ?? 0,
  };
}

export async function decide(input: DecideInput): Promise<Decision> {
  const t0 = performance.now();
  const all = input.candidates;
  const groups: Candidate[][] = [];
  for (let i = 0; i < all.length || groups.length === 0; i += MAX_CANDIDATES_PER_QUESTION) {
    groups.push(all.slice(i, i + MAX_CANDIDATES_PER_QUESTION));
  }
  const byId = new Map(all.map((c) => [c.id, c] as const));

  if (all.length === 0 && input.expected) {
    return { choice: HANDOFF, confidence: 1, probabilities: { [HANDOFF]: 1 }, inputTokens: 0, costUsd: 0, ms: 0, calls: 0 };
  }
  const first = await ask(input, groups);
  let inputTokens = first.inputTokens;
  let calls = 1;
  let final = first.answers[0]!;

  if (groups.length > 1) {
    // Each group answered independently. Collect real picks; settle disagreements with a small second call.
    const picks = first.answers.filter((a) => byId.has(a.choice));
    if (picks.length === 1) final = picks[0]!;
    else if (picks.length > 1) {
      const second = await ask(input, [picks.map((a) => byId.get(a.choice)!)], "These are the most likely elements in the window.");
      inputTokens += second.inputTokens;
      calls++;
      final = second.answers[0]!;
    }
  }

  return {
    choice: byId.has(final.choice) ? final.choice : HANDOFF,
    confidence: final.confidence ?? 0,
    probabilities: final.probabilities ?? {},
    completion: first.completion,
    inputTokens,
    costUsd: inputTokens * PRICE_PER_INPUT_TOKEN,
    ms: Math.round(performance.now() - t0),
    calls,
  };
}
