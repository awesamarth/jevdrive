import { choice } from "@typesafe-ai/sdk";
import { createTypeSafeClient } from "./client";
import { JEV_MODEL } from "./jev";

const COUNTS = ["one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten"];
let client: ReturnType<typeof createTypeSafeClient> | undefined;

/**
 * Something that already worked is about to be pressed again: does the goal want that? Asked on its own
 * because the next-step question can't tell. "The current note is deleted" is never true for long: Notes
 * opens the next note, which looks like the goal still isn't met, so it deleted three (Dec 24). Jev says how
 * many times the goal, as worded, needs it; the presses are counted here (asked "again?" it lost count).
 */
export async function askAgain(input: { goal: string; app: string; title?: string; history: string[]; label: string; change: string; pressed: number; justPressed: boolean; shown: string[] }) {
  const t0 = performance.now();
  client ??= createTypeSafeClient();
  const name = JSON.stringify(input.label);
  const res = await client.systemOne({
    model: JEV_MODEL,
    state: {
      goal: input.goal,
      app: input.app,
      current_window_title: input.title ?? "",
      actions_taken_so_far: input.history,
      effect_of_the_last_press: `pressed ${name}${input.change}`,
      buttons_shown_now: input.shown,
    },
    questions: {
      times: choice(
        `How many times in total does the goal, as worded, need ${name} pressed, counting from the start? ` +
          "After an item is deleted, closed, archived, sent or skipped, the app shows the next one by itself: that next one is not what the goal meant.",
        {
          ...Object.fromEntries(COUNTS.map((c, i) => [c, i === 0 ? "Once: the goal names one item or one action." : `Exactly ${c} times: the goal gives this count, or this many items or digits.`])),
          until: "No fixed count: every item, or repeated until a value or state is reached, or the same button also moves on through later screens.",
          confirm: "The last press only opened a confirmation, and the button of the same name in it is still to be pressed.",
        },
      ),
      rest: choice(`Apart from pressing ${name}, does the goal ask for anything that has not been done yet?`, {
        nothing: "No, nothing else was asked for.",
        something: "Yes, the goal names another action that is not done yet.",
      }),
    },
  });
  const p: Record<string, number> = res.answers.times?.probabilities ?? {};
  // How likely the goal needs more presses than were made.
  const probability = (p.until ?? 0) + (input.justPressed ? p.confirm ?? 0 : 0) + COUNTS.reduce((sum, c, i) => sum + (i + 1 > input.pressed ? p[c] ?? 0 : 0), 0);
  return { again: probability > 0.5, times: res.answers.times?.choice ?? "one", probability, moreToDo: res.answers.rest?.choice !== "nothing", ms: Math.round(performance.now() - t0), inputTokens: res.usage?.input_tokens ?? 0 };
}
