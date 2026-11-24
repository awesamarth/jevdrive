import { expect, test } from "bun:test";
import { matchPageLink, matchPageSection, linkSearchLabels, scopedLinkGoal, type PageLinkRef } from "../src/surface/link-search";

const link: PageLinkRef = { ref: "p1:0", name: "abacus", role: "link", actions: ["click"], visibility: "offscreen" };

test("extracts a named target unchanged from the benchmark's natural-language goal", () => {
  expect(linkSearchLabels("Wikipedia's Abacus article is displayed after following a link in the Calculator article. Do not enter the URL.")).toEqual(["Abacus", "Calculator"]);
});

test("prioritizes explicitly quoted labels, strips command words, and deduplicates case", () => {
  expect(linkSearchLabels(`Open Account Settings, then follow ‘billing history’ and "BILLING HISTORY".`)).toEqual(["billing history", "Account Settings"]);
  expect(linkSearchLabels("Follow 'user guide' without loading https://example.com/Foo.")).toEqual(["user guide"]);
  expect(linkSearchLabels("scroll down to read more")).toEqual([]);
});

test("scope comes from one explicit link-and-section instruction, not from incidental text", () => {
  expect(scopedLinkGoal('Start on Wikipedia. Follow the “Abacus” link in the section “Precursors to the electronic calculator”.')).toEqual({ label: "Abacus", section: "Precursors to the electronic calculator" });
  expect(scopedLinkGoal('Follow "Abacus". The section is called "History".')).toBeUndefined();
  expect(scopedLinkGoal('Do not click "Abacus" in section "History".')).toBeUndefined();
  expect(scopedLinkGoal('Open "Abacus" in section "History". Open "Calculator" in section "Tools".')).toBeUndefined();
});

test("matches only rendered section containers by exact name and preserves ambiguity", () => {
  const section = { role: "region", name: "History", visibility: "offscreen", ref: "p1:r0" };
  expect(matchPageSection([section, { ...section, role: "heading" }, { ...section, name: "Recent History" }], " history ")).toEqual(["p1:r0"]);
  expect(matchPageSection([section, { ...section, ref: "p1:r1" }], "History")).toEqual(["p1:r0", "p1:r1"]);
  expect(matchPageSection([{ ...section, visibility: "css_hidden" }], "History")).toEqual([]);
});

test("distinguishes a unique exact match from zero or multiple matches", () => {
  expect(matchPageLink([link, { ...link, ref: "p1:1", name: "abacus history" }], "  Abacus ")).toEqual({ kind: "unique", ref: link });
  expect(matchPageLink([link], "bacus")).toEqual({ kind: "missing" });
  expect(matchPageLink([link, { ...link, ref: "p1:1" }], "Abacus")).toEqual({ kind: "ambiguous" });
});

test("never hits hidden, disabled, non-link, non-clickable or unproven refs", () => {
  for (const other of [
    { ...link, role: "button" }, { ...link, actions: [] }, { ...link, ref: "" },
    { ...link, visibility: "css_hidden" }, { ...link, visibility: "unknown" },
    { ...link, states: { hidden: true } }, { ...link, states: { disabled: true } },
  ]) expect(matchPageLink([other], "Abacus")).toEqual({ kind: "missing" });
});
