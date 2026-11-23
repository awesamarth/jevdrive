// Vision decisions: for windows whose accessibility tree offers nothing to act on (e.g. Spotify, a
// CEF app). One Jev request with the screenshot answers two independent questions:
//   next:   click / goal_complete / none_of_these   (Choice)
//   target: where the next element to click is      (Box, fractions of the image)
// Box needs the jev-preview model, so the whole request uses it. Images are behind an opt-in header.
import { box, choice, image } from "@typesafe-ai/sdk";
import { createTypeSafeClient } from "./client";
import { DONE, HANDOFF } from "./jev";

export const VISION_MODEL = "jev-preview";
export const CLICK = "click_an_element";
// Price per input token assumed equal to jev-1.14.0 (AGENTS.md); jev-preview pricing not verified.
const PRICE_PER_INPUT_TOKEN = 0.042 / 1_000_000;

export interface VisionDecision {
  choice: string; // CLICK, DONE or HANDOFF
  confidence: number;
  probabilities: Record<string, number>;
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
      window_title: input.title,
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
      next: choice(
        "Looking at the current screenshot of the app window, what should happen next toward the goal, given the actions already taken?",
        {
          [CLICK]: "Click one element visible in the screenshot that moves toward the goal.",
          [DONE]: "The goal is already fully complete, as shown in the screenshot. Nothing more to click.",
          [HANDOFF]: "Nothing visible moves toward the goal, or the next step needs typed text.",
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
    choice: next.choice,
    confidence: next.confidence ?? 0,
    probabilities: next.probabilities ?? {},
    box: target.box,
    boxConfidence: target.confidence ?? null,
    inputTokens,
    costUsd: inputTokens * PRICE_PER_INPUT_TOKEN,
    ms: Math.round(performance.now() - t0),
    calls: 1,
  };
}
