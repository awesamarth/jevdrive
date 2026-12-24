// Simple commands without the cloud model. Jev reads the words just said (~0.3 s, against ~1.5 s for a
// cloud plan) while the pause is still being waited out, next to the cloud call: when it is sure this is one
// press or one browser key, that runs and the cloud call is dropped; otherwise the cloud plan is used as
// before, so this never makes a command later.
// Replayed on 373 real commands (internal/cua-bench/route.ts, Dec 23).
import { choice } from "@typesafe-ai/sdk";
import { createTypeSafeClient } from "../decide/client";
import { JEV_MODEL, MAX_CANDIDATES_PER_QUESTION as MAX_OPTIONS } from "../decide/jev";
import type { Observation } from "../surface/types";
import { MAC_ACTIONS, type Command, type MacAction } from "./planner";
import { norm } from "./reflex";

const MIN_CONFIDENCE = 0.8;
export const OPTIONS: Record<string, string> = {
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
  play: "Start or resume the user's music or song, without naming an app or what to play. Not a video on the page.",
  pause: "Pause or stop the user's music or song, without naming an app. Not a video on the page.",
  next: "Skip to the next song.",
  previous: "Go back to the previous song.",
  volume_up: "Turn the Mac's volume up, no amount or level said.",
  volume_down: "Turn the Mac's volume down, no amount or level said.",
  mute: "Mute the Mac's sound.",
  unmute: "Unmute the Mac's sound.",
  brightness_up: "Make the screen brighter, no amount or level said.",
  brightness_down: "Make the screen dimmer, no amount or level said.",
  other: "Anything else: a change to the assistant itself (its model, voice, text size, rules, something to remember), several steps, typing or searching text, opening an app or a website by name, a question or remark to the assistant, a complaint, an unfinished sentence, a number of times, or unclear.",
};
/** Keys it may send. Not opening or closing tabs: "okay, close this" meant a dialog, not the tab. Those stay
 * exact phrases (reflex.ts) or the cloud model's. */
const KEYS: Record<string, string> = {
  "cmd+[": "cmd+[", "cmd+]": "cmd+]", "cmd+r": "cmd+r", "ctrl+tab": "ctrl+tab", "ctrl+shift+tab": "ctrl+shift+tab",
  scroll_down: "pagedown", scroll_up: "pageup",
};

/** The Mac's own sound and brightness (the planner's "mac"), whatever is in front. */
const MAC = new Set<string>(MAC_ACTIONS);

/** What is in front, as last read. */
export interface Screen { app: string; obs: Observation }
export interface Simple { cmd: Command; /** The element to press, when it was already picked on that screen. */ pick?: { id: string; confidence: number } }

let client: ReturnType<typeof createTypeSafeClient> | undefined;
const QUESTION = "The user controls their Mac by voice. What does what they just said ask for?";

/** The command, when these words are surely a simple one. `browser`: a browser is in front. Two requests side
 * by side: the words alone, and the words with the screen, which also picks what to press. The second takes
 * "open my notifications" for the link it is (alone it could be anything) and finds nothing when it isn't there. */
export async function simpleCommand(said: string, before: string, browser: boolean, screen?: Screen, notes?: string): Promise<Simple | undefined> {
  client ??= createTypeSafeClient();
  const words = { user_just_said: said, user_said_before_that: before || "(nothing)", ...(notes ? { what_the_users_words_mean_by_their_own_notes: notes } : {}) };
  const buttons = screen?.obs.candidates.filter((c) => c.kind === "click" || c.kind === "open") ?? [];
  // The words are a button's own name ("close", "click mark as read"): that button, no model asked.
  const name = norm(said).replace(/^(?:(?:okay|ok|now|and|then|please|can you|just) )*(?:(?:click|press|tap|hit|open|select|choose|go)(?: on| to)? )?(?:the )?/, "").replace(/ (?:button|link|tab|please)$/, "");
  const called = name ? buttons.filter((b) => norm(b.label) === name) : [];
  if (called.length === 1) return { cmd: { op: "task", goal: said, once: true }, pick: { id: called[0]!.id, confidence: 1 } };
  // A full window (a playlist in Spotify) has more than one question can hold: ask about each part, in one request.
  const lists = Array.from({ length: Math.ceil(buttons.length / MAX_OPTIONS) }, (_, i) => buttons.slice(i * MAX_OPTIONS, (i + 1) * MAX_OPTIONS));
  const [alone, seen] = await Promise.all([
    client.systemOne({ model: JEV_MODEL, state: words, questions: { kind: choice(QUESTION, OPTIONS) } }),
    !screen || !buttons.length ? undefined : client.systemOne({
      model: JEV_MODEL,
      state: { ...words, app_in_front: screen.app, window_title: screen.obs.title, page_url: screen.obs.url ?? "", window: screen.obs.text },
      questions: {
        kind: choice(QUESTION, OPTIONS),
        ...Object.fromEntries(lists.map((list, i) => [i ? `pick${i}` : "pick", choice("The user controls their Mac by voice. If what they just said asks to press one thing in this window, which one? Names may be misheard: match them by how they sound.",
          { ...Object.fromEntries(list.map((b) => [b.id, b.description ?? null])), none_of_these: "Nothing listed is what the user means, or they did not ask to press something." })])),
      },
    }).catch(() => undefined),
  ]);
  const a = alone.answers.kind, sure = !!a && (a.confidence ?? 0) >= MIN_CONFIDENCE;
  const answers = seen?.answers as Record<string, { choice: string; confidence?: number } | undefined> | undefined;
  // Two parts each naming something: not sure which, so the planner decides.
  const picks = lists.flatMap((_, i) => answers?.[i ? `pick${i}` : "pick"] ?? []).filter((a) => a.choice !== "none_of_these");
  const k = answers?.kind, p = picks.length === 1 ? picks[0] : undefined;
  const press: Command = { op: "task", goal: said, once: true };
  if (sure && a.choice !== "click" && a.choice !== "other") {
    if (MAC.has(a.choice)) return { cmd: { op: "mac", do: a.choice as MacAction } };
    const keys = browser ? KEYS[a.choice] : undefined;
    return keys ? { cmd: { op: "keys", keys } } : undefined;
  }
  if (p && (p.confidence ?? 0) >= 0.9 && k?.choice === "click" && (k.confidence ?? 0) >= 0.5) {
    return { cmd: press, pick: { id: p.choice, confidence: p.confidence ?? 0 } };
  }
  return sure && a.choice === "click" ? { cmd: press } : undefined;
}
