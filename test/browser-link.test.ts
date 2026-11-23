import { expect, test } from "bun:test";
import { findExactPageLink, linkSearchLabels, type PageLinkRef } from "../src/surface/link-search";

const link: PageLinkRef = { ref: "p1:0", name: "abacus", role: "link", actions: ["click"], visibility: "offscreen" };

test("extracts a named target unchanged from the benchmark's natural-language goal", () => {
  expect(linkSearchLabels("Wikipedia's Abacus article is displayed after following a link in the Calculator article. Do not enter the URL.")).toEqual(["Abacus", "Calculator"]);
});

test("prioritizes explicitly quoted labels, strips command words, and deduplicates case", () => {
  expect(linkSearchLabels(`Open Account Settings, then follow ‘billing history’ and "BILLING HISTORY".`)).toEqual(["billing history", "Account Settings"]);
  expect(linkSearchLabels("Follow 'user guide' without loading https://example.com/Foo.")).toEqual(["user guide"]);
  expect(linkSearchLabels("scroll down to read more")).toEqual([]);
});

test("finds a unique rendered off-screen link by exact label, not a substring", () => {
  expect(findExactPageLink([link, { ...link, ref: "p1:1", name: "abacus history" }], "  Abacus ")).toBe(link);
  expect(findExactPageLink([link], "bacus")).toBeUndefined();
  expect(findExactPageLink([link, { ...link, ref: "p1:1" }], "Abacus")).toBeUndefined();
});

test("never hits hidden, disabled, non-link, non-clickable or unproven refs", () => {
  for (const other of [
    { ...link, role: "button" }, { ...link, actions: [] }, { ...link, ref: "" },
    { ...link, visibility: "css_hidden" }, { ...link, visibility: "unknown" },
    { ...link, states: { hidden: true } }, { ...link, states: { disabled: true } },
  ]) expect(findExactPageLink([other], "Abacus")).toBeUndefined();
});
