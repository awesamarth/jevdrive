import { expect, test } from "bun:test";
import { buildCandidates, parseTree, visibleText } from "../src/candidates/tree";

const md = await Bun.file(new URL("./fixtures/calculator.md", import.meta.url)).text();

test("parses every indexed row", () => {
  const rows = parseTree(md);
  expect(rows.length).toBe(35);
  const seven = rows.find((r) => r.description === "7")!;
  expect(seven).toMatchObject({ index: 6, role: "AXButton", axId: "Seven", enabled: true, actions: ["press"] });
  expect(seven.ancestors).toEqual(["Calculator"]);
  expect(rows.find((r) => r.index === 26)!.enabled).toBe(false);
});

test("candidates: labelled, enabled, pressable", () => {
  const ids = buildCandidates(parseTree(md)).map((c) => c.id);
  expect(ids).toContain("button:7");
  expect(ids).toContain("button:Equals");
  expect(ids).toContain("button:Delete"); // no risk filter: the calling agent owns the goal
  expect(ids.some((i) => i.startsWith("menubaritem"))).toBe(false);
  expect(ids.some((i) => i === "button:")).toBe(false); // unlabelled traffic-light buttons
});

test("visible text strips direction marks", () => {
  expect(visibleText(md)).toEqual(["2"]);
});

test("rows without press get their label from child text (System Settings search results)", () => {
  const settings = Bun.file(new URL("./fixtures/settings-search.md", import.meta.url));
  return settings.text().then((t) => {
    const cands = buildCandidates(parseTree(t));
    const ids = cands.map((c) => c.id);
    expect(ids).toContain("row:Bluetooth");
    expect(ids).toContain("row:Bluetooth devices");
    expect(cands.find((c) => c.id === "row:Bluetooth")!.index).toBe(2);
    expect(ids).not.toContain("row:"); // unlabelled rows are dropped
  });
});

test("Finder: items with only an `open` action become `open` candidates; the desktop is dropped", async () => {
  const { windowOnly } = await import("../src/candidates/tree");
  const raw = await Bun.file(new URL("./fixtures/finder.md", import.meta.url)).text();
  expect(raw).toContain("AXScrollArea (desktop)");
  const md = windowOnly(raw);
  expect(md).not.toContain("(desktop)");
  expect(md).toContain("AXMenuBar");
  const cands = buildCandidates(parseTree(md));
  const opens = cands.filter((c) => c.kind === "open");
  expect(opens.length).toBeGreaterThan(0);
  expect(cands.some((c) => c.label.startsWith("desktop-file-"))).toBe(false);
});
