import { NEAR_VIEWPORT, type PageLinkRef } from "./link-search";

interface ContentRef {
  role: string;
  visibility?: string;
}

export interface BrowserSnapshot {
  status?: string;
  page?: { title?: string; url?: string };
  outline?: string;
  refs?: PageLinkRef[];
  content_refs?: ContentRef[];
  snapshot?: { id?: string; complete?: boolean; scope?: string };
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
