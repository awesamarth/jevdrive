import { expect, test } from "bun:test";
import { isStaleElementRefusal } from "../src/driver/cua";

const stale = {
  ok: false,
  phase: "action",
  message: "element_token is stale; call get_window_state again to refresh",
};

test("a refused stale element token can be retried with a fresh observation", () => {
  expect(isStaleElementRefusal(stale)).toBe(true);
});

test("do not retry an action that ran, an observation failure, or another refusal", () => {
  expect(isStaleElementRefusal({ ...stale, ok: true })).toBe(false);
  expect(isStaleElementRefusal({ ...stale, phase: "observe" })).toBe(false);
  expect(isStaleElementRefusal({ ...stale, message: "window_id_not_found" })).toBe(false);
  expect(isStaleElementRefusal({ ...stale, message: "the window state went stale after delivery" })).toBe(false);
  expect(isStaleElementRefusal()).toBe(false);
});
