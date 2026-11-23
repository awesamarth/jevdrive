import * as cua from "../src/driver/cua";

interface ResultCheck { pass: boolean; observed: unknown }
export interface Task {
  id: string;
  prompt: string;
  reset(): Promise<cua.WindowRef>;
  grade(state: cua.WindowRef): Promise<ResultCheck>;
}

function display(tree: string) {
  const lines = tree.split("\n");
  const nextText = (id: string) => {
    const i = lines.findIndex((line) => line.includes(`[id=${id} `));
    if (i === -1) return undefined;
    return /AXStaticText = "([^"]*)"/.exec(lines[i + 1] ?? "")?.[1]?.replace(/[\s\p{Bidi_Control}]/gu, "");
  };
  return { input: nextText("StandardInputView"), expression: nextText("StandardResultView") };
}

const calculator: Task = {
  id: "calculator-add",
  prompt: "In the macOS Calculator app, calculate 7 + 6 and leave the completed result visible on screen.",
  async reset() {
    const w = await cua.openApp("com.apple.calculator");
    const s = await cua.observe(w);
    const tree = s.tree_markdown ?? "";
    if (!tree.includes("[id=Mode: basic; unitConversion: false ")) throw new Error("Calculator must be in basic mode.");
    if (display(tree).input === "0" && display(tree).expression === undefined) return w;
    const row = /^\s*- \[(\d+)\] AXButton .*\[id=AllClear\b/m.exec(tree)?.[1];
    if (!row) throw new Error("Calculator reset: All Clear not found.");
    const effect = await cua.clickAndObserve(w, `${s.snapshot_id}:${row}`);
    const reset = display(effect.state?.tree_markdown ?? "");
    if (!effect.ok || reset.input !== "0" || reset.expression !== undefined) throw new Error("Calculator reset was not verified.");
    return w;
  },
  async grade(w) {
    if (!(await cua.windowExists(w))) throw new Error("Calculator window changed; can't grade this run.");
    const s = await cua.observe(w);
    const observed = display(s.tree_markdown ?? "");
    if (observed.input === undefined) throw new Error("Calculator display missing from grading read.");
    // Direct entry of 13 does not count. Check the completed expression too.
    return { pass: observed.input === "13" && observed.expression === "7+6", observed };
  },
};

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

const notion: Task = {
  id: "notion-open-child",
  prompt: "Open the page titled 'smoove off' in the Notion desktop app. Leave that page visible without editing anything.",
  async reset() {
    const w = await notionWindow();
    let s = await notionState(w);
    if (s.title !== parent) {
      const breadcrumbs = [...s.tree.matchAll(/^\s*- \[(\d+)\] AXLink "Jevdrive Testing" \[actions=\[press\]\]/gm)];
      if (breadcrumbs.length !== 1) throw new Error("Notion reset: fixture breadcrumb is ambiguous or missing.");
      const effect = await cua.clickAndObserve(w, `${s.snapshotId}:${breadcrumbs[0]![1]}`);
      if (!effect.ok) throw new Error("Notion reset: fixture breadcrumb refused.");
      for (let n = 0; n < 12; n++) {
        await Bun.sleep(250);
        const current = await notionWindow();
        if (current.pid !== w.pid || current.window_id !== w.window_id) throw new Error("Notion changed windows during reset.");
        if (current.title === parent) break;
      }
      s = await notionState(w);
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

export const tasks = [calculator, notion];
