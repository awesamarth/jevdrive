// Bounded page-wide lookup hints. These come from the caller's goal, never from
// arbitrary off-screen page text or a model-generated URL.
const QUOTED = /"([^"\n]+)"|“([^”\n]+)”|‘([^’\n]+)’|(?:^|[\s(])'([^'\n]+)'(?=[\s.,;:!?)]|$)/gu;
const TITLED = /(?<![\p{L}\p{N}])[\p{Lu}][\p{L}\p{M}\p{N}+&-]*(?:[ \t]+[\p{Lu}][\p{L}\p{M}\p{N}+&-]*)*/gu;
const LEADING = new Set([
  "a", "an", "and", "check", "click", "current", "do", "find", "follow", "from", "get", "go", "in", "keep", "leave", "look", "navigate",
  "never", "no", "not", "now", "on", "only", "open", "press", "same", "scroll", "search", "select", "show", "start", "the", "then", "url", "use", "verify",
]);
const MAX_HINTS = 4;
const IN_SECTION = /(?:^|[.!?;\n])\s*(?:please\s+)?(?:follow|click|open)\s+(?:the\s+)?["“]([^"”\n]+)["”](?:\s+(?:hyper)?link)?\s+(?:in|within|under)\s+(?:the\s+)?section\s+["“]([^"”\n]+)["”]/giu;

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

/** Section scope must come from the caller, not be inferred from the page or from duplicate labels. */
export function scopedLinkGoal(goal: string): { label: string; section: string } | undefined {
  const scopes = [...goal.slice(0, 4_000).matchAll(IN_SECTION)];
  if (scopes.length !== 1) return undefined;
  const label = scopes[0]![1]!.replace(/\s+/gu, " ").trim();
  const section = scopes[0]![2]!.replace(/\s+/gu, " ").trim();
  if (!label || label.length > 80 || !section || section.length > 140 || /:\/\//.test(label + section)) return undefined;
  return { label, section };
}

export function matchPageSection(refs: readonly { ref?: string; role: string; name?: string | null; visibility?: string }[], label: string): string[] {
  const want = linkLabelKey(label);
  return refs.flatMap((r) => r.ref && (r.role === "region" || r.role === "article" || r.role === "section") &&
    !!r.name && linkLabelKey(r.name) === want && (NEAR_VIEWPORT.has(r.visibility ?? "") || r.visibility === "offscreen") ? [r.ref] : []);
}

export interface PageLinkRef {
  ref: string;
  name: string | null;
  role: string;
  actions: string[];
  visibility?: string;
  states?: { disabled?: boolean; hidden?: boolean };
  /** AX reads only: where a link goes. */
  url?: string;
  /** A field's current text (semantic reads). */
  value?: string | null;
  /** AX reads only: on-screen frame (points, top-left origin). */
  frame?: { x: number; y: number; w: number; h: number };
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
