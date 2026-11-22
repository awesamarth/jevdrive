import { expect, test } from "bun:test";
import { fingerprint, volatileShapes } from "../src/loop/progress";
import { pickWindow } from "../src/driver/cua";

const t1 = `- [0] AXWindow "Clock"\n  - [1] AXStaticText = "10:42:01" [id=time]\n  - [2] AXButton (Start) [actions=[press]]`;
const t2 = `- [0] AXWindow "Clock"\n  - [1] AXStaticText = "10:42:02" [id=time]\n  - [2] AXButton (Start) [actions=[press]]`;
const t3 = `- [0] AXWindow "Clock"\n  - [1] AXStaticText = "10:42:09" [id=time]\n  - [2] AXButton (Stop) [actions=[press]]`;

test("a ticking clock does not count as progress", () => {
  const v = volatileShapes(t1, t2);
  expect(fingerprint(t1, v)).toBe(fingerprint(t2, v));
});

test("a real change still counts", () => {
  const v = volatileShapes(t1, t2);
  expect(fingerprint(t3, v)).not.toBe(fingerprint(t2, v));
});

test("static windows: fingerprint ignores shifted row indices only", () => {
  const v = volatileShapes(t1, t1);
  expect(v.size).toBe(0);
  expect(fingerprint(t1.replace("[2]", "[7]"), v)).toBe(fingerprint(t1, v));
  expect(fingerprint(t1, v)).not.toBe(fingerprint(t2, v));
});

test("pickWindow: frontmost (highest z_index) on-screen normal window, or by title", () => {
  const ws = [
    { window_id: 1, layer: 0, z_index: 0, is_on_screen: true, title: "Example Domain" },
    { window_id: 2, layer: 0, z_index: 1, is_on_screen: true, title: "Abacus - Wikipedia" },
    { window_id: 3, layer: 103, z_index: null, is_on_screen: false, title: "" },
  ];
  expect(pickWindow(ws).window_id).toBe(2);
  expect(pickWindow(ws, "example").window_id).toBe(1);
  expect(pickWindow(ws, "nope")).toBeUndefined();
});
