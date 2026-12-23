import * as cua from "../driver/cua";
import { parseTree } from "../candidates/tree";

/** Chromium's leave-site prompt is a native alert, not a tab. The visible
 * panel can be a separate window from the focused AX alert containing Cancel. */
export async function cancelBrowserAlert(pid: number, windowId: number) {
  const read = (window_id: number) => cua.call<cua.WindowState>("get_window_state", {
    pid, window_id, include_screenshot: false, max_elements: 48,
  });
  const panel = await read(windowId);
  const focused = panel.focused_window_id;
  if (typeof focused !== "number") return;
  const alert = focused === windowId ? panel : await read(focused);
  const tree = alert.tree_markdown ?? "";
  if (!/^- \[\d+\] AXWindow \(alert\)/.test(tree)) return;
  const buttons = parseTree(tree).filter(r => r.role === "AXButton" && r.title === "Cancel" && r.enabled && r.actions.includes("press"));
  if (buttons.length !== 1 || alert.focused_window_id !== focused || !(await cua.isFrontmost(pid))) return "FAILED:cancel_unconfirmed";
  const result = await cua.call("click", { pid, window_id: focused, element_token: `${alert.snapshot_id}:${buttons[0]!.index}`, post_action_wait: "none" });
  if (result.effect === "refused") return "FAILED:cancel_unconfirmed";
  // AXPress is not proof the alert went away. Don't click twice on a slow close.
  const deadline = performance.now() + 600;
  for (let i = 0; i < 6 && performance.now() < deadline; i++) {
    const windows = await cua.call<{ windows: { window_id: number; is_on_screen: boolean }[] }>("list_windows", { pid });
    const visible = windows.windows.filter(w => w.is_on_screen);
    if (!visible.some(w => w.window_id === windowId || w.window_id === focused) && visible.length) return "acted";
    const front = await read(windowId).catch(() => undefined);
    if (typeof front?.focused_window_id === "number" && front.focused_window_id !== focused) return "acted";
  }
  return "FAILED:cancel_unconfirmed";
}
