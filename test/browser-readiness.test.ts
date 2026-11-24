import { expect, test } from "bun:test";
import { clickViewChanged, usableBrowserSnapshot, type BrowserSnapshot } from "../src/surface/browser-readiness";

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

test("moving focus alone is not a reason to stop waiting for a click result", () => {
  const before = { ...shell, outline: '- button "Next" [focusable=true]\n- textbox "Name" [focused=true]' };
  const after = { ...shell, outline: '- button "Next" [focusable=true,focused=true]\n- textbox "Name"' };
  expect(clickViewChanged(before, after)).toBe(false);
});

test("navigation, rendered text and non-focus control state count as visible changes", () => {
  const before = { ...shell, outline: '- checkbox "Accepted" [checked=false]' };
  expect(clickViewChanged(before, { ...before, page: { ...shell.page, url: "https://example.com/next" } })).toBe(true);
  expect(clickViewChanged(before, { ...before, outline: `${before.outline}\n- heading "Receipt confirmed"` })).toBe(true);
  expect(clickViewChanged(before, { ...before, outline: '- checkbox "Accepted" [checked=true,focused=true]' })).toBe(true);
  expect(clickViewChanged(before, { ...before, snapshot: { id: "p2" } })).toBe(false);
});
