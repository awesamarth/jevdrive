// Bounded page-wide lookup hints. These come from the caller's goal, never from
// arbitrary off-screen page text or a model-generated URL.
const QUOTED = /"([^"\n]+)"|“([^”\n]+)”|‘([^’\n]+)’|(?:^|[\s(])'([^'\n]+)'(?=[\s.,;:!?)]|$)/gu;
const TITLED = /(?<![\p{L}\p{N}])[\p{Lu}][\p{L}\p{M}\p{N}+&-]*(?:[ \t]+[\p{Lu}][\p{L}\p{M}\p{N}+&-]*)*/gu;
const LEADING = new Set([
  "a", "an", "and", "check", "click", "current", "do", "find", "follow", "from", "get", "go", "in", "keep", "leave", "look", "navigate",
  "never", "no", "not", "now", "on", "only", "open", "press", "same", "scroll", "search", "select", "show", "start", "the", "then", "url", "use", "verify",
]);
const MAX_HINTS = 4;

export const linkLabelKey = (s: string) => s.normalize("NFC").replace(/\s+/gu, " ").trim().toLowerCase();

/** Prefer explicitly quoted labels, then bounded title-cased phrases. No arbitrary lowercase words. */
export function linkSearchLabels(goal: string): string[] {
  const text = goal.slice(0, 4_000);
  const labels = new Map<string, string>();
  const add = (value: string) => {
    const label = value.replace(/\s+/gu, " ").trim();
    if (label.length < 2 || label.length > 80 || !/\p{L}/u.test(label) || /:\/\/|^www\./i.test(label)) return;
    const key = linkLabelKey(label);
    if (!labels.has(key)) labels.set(key, label);
  };
  const bare = text.replace(QUOTED, (_match, ...groups: (string | number | undefined)[]) => {
    const label = groups.slice(0, 4).find((s): s is string => typeof s === "string");
    if (label) add(label);
    return " ";
  }).replace(/https?:\/\/\S+/gi, " ");
  for (const m of bare.matchAll(TITLED)) {
    if (/^['’]s\b/i.test(bare.slice(m.index + m[0].length))) continue; // e.g. Wikipedia's
    const words = m[0].split(/\s+/u);
    while (words.length && LEADING.has(linkLabelKey(words[0]!))) words.shift();
    add(words.join(" "));
  }
  return [...labels.values()].slice(0, MAX_HINTS);
}

export interface PageLinkRef {
  ref: string;
  name: string | null;
  role: string;
  actions: string[];
  visibility?: string;
  states?: { disabled?: boolean; hidden?: boolean };
}

export const NEAR_VIEWPORT = new Set(["in_viewport", "near_viewport"]);

type PageLinkMatch = { kind: "missing" | "ambiguous" } | { kind: "unique"; ref: PageLinkRef };

/** A scoped result is actionable only on an exact, uniquely named, rendered and enabled link. */
export function matchPageLink(refs: readonly PageLinkRef[], label: string): PageLinkMatch {
  const want = linkLabelKey(label);
  let hit: PageLinkRef | undefined;
  for (const r of refs) {
    if (r.role !== "link" || !r.ref || !r.name || linkLabelKey(r.name) !== want || !r.actions?.includes("click") ||
      r.states?.disabled || r.states?.hidden || (!NEAR_VIEWPORT.has(r.visibility ?? "") && r.visibility !== "offscreen")) continue;
    if (hit) return { kind: "ambiguous" };
    hit = r;
  }
  return hit ? { kind: "unique", ref: hit } : { kind: "missing" };
}
