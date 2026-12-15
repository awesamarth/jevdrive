// `jevdrive voice`: the voice engine for a UI app (stdio, one JSON object per line each way), and
// `jevdrive voice --say "..."` to try it from a terminal with simulated speech.
//
// In:  {"type":"begin"}                  push-to-talk pressed
//      {"type":"partial","text":"..."}   live transcript so far
//      {"type":"final","text":"..."}     push-to-talk released (text optional: the last partial)
//      {"type":"text","text":"..."}      a typed request
//      {"type":"cancel"}                 stop everything (double Escape)
// Out: ready, listening, heard, command, start, point {frame: screen points, top-left origin}, step,
//      done, say, idle, cancelled, plan / plan_call (timing), error. Every event has t: ms since the
//      utterance began.
// Stdio, not a local port: nothing else on the machine (no web page) can reach it.
import { createInterface } from "node:readline";
import { VoiceSession, type VoiceEvent } from "./session";

export async function serveVoice(): Promise<void> {
  const write = (e: VoiceEvent) => process.stdout.write(JSON.stringify(e) + "\n");
  const s = new VoiceSession(write);
  try {
    await s.start();
  } catch (e) {
    write({ type: "error", where: "start", message: e instanceof Error ? e.message : String(e) });
  }
  const rl = createInterface({ input: process.stdin });
  rl.on("line", (line) => {
    let m: any;
    try { m = JSON.parse(line); } catch { return write({ type: "error", where: "input", message: "not JSON" }); }
    try {
      if (m.type === "begin") s.begin();
      else if (m.type === "partial" && typeof m.text === "string") s.partial(m.text);
      else if (m.type === "final") s.final(typeof m.text === "string" ? m.text : undefined);
      else if (m.type === "text" && typeof m.text === "string") s.text(m.text);
      else if (m.type === "cancel") s.cancel();
      else if (m.type === "ping") write({ type: "pong" });
    } catch (e) {
      write({ type: "error", where: m.type, message: e instanceof Error ? e.message : String(e) });
    }
  });
  await new Promise<void>((done) => rl.on("close", done));
  await s.close();
}

/** Speak `text` word by word at `wps` words per second (live partials, then the final), print what happens. */
export async function simulate(text: string, opts: { wps?: number; typed?: boolean; json?: boolean } = {}): Promise<void> {
  const print = (e: VoiceEvent) => {
    if (opts.json) return console.log(JSON.stringify(e));
    const t = `${String(e.t).padStart(6)} ms`;
    const show: Record<string, () => string> = {
      ready: () => `ready (${e.brain})`,
      heard: () => `heard: ${JSON.stringify(e.text)}`,
      command: () => `#${e.id} command ${JSON.stringify(e.cmd)}`,
      start: () => `#${e.id} start`,
      point: () => `#${e.id}   -> ${e.kind} ${JSON.stringify(e.label)}${e.frame ? ` at ${JSON.stringify(e.frame)}` : ""}`,
      step: () => `#${e.id}   ${e.text}`,
      done: () => `#${e.id} ${e.status} in ${e.ms} ms${e.note ? `: ${e.note}` : ""}`,
      say: () => `SAY: ${e.text}`,
      plan_call: () => `  (brain call ${e.ms} ms, finished=${e.finished}, ${e.lines} lines)`,
      plan: () => `  (brain line at ${e.ms} ms${e.note ? `: ${e.note}` : ""})`,
      error: () => `ERROR ${e.where}: ${e.message}`,
    };
    const f = show[e.type];
    if (f) console.log(`${t}  ${f()}`);
  };
  const s = new VoiceSession(print);
  await s.start();
  if (opts.typed) s.text(text);
  else {
    s.begin();
    const words = text.split(/\s+/).filter(Boolean);
    const gap = 1000 / (opts.wps ?? 2.5);
    for (let i = 1; i <= words.length; i++) {
      s.partial(words.slice(0, i).join(" "));
      await new Promise((r) => setTimeout(r, gap));
    }
    s.final(text);
  }
  await s.settled();
  await s.close();
}
