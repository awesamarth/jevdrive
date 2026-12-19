// Planner-only brain comparison on real voice requests (from ~/.jevdrive/voice.log). Simulated speech
// (words at --wps), nothing is executed. Per request: commands issued and when, and the gap from the end
// of speech to the last command.
//   bun spike/voice-brain-compare.ts [--model <compatible model> --base-url http://127.0.0.1:8080/v1] [--n 1] [--wps 2.5] [--only 3]
// Without --model: the configured brain (~/.jevdrive/config.json voice.brain).
import { parseArgs } from "node:util";
import { makeBrain } from "../src/voice/brain";
import { systemPrompt, Utterance, type Command } from "../src/voice/planner";

const { values } = parseArgs({
  options: { model: { type: "string" }, "base-url": { type: "string" }, n: { type: "string" }, wps: { type: "string" }, only: { type: "string" }, live: { type: "boolean" } },
});
const N = Number(values.n ?? 1), WPS = Number(values.wps ?? 2.5);
const SPEECH = [
  "Open chrome",
  "Openbrave go to youtube.com Search for funny cat videos",
  "Open calculator and multiply 12 by 34",
  "Open system settings and go to the displays page",
  "Open Notes, actually no never mind open calculator instead",
  "Open brave go to Wikipedia and search for black holes",
  "Now search for abacus and then open the history section",
  "Can you open YouTube in the same tab?",
  "Go to hacker news using brave and tell me what the top story is",
  "Which model are you and which harness are you running in right now?",
  "Open Gmail and then go to my first email",
].slice(0, values.only ? Number(values.only) : undefined);
// --live: requests from the first live mic session (Dec 19) that went wrong, with the window in front then.
const VIDEO = 'Brave Browser - "I Recreated Video Games in Real Life - YouTube"';
const LIVE: [string, string][] = [
  ["Go forward again", VIDEO],
  ["I said go forward why do you go back", VIDEO],
  ["Okay it is dubbed in Hindi right now can you go to settings YouTube settings and make it English", VIDEO],
  ["Close the playback speed pop-up", VIDEO],
  ["Pause the video", VIDEO],
  ["Thank you now close it why did that take so long", VIDEO],
  ["Go to my messages", 'Brave Browser - "Notifications / X"'],
  ["Click on the second video", 'Brave Browser - "MrBeast - YouTube"'],
  ["Open my first email", 'Brave Browser - "Inbox (14,445) - Gmail"'],
];
const CASES: [string, string][] = values.live ? LIVE : SPEECH.map((t) => [t, "Finder"]);

// A fixed app list (as list_apps returns on the owner's Mac) so runs don't need the Cua daemon.
const APPS = ["Finder", "Google Chrome", "Brave Browser", "Safari", "Calculator", "Notes", "System Settings", "Mail", "Messages", "Music", "Photos", "Preview", "TextEdit", "Terminal", "Calendar", "Reminders", "Maps", "App Store", "Xcode", "Visual Studio Code", "Slack", "Discord", "Spotify", "Notion", "WhatsApp", "Telegram", "Zoom", "Activity Monitor", "Keynote", "Pages", "Numbers", "FaceTime", "Weather", "Clock", "Books", "Podcasts", "QuickTime Player"];

const brain = values.model
  ? makeBrain({
      provider: "compatible", model: values.model, base_url: values["base-url"] ?? "http://127.0.0.1:8080/v1",
      // OpenRouter etc.: JEVDRIVE_BRAIN_API_KEY_CMD="cat ~/.config/openrouter/api-key", JEVDRIVE_BRAIN_EFFORT, JEVDRIVE_BRAIN_EXTRA='{"provider":{"sort":"latency"}}'
      api_key_cmd: process.env.JEVDRIVE_BRAIN_API_KEY_CMD, effort: process.env.JEVDRIVE_BRAIN_EFFORT,
      extra: process.env.JEVDRIVE_BRAIN_EXTRA ? JSON.parse(process.env.JEVDRIVE_BRAIN_EXTRA) : undefined,
    })
  : makeBrain();
const system = systemPrompt({ host: "Clicky, a voice app on the user's Mac", brain: await brain.about(), engine: "jevdrive", os: "macOS", apps: APPS, browsers: ["Google Chrome", "Brave Browser"] });
const fmt = (c: Command) => JSON.stringify(c).replace(/"op":/, "").slice(0, 110);
const gaps: number[] = [];
const callMs: number[] = [];
console.log(`brain: ${brain.label}`);
for (let i = 0; i < N; i++) for (const [text, front] of CASES) {
  const t0 = performance.now();
  const got: [number, Command][] = [];
  let calls = 0;
  const u = new Utterance({
    brain, system: () => system, context: async () => `Time: 21:30. Front window: ${front}`,
    issue: (c) => got.push([performance.now() - t0, c]),
    log: (e) => { if (e.type === "plan_call") { calls++; callMs.push(Number(e.ms)); } if (e.type === "error") console.log("  error", e); },
  }, 1);
  const words = text.split(" ");
  for (let w = 1; w <= words.length; w++) { u.partial(words.slice(0, w).join(" ")); await new Promise((r) => setTimeout(r, 1000 / WPS)); }
  const end = performance.now() - t0;
  u.final(text);
  await u.done;
  const gap = Math.round((got.at(-1)?.[0] ?? end) - end);
  gaps.push(gap);
  console.log(`\n"${text}"  speech ${(end / 1000).toFixed(1)} s, last command ${gap >= 0 ? "+" : ""}${gap} ms after, ${calls} calls`);
  for (const [t, c] of got) console.log(`  ${(t / 1000).toFixed(1)}s ${fmt(c)}`);
}
const med = (a: number[]) => [...a].sort((x, y) => x - y)[Math.floor(a.length / 2)];
console.log(`\nmedian end->last command ${med(gaps)} ms; brain call median ${med(callMs)} ms (n=${callMs.length})`);
