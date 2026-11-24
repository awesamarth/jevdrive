import { choice } from "@typesafe-ai/sdk";
import { createTypeSafeClient } from "./client";
import type { Candidate } from "../candidates/tree";

export const JEV_MODEL = "jev-1.14.0";
// Reserved options, always present alongside the UI candidates.
export const DONE = "goal_complete";
export const HANDOFF = "none_of_these";
const PRICE_PER_INPUT_TOKEN = 0.042 / 1_000_000; // USD, per AGENTS.md; output tokens are free
// Jev's Choice takes at most 255 options; two are reserved.
const MAX_CANDIDATES_PER_QUESTION = 250;

export interface Decision {
  choice: string; // candidate id, DONE or HANDOFF
  confidence: number;
  probabilities: Record<string, number>;
  inputTokens: number;
  costUsd: number;
  ms: number;
  calls: number; // Jev requests made for this decision (2 when a large window needed a final pick)
}

export interface DecideInput {
  goal: string;
  app: string;
  title: string;
  tree: string;
  history: string[];
  candidates: Candidate[];
}

let client: ReturnType<typeof createTypeSafeClient> | undefined;

const RESERVED: Record<string, string> = {
  [DONE]: "The goal is already fully complete, as shown by the current window. Nothing more to press.",
  [HANDOFF]: "None of the listed elements is the right next action, or the next action needs typed text.",
};

function optionsFor(cands: Candidate[]): Record<string, string | null> {
  const o: Record<string, string | null> = {};
  for (const c of cands) {
    o[c.id] = c.description ?? (c.kind === "open" ? `Open the listed item ${JSON.stringify(c.label)}.` : null);
  }
  return { ...o, ...RESERVED };
}

async function ask(input: DecideInput, groups: Candidate[][], note?: string) {
  client ??= createTypeSafeClient();
  const questions: Record<string, ReturnType<typeof choice>> = {};
  groups.forEach((cands, i) => {
    questions[`next_${i}`] = choice(
      "What should happen next toward the goal, given the actions already taken and what the window shows now? " +
        "Pick the single UI element to press (or scroll, when offered), or say the goal is complete." +
        (input.app === "Finder"
          ? " In Finder, current_window_title names the folder that is open, not the items listed inside. " +
            "For a nested destination, open the listed parent named in the goal if the destination is not yet listed. " +
            "When the destination is listed but not yet open, choose its open action. A listed item alone does not complete a folder-navigation goal."
          : "") +
        (cands.some((c) => c.kind === "find_link") ? " If a page-wide link lookup names the intended link, prefer it to scrolling to look for that link." : "") +
        (groups.length > 1 ? " Only some of the window's elements are listed as options here; if the right one is not listed, pick none_of_these." : "") +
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
      actions_taken_so_far: input.history.length ? input.history : ["(none yet)"],
      current_window: input.tree,
    },
    questions,
  });
  return { answers: groups.map((_, i) => res.answers[`next_${i}`]!), inputTokens: res.usage?.input_tokens ?? 0 };
}

export async function decide(input: DecideInput): Promise<Decision> {
  const t0 = performance.now();
  const all = input.candidates;
  const groups: Candidate[][] = [];
  for (let i = 0; i < all.length || groups.length === 0; i += MAX_CANDIDATES_PER_QUESTION) {
    groups.push(all.slice(i, i + MAX_CANDIDATES_PER_QUESTION));
  }
  const byId = new Map(all.map((c) => [c.id, c] as const));

  const first = await ask(input, groups);
  let inputTokens = first.inputTokens;
  let calls = 1;
  let final = first.answers[0]!;

  if (groups.length > 1) {
    // Each group answered independently. Collect real picks; settle disagreements with a small second call.
    const picks = first.answers.filter((a) => a.choice !== DONE && a.choice !== HANDOFF);
    if (picks.length === 1) final = picks[0]!;
    else if (picks.length > 1) {
      const second = await ask(input, [picks.map((a) => byId.get(a.choice)!)], "These are the most likely elements in the window.");
      inputTokens += second.inputTokens;
      calls++;
      final = second.answers[0]!;
    } else {
      // No group found an element: done if any group was sure of it, else hand off.
      final = first.answers.find((a) => a.choice === DONE) ?? first.answers[0]!;
    }
  }

  return {
    choice: final.choice,
    confidence: final.confidence ?? 0,
    probabilities: final.probabilities ?? {},
    inputTokens,
    costUsd: inputTokens * PRICE_PER_INPUT_TOKEN,
    ms: Math.round(performance.now() - t0),
    calls,
  };
}
