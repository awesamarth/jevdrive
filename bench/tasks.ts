import * as cua from "../src/driver/cua";
import { chromeAbacus, chromeExplore, chromeOrderForm, chromeWikiHops } from "./chrome";
import { finderArchive, finderDeep } from "./finder";

interface ResultCheck { pass: boolean; observed: unknown }
export interface Task {
  id: string;
  prompt: string;
  browser?: boolean;
  jevdriveInstructions?: string;
  preflight?(): Promise<void>;
  reset(): Promise<cua.WindowRef>;
  grade(state: cua.WindowRef): Promise<ResultCheck>;
  /** After grading, outside the timed interval: close what reset opened. A failure stops the batch. */
  cleanup?(state: cua.WindowRef): Promise<void>;
}

function display(tree: string) {
  const lines = tree.split("\n");
  const nextText = (id: string) => {
    const i = lines.findIndex((line) => line.includes(`[id=${id} `));
    if (i === -1) return undefined;
    return /AXStaticText = "([^"]*)"/.exec(lines[i + 1] ?? "")?.[1]?.replace(/[\s\p{Bidi_Control}]/gu, "");
  };
  // Cua 0.73+: `AXStaticText = "13" (Edit field)` and `AXStaticText = "7 + 6" (Last Expression)`.
  const described = (what: string) =>
    new RegExp(`AXStaticText = "([^"]*)" \\(${what}\\)`).exec(tree)?.[1]?.replace(/[\s\p{Bidi_Control}]/gu, "");
  return {
    input: nextText("StandardInputView") ?? described("Edit field"),
    expression: nextText("StandardResultView") ?? described("Last Expression"),
  };
}

/** Calculator from a cleared display; passes on the result *and* the completed expression, so entering the
 * answer directly does not count. */
const calculatorTask = (id: string, prompt: string, input: string, expression: string): Task => ({
  id,
  prompt,
  async reset() {
    const w = await cua.openApp("com.apple.calculator");
    const s = await cua.observe(w);
    const tree = s.tree_markdown ?? "";
    if (!tree.includes("[id=Mode: basic; unitConversion: false ")) throw new Error("Calculator must be in basic mode.");
    // "C" clears the entry, "AC" (shown once the entry is clear) the whole calculation.
    let state = s;
    for (let n = 0; n < 4; n++) {
      const tr = state.tree_markdown ?? "";
      if (display(tr).input === "0" && display(tr).expression === undefined) return w;
      const row = /^\s*- \[(\d+)\] AXButton .*\[id=(?:AllClear|Clear)\b/m.exec(tr)?.[1];
      if (!row) throw new Error("Calculator reset: no clear button.");
      await cua.clickAndObserve(w, `${state.snapshot_id}:${row}`);
      state = await cua.observe(w);
    }
    throw new Error("Calculator reset was not verified.");
  },
  async grade(w) {
    if (!(await cua.windowExists(w))) throw new Error("Calculator window changed; can't grade this run.");
    const s = await cua.observe(w);
    const observed = display(s.tree_markdown ?? "");
    if (observed.input === undefined) throw new Error("Calculator display missing from grading read.");
    // macOS 27's Calculator reports "1,234, × 56": compare without digit grouping.
    const plain = (x?: string) => x?.replace(/,/g, "");
    return { pass: plain(observed.input) === plain(input) && plain(observed.expression) === plain(expression), observed };
  },
});

const calculator = calculatorTask("calculator-add",
  "In the macOS Calculator app, calculate 7 + 6 and leave the completed result visible on screen.", "13", "7+6");
const calculatorMultiply = calculatorTask("calculator-multiply",
  "In the macOS Calculator app, calculate 1234 × 56 and leave the completed result visible on screen.", "69,104", "1,234×56");

const parent = "Jevdrive Testing";
const child = "smoove off";
const fixture = new Set([parent, child, "Scientists reveal", "Is it really over"]);

interface ListedWindow extends cua.WindowRef {
  layer: number;
  is_on_screen: boolean;
  z_index?: number | null;
  bounds?: { width: number; height: number };
}

async function notionWindow(): Promise<cua.WindowRef> {
  const { windows } = await cua.call<{ windows: ListedWindow[] }>("list_windows");
  const normal = windows.filter((w) => {
    if (w.app_name !== "Notion" || w.layer !== 0) return false;
    // AppKit can leave a 66×20 auxiliary surface titled “Window” after `cua_repl`.
    // Do not read it, or ignore document-sized/background windows of any title.
    const b = w.bounds;
    const auxiliary = w.title === "Window" && w.is_on_screen === false && w.z_index == null &&
      b && b.width > 0 && b.width <= 128 && b.height > 0 && b.height <= 32;
    return !auxiliary;
  });
  const win = normal[0];
  if (normal.length !== 1 || !win?.is_on_screen || !fixture.has(win.title)) {
    throw new Error("Notion requires one on-screen fixture window. No nonfixture window was read.");
  }
  return win;
}

async function notionState(w: cua.WindowRef) {
  const s = await cua.observe(w);
  const title = s.window_title ?? "";
  const tree = s.tree_markdown ?? "";
  const areas = [...tree.matchAll(/AXWebArea "([^"]+)"/g)].map((m) => m[1]);
  const tabs = [...tree.matchAll(/AXButton "Close Tab, ([^"]+)"/g)].map((m) => m[1]);
  if (!fixture.has(title) || s.truncated || !/AXButton "Open Sidebar"/.test(tree) || !areas.includes(title) || areas.some((a) => a !== "Tab Bar" && a !== title) || tabs.length !== 1 || tabs[0] !== title) {
    throw new Error("Notion fixture guard: expected one test tab, sidebar closed and no unrelated AXWebArea.");
  }
  return { title, tree, snapshotId: s.snapshot_id };
}

async function notionParentAfterReset(w: cua.WindowRef) {
  for (let n = 0; n < 12; n++) {
    const current = await notionWindow();
    if (current.pid !== w.pid || current.window_id !== w.window_id) throw new Error("Notion changed windows during reset.");
    if (current.title === parent) return notionState(w);
    await Bun.sleep(250);
  }
  return notionState(w);
}

async function foregroundNotionBreadcrumb(w: cua.WindowRef, from: string) {
  const { json: s, images } = await cua.callWithImages("get_window_state", {
    pid: w.pid, window_id: w.window_id, include_screenshot: true,
    tree_format: "elements", query: parent, max_elements: 2000,
  });
  const links = (s.elements ?? []).filter((x: { role: string; label?: string; enabled?: boolean }) =>
    x.role === "AXLink" && x.label === parent && x.enabled === true,
  );
  const f = links[0]?.screenshot_frame;
  if (links.length !== 1 || s.window_title !== from || s.screenshot_frame_valid !== true ||
    !s.capture_id || !images[0] || !f || ![f.x, f.y, f.w, f.h, s.screenshot_width, s.screenshot_height].every(Number.isFinite) ||
    f.x < 0 || f.y < 0 || f.w <= 0 || f.h <= 0 || f.x + f.w > s.screenshot_width || f.y + f.h > s.screenshot_height) {
    throw new Error("Notion reset: could not ground a foreground click on the unique fixture breadcrumb.");
  }
  await cua.call("click", {
    pid: w.pid, window_id: w.window_id, capture_id: s.capture_id,
    x: Math.floor(f.x + f.w / 2), y: Math.floor(f.y + f.h / 2), delivery_mode: "foreground",
  });
}

// Kept for interpreting the archived runs; deliberately not selectable by the runner.
export const retiredNotionTask: Task = {
  id: "notion-open-child",
  prompt: "Open the page titled 'smoove off' in the Notion desktop app. Leave that page visible without editing anything.",
  async reset() {
    const w = await notionWindow();
    let s = await notionState(w);
    if (s.title !== parent) {
      const from = s.title;
      const breadcrumbs = [...s.tree.matchAll(/^\s*- \[(\d+)\] AXLink "Jevdrive Testing"(?=\s|$)[^\n]*/gm)];
      if (breadcrumbs.length !== 1) throw new Error("Notion reset: fixture breadcrumb is ambiguous or missing.");
      if (/actions=\[[^\]]*\bpress\b/.test(breadcrumbs[0]![0])) {
        const effect = await cua.clickAndObserve(w, `${s.snapshotId}:${breadcrumbs[0]![1]}`);
        if (!effect.ok) throw new Error("Notion reset: fixture breadcrumb refused.");
        s = await notionParentAfterReset(w);
      }
      // On the fixture after OpenAI's arm, AX press was absent and a background pixel click was a confirmed no-op.
      // This reset is outside the timed run and requires explicit authorization for visible input.
      if (s.title === from && process.env.JEVDRIVE_BENCH_FOREGROUND_RESET === "1") {
        await foregroundNotionBreadcrumb(w, from);
        s = await notionParentAfterReset(w);
      }
    }
    if (s.title !== parent || !/AXLink "smoove off"/.test(s.tree)) throw new Error("Notion fixture parent was not verified.");
    return w;
  },
  async grade(w) {
    const current = await notionWindow();
    if (current.pid !== w.pid || current.window_id !== w.window_id) throw new Error("Notion changed windows; can't grade this run.");
    const { title, tree } = await notionState(w);
    const childHeading = /AXTextArea = "smoove off"/.test(tree);
    return { pass: title === child && childHeading, observed: { title, childHeading } };
  },
};

export const tasks = [calculator, chromeAbacus, finderArchive, chromeExplore, calculatorMultiply, finderDeep, chromeOrderForm, chromeWikiHops];

