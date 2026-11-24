import type { Observation } from "../surface/types";

export type SuccessCondition = { window_title_is: string } | { url_is: string };

export function normalizeSuccess(condition: SuccessCondition, browser: boolean): SuccessCondition {
  if ("url_is" in condition) {
    if (!browser) throw new Error("url_is requires a browser run");
    return { url_is: new URL(condition.url_is).href };
  }
  if (!condition.window_title_is.trim()) throw new Error("window_title_is must not be blank");
  return { window_title_is: condition.window_title_is };
}

export function successMatches(condition: SuccessCondition | undefined, obs: Observation): boolean {
  if (!condition) return false;
  if ("window_title_is" in condition) return obs.title === condition.window_title_is;
  if (!obs.url) return false;
  try { return new URL(obs.url).href === condition.url_is; } catch { return false; }
}

export function describeSuccess(condition?: SuccessCondition): string | undefined {
  if (!condition) return undefined;
  return "window_title_is" in condition
    ? `Current window title must be exactly ${JSON.stringify(condition.window_title_is)}.`
    : `Current page URL must be ${JSON.stringify(condition.url_is)}.`;
}
