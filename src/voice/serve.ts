// `jevdrive voice`: the voice engine for a UI app (stdio, one JSON object per line each way), and
// `jevdrive voice --say "..."` to try it from a terminal with simulated speech.
//
// In:  {"type":"begin"}                  push-to-talk pressed ("pauses":true: the speech engine marks
//                                         pauses itself, with "pause":true on a partial)
//      {"type":"partial","text":"..."}   live transcript so far ("pause":true: the user just paused)
//      {"type":"final","text":"..."}     push-to-talk released (text optional: the last partial)
//      {"type":"text","text":"..."}      a typed request
//      {"type":"cancel"}                 stop everything (double Escape)
// Out: ready, listening, heard, command, start, point {frame: screen points, top-left origin}, step,
//      done, say, idle, cancelled, plan / plan_call (timing), error. Every event has t: ms since the
//      utterance began.
// Stdio, not a local port: nothing else on the machine (no web page) can reach it.
import { createInterface } from "node:readline";
import { appendFileSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { VoiceSession, type VoiceEvent } from "./session";

/** Every message in and out, with wall-clock time, in ~/.jevdrive/voice.log (to see what happened when). */
const LOG = join(homedir(), ".jevdrive", "voice.log");
function logLine(dir: "in" | "out", line: string): void {
  try {
    mkdirSync(join(homedir(), ".jevdrive"), { recursive: true });
    appendFileSync(LOG, `${new Date().toISOString()} ${dir} ${line}\n`);
  } catch {}
}

export async function serveVoice(): Promise<void> {
  const write = (e: VoiceEvent) => {
    const line = JSON.stringify(e);
    logLine("out", line);
    process.stdout.write(line + "\n");
  };
  logLine("in", JSON.stringify({ type: "engine_start", pid: process.pid }));
  const s = new VoiceSession(write);
  try {
    await s.start();
  } catch (e) {
    write({ type: "error", where: "start", message: e instanceof Error ? e.message : String(e) });
  }
  const rl = createInterface({ input: process.stdin });
  rl.on("line", (line) => {
    logLine("in", line);
    let m: any;
    try { m = JSON.parse(line); } catch { return write({ type: "error", where: "input", message: "not JSON" }); }
    try {
      if (m.type === "begin") s.begin(m.pauses === true);
      else if (m.type === "partial" && typeof m.text === "string") s.partial(m.text, m.pause === true);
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
    // "..." is a pause (2.5 s, the key still held).
    const gap = 1000 / (opts.wps ?? 2.5);
    const said: string[] = [];
    for (const w of text.split(/\s+/).filter(Boolean)) {
      if (w === "...") { await new Promise((r) => setTimeout(r, 2500)); continue; }
      if (w === "..") { await new Promise((r) => setTimeout(r, 1000)); continue; }
      const wait = /^\[wait(\d+)\]$/.exec(w); // the user waits N seconds (an ad playing out)
      if (wait) { await new Promise((r) => setTimeout(r, Number(wait[1]) * 1000)); continue; }
      if (w === "....") { // the user waits until the work so far is done
        await new Promise((r) => setTimeout(r, 2500));
        while (!s.idle) await new Promise((r) => setTimeout(r, 100));
        continue;
      }
      said.push(w);
      s.partial(said.join(" "));
      await new Promise((r) => setTimeout(r, gap));
    }
    s.final(said.join(" "));
  }
  await s.settled();
  // Where it ended up (test runs check this, not only the commands).
  if (process.env.JEVDRIVE_VOICE_FINAL) console.log(`FINAL ${JSON.stringify(await s.finalState().catch((e) => ({ error: String(e) })))}`);
  await s.close();
}
