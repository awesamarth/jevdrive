// Vision decisions: for windows whose accessibility tree offers nothing to act on (e.g. Spotify).
// One Jev request asks for the next action, its Box, and (when needed) a separate completion judgment.
// Box needs the jev-preview model, so the whole request uses it. Images are behind an opt-in header.
import { box, choice, image } from "@typesafe-ai/sdk";
import { createTypeSafeClient } from "./client";
import { completionQuestion, HANDOFF, readCompletion, type CompletionJudgment } from "./completion";

export const VISION_MODEL = "jev-preview";
export const CLICK = "click_an_element";
// Price per input token assumed equal to jev-1.14.0 (AGENTS.md); jev-preview pricing not verified.
const PRICE_PER_INPUT_TOKEN = 0.042 / 1_000_000;

export interface VisionDecision {
  choice: string; // CLICK or HANDOFF
  confidence: number;
  probabilities: Record<string, number>;
  completion?: CompletionJudgment;
  box: { top: number; bottom: number; left: number; right: number };
  boxConfidence: number | null;
  inputTokens: number;
  costUsd: number;
  ms: number;
  calls: number;
}

let client: ReturnType<typeof createTypeSafeClient> | undefined;

export async function decideVision(input: {
  goal: string;
  app: string;
  title: string;
  expected?: string;
  history: string[];
  png: Uint8Array;
  /** The screenshot taken just before the last click, so Jev can see what that click changed. */
  previousPng?: Uint8Array;
}): Promise<VisionDecision> {
  client ??= createTypeSafeClient({ images: true });
  const t0 = performance.now();
  const res = await client.systemOne({
    model: VISION_MODEL,
    state: {
      goal: input.goal,
      app: input.app,
      current_window_title: input.title,
      ...(input.expected ? { required_end_state: input.expected } : {}),
      actions_taken_so_far: input.history.length ? input.history : ["(none yet)"],
      ...(input.previousPng
        ? {
            screenshot_before_the_last_click: image(input.previousPng),
            screenshot_now: image(input.png),
            how_to_read_the_screenshots:
              "Compare the two screenshots to see what the last click changed. Decide from screenshot_now.",
          }
        : { screenshot_now: image(input.png) }),
    },
    questions: {
      ...(input.expected ? {} : { completion: completionQuestion() }),
      next: choice(
        "Assuming work remains, is there a click in screenshot_now that clearly makes further progress? Do not repeat an already completed action.",
        {
          [CLICK]: "Click one element visible in the screenshot that clearly moves toward the goal.",
          [HANDOFF]: "No click clearly makes further progress, or next step needs typing.",
        },
      ),
      target: box(
        "In screenshot_now: the single element that should be clicked next to make progress toward the goal, given the actions already taken.",
      ),
    },
  });
  const next = res.answers.next;
  const target = res.answers.target;
  const inputTokens = res.usage?.input_tokens ?? 0;
  return {
    choice: next.choice === CLICK ? CLICK : HANDOFF,
    confidence: next.confidence ?? 0,
    probabilities: next.probabilities ?? {},
    completion: readCompletion(res.answers.completion),
    box: target.box,
    boxConfidence: target.confidence ?? null,
    inputTokens,
    costUsd: inputTokens * PRICE_PER_INPUT_TOKEN,
    ms: Math.round(performance.now() - t0),
    calls: 1,
  };
}
