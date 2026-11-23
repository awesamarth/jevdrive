import { expect, test } from "bun:test";
import { usableBrowserSnapshot, type BrowserSnapshot } from "../src/surface/browser-readiness";

const shell: BrowserSnapshot = {
  status: "ok",
  page: { url: "https://example.com/receipt", title: "Receipt" },
  outline: "",
  content_refs: [{ role: "rootwebarea", visibility: "in_viewport" }],
  refs: [],
};

test("a text-only page is usable without an actionable ref", () => {
  expect(usableBrowserSnapshot({
    ...shell, outline: '- heading "Receipt"',
    content_refs: [...shell.content_refs!, { role: "heading", visibility: "in_viewport" }],
  })).toBe(true);
});

test("a rendered off-screen link is usable even when the viewport is empty", () => {
  expect(usableBrowserSnapshot({
    ...shell, outline: '- link "Receipt"',
    refs: [{ ref: "p1:0", role: "link", name: "Receipt", actions: ["click"], visibility: "offscreen" }],
  })).toBe(true);
});

test("a title, document root, and unproven layout do not establish readiness", () => {
  expect(usableBrowserSnapshot(shell)).toBe(false);
  expect(usableBrowserSnapshot({
    ...shell, outline: '- link "Receipt"',
    refs: [{ ref: "p1:0", role: "link", name: "Receipt", actions: ["click"], visibility: "unknown" }],
  })).toBe(false);
});

test("about:blank is a valid empty page, but a refusal is not", () => {
  const blank = { ...shell, page: { url: "about:blank" } };
  expect(usableBrowserSnapshot(blank)).toBe(true);
  expect(usableBrowserSnapshot({ ...blank, status: "refused" })).toBe(false);
});
