// Spike: can Jev's `box` locate a UI element in a screenshot well enough to click it?
// Usage: bun spike/image-box.ts <app> "<what to locate>" [--click]
import { box, image } from "@typesafe-ai/sdk";
import { createTypeSafeClient } from "../src/decide/client";
import { loadKeyIntoEnv } from "../src/config";
import * as cua from "../src/driver/cua";

loadKeyIntoEnv();
const [app, what] = process.argv.slice(2);
const doClick = process.argv.includes("--click");
const win = await cua.openApp(app!);
await Bun.sleep(800);

const { json: st, images } = await cua.callWithImages("get_window_state", {
  pid: win.pid,
  window_id: win.window_id,
  include_screenshot: true,
  include_accessibility_tree: false,
});
const png = Buffer.from(images[0]!.dataBase64, "base64");
const W = st.screenshot_width as number;
const H = st.screenshot_height as number;
await Bun.write("/tmp/jevspike/box-before.png", png);
console.log(`screenshot ${W}x${H} scale=${st.screenshot_scale} capture=${st.capture_id} bytes=${png.length}`);

const client = createTypeSafeClient({ images: true });
const t = performance.now();
const res = await client.systemOne({
  model: "jev-preview",
  state: image(png),
  questions: { target: box(what) },
});
const ms = Math.round(performance.now() - t);
const b = res.answers.target.box;
const x = Math.round(((b.left + b.right) / 2) * W);
const y = Math.round(((b.top + b.bottom) / 2) * H);
console.log(`jev-preview box in ${ms}ms, tokens ${JSON.stringify(res.usage)}, confidence ${res.answers.target.confidence}`);
console.log(`box fractions ${JSON.stringify(b)} → px left ${Math.round(b.left * W)} right ${Math.round(b.right * W)} top ${Math.round(b.top * H)} bottom ${Math.round(b.bottom * H)}; center (${x}, ${y})`);

if (doClick) {
  const r = await cua.call("click", { pid: win.pid, window_id: win.window_id, x, y, capture_id: st.capture_id });
  console.log("click:", JSON.stringify(r).slice(0, 300));
  await Bun.sleep(1200);
  const after = await cua.callWithImages("get_window_state", { pid: win.pid, window_id: win.window_id, include_screenshot: true, include_accessibility_tree: false });
  await Bun.write("/tmp/jevspike/box-after.png", Buffer.from(after.images[0]!.dataBase64, "base64"));
  console.log("saved /tmp/jevspike/box-after.png");
}
await cua.shutdown();
