// Is a Jev model served? One tiny decision per model name (no GUI). bun spike/jev-ping.ts <model>...
import { choice } from "@typesafe-ai/sdk";
import { createTypeSafeClient } from "../src/decide/client";
const c: any = createTypeSafeClient();
for (const model of process.argv.slice(2)) {
  try {
    const t = performance.now();
    const r: any = await c.systemOne({ model, state: { goal: "Open Settings", app: "Test", current_window_title: "Home", actions_taken_so_far: ["(none yet)"], current_window: "- button \"Settings\"\n- button \"Help\"" },
      questions: { next: choice("Which option is the next step?", { "button:Settings": "the Settings button", "button:Help": "the Help button" }) } });
    console.log(model, "OK", Math.round(performance.now() - t), "ms", JSON.stringify(r).slice(0, 160));
  } catch (e: any) { console.log(model, "ERR", String(e?.message ?? e).slice(0, 200)); }
}
process.exit(0);
