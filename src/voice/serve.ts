// `jevdrive voice`: the voice engine for a UI app (stdio, one JSON object per line each way), and
// `jevdrive voice --say "..."` to try it from a terminal with simulated speech.
//
// In:  {"type":"begin"}                  push-to-talk pressed
//      {"type":"partial","text":"..."}   live transcript so far ("marks":true: this speech engine marks
//                                         pauses itself; "pause":true: the user just paused)
//      {"type":"final","text":"..."}     push-to-talk released (text optional: the last partial)
//      {"type":"text","text":"..."}      a typed request
//      {"type":"cancel"}                 stop everything (double Escape)
//      {"type":"brain_get"}              -> brain: which kind/model is in use, saved keys, ChatGPT sign-in
//      {"type":"models","kind":"openrouter"}  -> models: that provider's list (fetched once per start;
//                                         "base_url" for kind custom, "refresh":true to fetch again)
//      {"type":"brain_set","kind":"openrouter","model":"..."}  switch the brain now -> brain
//      {"type":"key_set","name":"openrouter","key":"..."}  save a key in the Keychain -> brain
//      {"type":"login"}                  Sign in with ChatGPT in the browser -> login, brain
//      {"type":"settings_set","settings":{"textSize":16}}  change ~/.ultraclicky/settings.json -> settings
//                                         (also sent at start and whenever the file changes)
//      {"type":"edit_file","file":"prompt"|"settings"}  open SYSTEM.md / settings.json in the text editor
//      Kinds: chatgpt, openai, anthropic, openrouter, custom (see models.ts).
// Out: ready, listening, heard, command, start, point {frame: screen points, top-left origin}, step,
//      done, say, idle, cancelled, plan / plan_call (timing), error. Every event has t: ms since the
//      utterance began.
// Stdio, not a local port: nothing else on the machine (no web page) can reach it.
import { createInterface } from "node:readline";
import { appendFileSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { VoiceSession, type VoiceEvent } from "./session";
import { makeBrain } from "./brain";
import { brainState, isKind, listModels, setBrain, KEY_KINDS } from "./models";
import { keychainSet } from "./keychain";
import { signIn } from "./signin";
import { ensureSettingsFile, ensureSystemFile, writeSettings } from "./self";
import { execFile } from "node:child_process";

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
    // Switched by voice or in the file: the panel's picker follows.
    if (e.type === "brain_changed") void brainEvent();
  };
  logLine("in", JSON.stringify({ type: "engine_start", pid: process.pid }));
  const s = new VoiceSession(write);
  try {
    await s.start();
  } catch (e) {
    write({ type: "error", where: "start", message: e instanceof Error ? e.message : String(e) });
  }
  const rl = createInterface({ input: process.stdin });
  const brainEvent = async () => write({ type: "brain", label: s.brainLabel, ...(await brainState()) });
  /** Settings messages: answered when done, errors come back as events of the same type. */
  const settings = async (m: any) => {
    try {
      if (m.type === "brain_get") return await brainEvent();
      if (m.type === "models") {
        if (!isKind(m.kind)) throw new Error(`unknown kind: ${m.kind}`);
        const models = await listModels(m.kind, typeof m.base_url === "string" ? m.base_url : undefined, m.refresh === true);
        return write({ type: "models", kind: m.kind, models });
      }
      if (m.type === "brain_set") {
        if (!isKind(m.kind)) throw new Error(`unknown kind: ${m.kind}`);
        setBrain(m.kind, m.model, typeof m.base_url === "string" ? m.base_url : undefined);
        await s.reload();
        return await brainEvent();
      }
      if (m.type === "settings_set") {
        writeSettings(m.settings ?? {});
        return await s.reload();
      }
      if (m.type === "edit_file") {
        const path = m.file === "prompt" ? ensureSystemFile(s.builtIn) : ensureSettingsFile(s.settings());
        return void execFile("open", ["-t", path]);
      }
      if (m.type === "key_set") {
        if (!(KEY_KINDS as readonly string[]).includes(m.name)) throw new Error(`unknown key: ${m.name}`);
        await keychainSet(m.name, String(m.key ?? ""));
        await s.useBrain(makeBrain()); // a brain that read no key yet reads the new one
        return await brainEvent();
      }
      if (m.type === "login") {
        const r = await signIn({ log: () => {} });
        write({ type: "login", ok: r.planUsage, email: r.email });
        await s.useBrain(makeBrain());
        return await brainEvent();
      }
    } catch (e) {
      write({ type: m.type === "brain_get" || m.type === "brain_set" || m.type === "key_set" ? "brain_error" : m.type, kind: m.kind, error: e instanceof Error ? e.message : String(e) });
    }
  };
  rl.on("line", (line) => {
    let m: any;
    try { m = JSON.parse(line); } catch { logLine("in", line); return write({ type: "error", where: "input", message: "not JSON" }); }
    // Keys never reach the log.
    logLine("in", m?.type === "key_set" ? JSON.stringify({ type: "key_set", name: m.name, key: "(hidden)" }) : line);
    if (["brain_get", "models", "brain_set", "key_set", "login", "settings_set", "edit_file"].includes(m?.type)) return void settings(m);
    try {
      if (m.type === "begin") s.begin();
      else if (m.type === "partial" && typeof m.text === "string") s.partial(m.text, m.pause === true, m.marks === true);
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
