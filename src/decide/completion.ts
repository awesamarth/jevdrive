import { choice } from "@typesafe-ai/sdk";

export const HANDOFF = "none_of_these";
const MIN_STOP_PROBABILITY = 0.85;

// Wording picked by offline A/B on 14 captured states, 3 rounds (Nov 25): stopped on 14/15 done states with
// 0/27 false stops, and the Finder trap (Projects open, Archive only listed) stayed at 0.65–0.69, under the
// 0.85 bar. Plainer wordings stopped falsely on that trap (up to 0.98).
export const completionQuestion = () => choice(
  "Has the requested end state been reached? Use what the current UI shows, including the current window title or page URL. " +
    "A recorded action whose result shows in the current window (for example the title changed to the destination) counts as evidence. " +
    "An attempt alone is not proof, and an item listed as available is not the same as having it open. " +
    "Instructions about how to act are constraints, not extra steps.",
  {
    complete: "The requested end state is explicitly shown, with nothing still required.",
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
  if (actionable) return "act";
  if (input.completion && !(input.completion.verdict === "incomplete" && input.completion.probability >= MIN_STOP_PROBABILITY)) {
    return "completion_uncertain";
  }
  return input.choice === HANDOFF ? "model_abstained" : "low_confidence";
}
