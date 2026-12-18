import { choice } from "@typesafe-ai/sdk";

export const HANDOFF = "none_of_these";
const MIN_STOP_PROBABILITY = 0.85;

export const completionQuestion = () => choice(
  "Has the goal been reached? Use the current UI, title or URL and the recorded actions and their effects. " +
    "The requested final action followed by its expected UI change (for example, choosing the target option dismisses its picker) " +
    "can count even if the result is no longer visible. Do not infer success if another step remains or the UI contradicts it. " +
    "An attempt alone is not proof, and an item listed as available is not the same as having it open. " +
    "Instructions about how to act are constraints, not extra steps.",
  {
    complete: "The UI or the recorded action and its observed effect show the goal is met, with nothing still required.",
    incomplete: "The end state has not been reached; something is still required.",
    unclear: "The current UI does not provide enough evidence to tell.",
  },
);

export interface CompletionJudgment {
  verdict: string;
  probability: number; // probability of the selected verdict
}

export function readCompletion(answer?: { choice: string; probabilities?: Record<string, number> }): CompletionJudgment | undefined {
  if (!answer) return undefined;
  return { verdict: answer.choice, probability: answer.probabilities?.[answer.choice] ?? 0 };
}

// A model judgment is never a verified result. On strong conflicting signals, don't click.
export function decideNext(input: {
  choice: string;
  confidence: number;
  completion?: CompletionJudgment;
}, minConfidence: number) {
  const actionable = input.choice !== HANDOFF && input.confidence >= minConfidence;
  if (input.completion?.verdict === "complete" && input.completion.probability >= MIN_STOP_PROBABILITY) {
    return actionable ? "completion_uncertain" : "model_complete";
  }
  // Nothing left to press, and "complete" is the majority verdict: both answers say stop. Reported as an
  // unverified completion (the caller checks it), not as uncertainty: on Wikipedia's last hop Jev answered
  // none_of_these at 1.0 with complete at 0.68–0.79, and the agent spent a turn re-judging a correct page.
  if (!actionable && input.choice === HANDOFF && input.confidence >= minConfidence &&
      input.completion?.verdict === "complete" && input.completion.probability > 0.5) {
    return "model_complete";
  }
  if (actionable) return "act";
  if (input.completion && !(input.completion.verdict === "incomplete" && input.completion.probability >= MIN_STOP_PROBABILITY)) {
    return "completion_uncertain";
  }
  return input.choice === HANDOFF ? "model_abstained" : "low_confidence";
}
