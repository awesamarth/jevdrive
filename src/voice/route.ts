// Simple commands without the cloud model. Jev reads the words just said (~0.3 s, against ~1.5 s for a
// cloud plan) while the pause is still being waited out, next to the cloud call: when it is sure this is one
// press or one browser key, that runs and the cloud call is dropped; otherwise the cloud plan is used as
// before, so this never makes a command later.
// Replayed on 373 real commands (internal/cua-bench/route.ts, Dec 23).
import { choice } from "@typesafe-ai/sdk";
import { createTypeSafeClient } from "../decide/client";
import { JEV_MODEL } from "../decide/jev";
import type { Command } from "./planner";

const MIN_CONFIDENCE = 0.8;
const OPTIONS: Record<string, string> = {
  click: "Press exactly one thing visible in the current window, named or described by the user (a button, link, tab, post, video, notification, menu, page of this site). One press finishes the request.",
  "cmd+[": "Go back to the previous page.",
  "cmd+]": "Go forward to the next page.",
  "cmd+r": "Reload the page.",
  "cmd+t": "Open one new empty tab.",
  "cmd+w": "Close the one tab that is open in front.",
  "ctrl+tab": "Go to the next tab.",
  "ctrl+shift+tab": "Go to the previous tab.",
  scroll_down: "Scroll the page down.",
  scroll_up: "Scroll the page up.",
  other: "Anything else: several steps, typing or searching text, opening an app or a website by name, a question or remark to the assistant, a complaint, an unfinished sentence, a number of times, or unclear.",
};
/** Keys it may send. Not opening or closing tabs: "okay, close this" meant a dialog, not the tab. Those stay
 * exact phrases (reflex.ts) or the cloud model's. */
const KEYS: Record<string, string> = {
  "cmd+[": "cmd+[", "cmd+]": "cmd+]", "cmd+r": "cmd+r", "ctrl+tab": "ctrl+tab", "ctrl+shift+tab": "ctrl+shift+tab",
  scroll_down: "pagedown", scroll_up: "pageup",
};

let client: ReturnType<typeof createTypeSafeClient> | undefined;

/** The command, when these words are surely a simple one. `browser`: a browser is in front. */
export async function simpleCommand(said: string, before: string, browser: boolean): Promise<Command | undefined> {
  client ??= createTypeSafeClient();
  const res = await client.systemOne({
    model: JEV_MODEL,
    state: { user_just_said: said, user_said_before_that: before || "(nothing)" },
    questions: { kind: choice("The user controls their Mac by voice. What does what they just said ask for?", OPTIONS) },
  });
  const a = res.answers.kind;
  if (!a || (a.confidence ?? 0) < MIN_CONFIDENCE) return;
  if (a.choice === "click") return { op: "task", goal: said, once: true };
  const keys = browser ? KEYS[a.choice] : undefined;
  return keys ? { op: "keys", keys } : undefined;
}
