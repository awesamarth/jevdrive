import { NEAR_VIEWPORT, type PageLinkRef } from "./link-search";

interface ContentRef {
  ref?: string;
  role: string;
  name?: string | null;
  visibility?: string;
}

export interface BrowserSnapshot {
  status?: string;
  page?: { title?: string; url?: string };
  outline?: string;
  refs?: PageLinkRef[];
  content_refs?: ContentRef[];
  snapshot?: { id?: string; complete?: boolean; scope?: string; omitted?: { offscreen?: number } };
  /** AX reads: the page viewport on screen (the frames of refs are in the same points). */
  viewport?: { x: number; y: number; w: number; h: number };
}

/** Cua exposes rendered semantics, not document load state. A title or document root alone
 * can appear while HTML is still streaming; actual rendered content is usable without controls. */
export function usableBrowserSnapshot(snap: BrowserSnapshot): boolean {
  if (snap.status !== "ok") return false;
  if (snap.page?.url === "about:blank") return true;
  const rendered = (r: ContentRef) => NEAR_VIEWPORT.has(r.visibility ?? "") || r.visibility === "offscreen";
  return !!snap.refs?.some(rendered) ||
    (!!snap.outline?.trim() && !!snap.content_refs?.some((r) => r.role !== "rootwebarea" && rendered(r)));
}

/** Cua's snapshot proves the whole page is on screen: nothing omitted or ranked outside the viewport. */
export function wholePageVisible(snap: BrowserSnapshot): boolean {
  return snap.snapshot?.complete === true && snap.snapshot.omitted?.offscreen === 0 &&
    [...(snap.refs ?? []), ...(snap.content_refs ?? [])].every((r) => r.visibility === "in_viewport");
}

const withoutFocus = (outline = "") => outline.replace(/ \[([^\]\n]+)\]$/gm, (_suffix, attributes: string) => {
  const kept = attributes.split(",").filter((attr) => !/^focused=(true|false)$/.test(attr.trim()));
  return kept.length ? ` [${kept.join(",")}]` : "";
});

/** A click can focus its target before its handler updates the page. Don't end the settle read
 * on that signal alone. Preserve the actual outline returned to Jev, including focus. */
export function clickViewChanged(before: BrowserSnapshot, after: BrowserSnapshot): boolean {
  return before.page?.url !== after.page?.url || before.page?.title !== after.page?.title ||
    (before.outline !== after.outline && sameLines(withoutFocus(before.outline)) !== sameLines(withoutFocus(after.outline)));
}

/** Cua lists equally ranked nodes in a different order on each read of an unchanged page, so a
 * reorder alone is not a change (see `fingerprint` in loop/progress.ts). */
const sameLines = (outline: string) => outline.split("\n").sort().join("\n");
