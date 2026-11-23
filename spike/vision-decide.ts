// Spike: one vision decision on the current window of an app; prints choice + box (no click).
// Usage: bun spike/vision-decide.ts <app> "<goal>"
import { loadKeyIntoEnv } from "../src/config";
import * as cua from "../src/driver/cua";
import { decideVision } from "../src/decide/vision";

loadKeyIntoEnv();
const [app, goal] = process.argv.slice(2);
const win = await cua.openApp(app!);
const { json: st, images } = await cua.callWithImages("get_window_state", {
  pid: win.pid, window_id: win.window_id, include_screenshot: true, include_accessibility_tree: false,
});
const png = Buffer.from(images[0]!.dataBase64, "base64");
await Bun.write("/tmp/jevspike/vision.png", png);
const d = await decideVision({ goal: goal!, app: app!, title: String(st.window_title ?? ""), history: [], png });
const W = st.screenshot_width, H = st.screenshot_height;
console.log(JSON.stringify({ choice: d.choice, conf: d.confidence, probs: d.probabilities, boxConf: d.boxConfidence, ms: d.ms, tok: d.inputTokens }));
console.log(`box px: x ${Math.round(d.box.left * W)}-${Math.round(d.box.right * W)}, y ${Math.round(d.box.top * H)}-${Math.round(d.box.bottom * H)} of ${W}x${H}`);
await cua.shutdown();
