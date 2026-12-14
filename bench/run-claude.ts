// The GUI benchmark with Claude Code as the agent (bench/run.ts is the Codex one; same tasks, reset and grading).
// Run only on an idle desktop: the arms share one macOS session.
//   bun bench/run-claude.ts /absolute/output-directory <task id> [--resume|--preflight]
// Each arm gets only its own MCP server and its own skill (as a plugin skill, through the Skill tool), no
// built-in tools, no user/project settings, and only the tools it needs (others removed from the model's view).
import { appendFile, cp, mkdir, mkdtemp, readdir, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import * as cua from "../src/driver/cua";
import type { RunRecord } from "../src/loop/run";
import { tasks, type Task } from "./tasks";
import { FORK_SOCKET, useDaemonFor } from "./daemons";

const MODEL = process.env.BENCH_CLAUDE_MODEL ?? "claude-opus-5-5";
const EFFORT = process.env.BENCH_CLAUDE_EFFORT ?? "medium";
const REPEATS = 5;
const TIMEOUT_MS = 180_000;
const ARMS = ["cua-driver", "jevdrive"] as const;
type Arm = (typeof ARMS)[number];
const RUN_ARMS = (process.env.BENCH_ARMS?.split(",") ?? [...ARMS]) as Arm[];
if (RUN_ARMS.some((a) => !ARMS.includes(a))) throw new Error(`BENCH_ARMS: unknown arm in ${process.env.BENCH_ARMS}`);

// Same tool sets as the Codex harness.
const nativeTools = ["list_apps", "launch_app", "list_windows", "get_window_state", "click", "double_click", "press_key", "hotkey", "scroll", "run_steps", "run_script", "verify_state", "start_session", "end_session", "set_agent_cursor_enabled"];
const browserTools = ["browser_prepare", "get_browser_state", "browser_click", "browser_pointer", "browser_type", "type_text"];
const jevTools = ["run_task", "run_tasks", "resume", "status", "stop"];
const armTools = (arm: Arm, task: Task) => arm === "cua-driver" ? [...nativeTools, ...(task.browser ? browserTools : [])] : jevTools;

// jevdrive: this checkout (not the installed copy), like the Codex harness. cua-driver: upstream Cua, as installed.
const server = (arm: Arm, jevDir?: string) => arm === "jevdrive"
  ? { command: process.execPath, args: [join(import.meta.dir, "..", "src", "cli.ts"), "mcp"], env: { JEVDRIVE_CUA_SOCKET: FORK_SOCKET, ...(jevDir ? { JEVDRIVE_RUNS_DIR: jevDir } : {}) } }
  : { command: join(homedir(), ".local", "bin", "cua-driver"), args: ["mcp"] };

/** A plugin holding only this arm's skill (a neutral plugin name, so the prompt names no other product). */
async function skillPlugin(arm: Arm, root: string) {
  const dir = join(root, `plugin-${arm}`);
  await mkdir(join(dir, ".claude-plugin"), { recursive: true });
  await writeFile(join(dir, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "gui", version: "0.0.0" }));
  await cp(join(homedir(), ".agents", "skills", arm), join(dir, "skills", arm), { recursive: true, dereference: true });
  return dir;
}

function claudeArgs(arm: Arm, task: Task, plugin: string, mcpFile: string, disallowed: string[], prompt: string) {
  const allowed = armTools(arm, task).map((t) => `mcp__${arm}__${t}`);
  return ["claude", "-p", prompt, "--model", MODEL, "--effort", EFFORT,
    "--output-format", "stream-json", "--verbose", "--no-session-persistence",
    "--setting-sources", "", "--strict-mcp-config", "--mcp-config", mcpFile,
    "--tools", "Skill", "--plugin-dir", plugin,
    "--permission-mode", "dontAsk", "--allowedTools", ["Skill", ...allowed].join(","),
    ...(disallowed.length ? ["--disallowedTools", disallowed.join(",")] : []),
    ...(arm === "jevdrive" && task.jevdriveInstructions ? ["--append-system-prompt", task.jevdriveInstructions] : [])];
}

interface Block { type: string; name?: string; id?: string; tool_use_id?: string; is_error?: boolean; content?: unknown; text?: string; input?: unknown }
interface Event {
  type: string; subtype?: string; tools?: string[]; skills?: string[]; model?: string;
  mcp_servers?: { name: string; status: string }[];
  message?: { content?: Block[] };
  usage?: Record<string, number>; total_cost_usd?: number; num_turns?: number; is_error?: boolean; result?: string;
}

const parse = (text: string) => text.split("\n").filter(Boolean).flatMap((l) => { try { return [JSON.parse(l) as Event]; } catch { return []; } });

/** Start each arm once (one tiny model call), check what the model is given, and find the tools to hide. */
async function preflight(root: string, cwd: string, task: Task) {
  const hidden: Record<string, string[]> = {};
  for (const arm of RUN_ARMS) {
    const plugin = await skillPlugin(arm, root);
    const mcpFile = join(root, `mcp-${arm}-preflight.json`);
    await writeFile(mcpFile, JSON.stringify({ mcpServers: { [arm]: server(arm) } }));
    const args = claudeArgs(arm, task, plugin, mcpFile, [], "Reply with the single word ok.");
    const out = Bun.spawnSync(args, { cwd, stdin: "ignore", timeout: 90_000 });
    const init = parse(out.stdout.toString()).find((e) => e.type === "system" && e.subtype === "init");
    if (!init) throw new Error(`${arm}: no init event (exit ${out.exitCode}): ${out.stderr.toString().slice(0, 300)}`);
    if (init.model !== MODEL) throw new Error(`${arm}: model is ${init.model}, expected ${MODEL}`);
    const mcp = init.mcp_servers ?? [];
    if (mcp.length !== 1 || mcp[0]!.name !== arm || mcp[0]!.status !== "connected") throw new Error(`${arm}: unexpected MCP servers ${JSON.stringify(mcp)}`);
    const tools = init.tools ?? [];
    const allowed = new Set(["Skill", ...armTools(arm, task).map((t) => `mcp__${arm}__${t}`)]);
    const missing = [...allowed].filter((t) => !tools.includes(t));
    if (missing.length) throw new Error(`${arm}: tools missing: ${missing.join(", ")}`);
    const foreign = tools.filter((t) => !t.startsWith(`mcp__${arm}__`) && t !== "Skill");
    if (foreign.length) throw new Error(`${arm}: other tools present: ${foreign.join(", ")}`);
    hidden[arm] = tools.filter((t) => !allowed.has(t));
    const skills = init.skills ?? [];
    const other = ARMS.find((a) => a !== arm)!;
    if (!skills.includes(`gui:${arm}`)) throw new Error(`${arm}: its own skill is missing (${skills.join(", ")})`);
    if (skills.some((s) => s.includes(other))) throw new Error(`${arm}: the other arm's skill is present`);
    console.log(`preflight ${arm}: ${MODEL} (${EFFORT}); only ${arm} MCP (${allowed.size - 1} tools, ${hidden[arm]!.length} hidden); skill gui:${arm}`);
  }
  return hidden;
}

async function readJevRuns(path: string) {
  const ids = await readdir(path).catch(() => [] as string[]);
  const runs = await Promise.all(ids.map(async (id) => {
    const file = Bun.file(join(path, id, "run.json"));
    return (await file.exists()) ? await file.json() as RunRecord : undefined;
  }));
  return runs.filter((r) => r !== undefined).map((r) => ({ id: r.run_id, status: r.status, ...r.totals }));
}

async function sample(task: Task, arm: Arm, repeat: number, root: string, cwd: string, hidden: string[]) {
  const prefix = join(root, `${task.id}-${repeat}-${arm}`);
  let runDir = prefix;
  for (let n = 2; await Bun.file(join(runDir, "invocation.json")).exists(); n++) runDir = `${prefix}-attempt-${n}`;
  const jevDir = join(runDir, "jevdrive-runs");
  await mkdir(jevDir, { recursive: true, mode: 0o700 });
  const mcpFile = join(runDir, "mcp.json");
  await writeFile(mcpFile, JSON.stringify({ mcpServers: { [arm]: server(arm, jevDir) } }));
  const args = claudeArgs(arm, task, join(root, `plugin-${arm}`), mcpFile, hidden, task.prompt);
  await useDaemonFor(arm);
  const state = await task.reset();
  await Bun.write(join(runDir, "invocation.json"), JSON.stringify({ args, model: MODEL, effort: EFFORT }, null, 2));
  const startedAt = new Date().toISOString();
  console.log(`start ${task.id} #${repeat} ${arm}`);
  const t0 = performance.now();
  const proc = Bun.spawn(args, { cwd, stdin: "ignore", stdout: Bun.file(join(runDir, "claude.jsonl")), stderr: Bun.file(join(runDir, "claude.stderr")) });
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; proc.kill("SIGKILL"); }, TIMEOUT_MS);
  const exitCode = await proc.exited.finally(() => clearTimeout(timer));
  const wallMs = Math.round(performance.now() - t0);
  // Grading is outside the timed interval, with no model or Jev call.
  let gradeError: string | undefined;
  const grade = await task.grade(state).catch((e) => {
    gradeError = e instanceof cua.CuaError ? `Cua ${e.tool} failed` : String(e);
    return { pass: false, observed: null };
  });
  await task.cleanup?.(state);
  const events = parse(await Bun.file(join(runDir, "claude.jsonl")).text());
  const blocks = events.flatMap((e) => (e.type === "assistant" || e.type === "user") ? e.message?.content ?? [] : []);
  const uses = blocks.filter((b) => b.type === "tool_use");
  const results = new Map(blocks.filter((b) => b.type === "tool_result").map((b) => [b.tool_use_id, b]));
  const final = events.findLast((e) => e.type === "result");
  const text = (b?: Block) => typeof b?.content === "string" ? b.content : JSON.stringify(b?.content ?? "");
  // A call to a tool that does not exist (an unprefixed "run_steps") only returns an error: not a use of another tool.
  const missingTool = (u: Block) => !!results.get(u.id)?.is_error && /No such tool available/.test(text(results.get(u.id)));
  const unexpected = uses.filter((u) => u.name !== "Skill" && !u.name?.startsWith(`mcp__${arm}__`) && !missingTool(u)).map((u) => u.name);
  const denied = uses.filter((u) => /permission|not allowed|denied/i.test(results.get(u.id) ? text(results.get(u.id)) : "") && results.get(u.id)?.is_error).map((u) => u.name);
  const accessBlocked = uses.some((u) => /Cua Driver daemon is not running|daemon is not running/.test(text(results.get(u.id))));
  const handoffs = arm === "jevdrive" ? uses.filter((u) => /run_task$|resume$/.test(u.name ?? "")).filter((u) => /"status":\s*"handoff"/.test(text(results.get(u.id)))).length : 0;
  const result = {
    task: task.id, arm, repeat, agent: "claude", model: MODEL, effort: EFFORT, startedAt, wallMs, exitCode, timedOut, runDir,
    grade, gradeError, usage: final?.usage, costUsd: final?.total_cost_usd, turns: final?.num_turns,
    calls: uses.map((u) => ({ tool: u.name, error: results.get(u.id)?.is_error ?? false })),
    skillUsed: uses.some((u) => u.name === "Skill"), unexpected, denied, accessBlocked, handoffs,
    jev: arm === "jevdrive" ? await readJevRuns(jevDir) : [],
    valid: !gradeError && !unexpected.length && !denied.length && !accessBlocked && (timedOut || (exitCode === 0 && !!final && !final.is_error)),
  };
  await appendFile(join(root, "results.jsonl"), JSON.stringify(result) + "\n");
  console.log(`end   ${task.id} #${repeat} ${arm} ${wallMs}ms $${(final?.total_cost_usd ?? 0).toFixed(3)} ${!result.valid ? "INVALID" : grade.pass && !timedOut ? "PASS" : "FAIL"}`);
  if (!result.valid || timedOut) throw new Error(`${task.id} ${arm}: stopped batch for review; details in ${runDir}`);
}

async function main() {
  const [path, taskId, mode] = process.argv.slice(2);
  const task = tasks.find((t) => t.id === taskId);
  if (!path || !path.startsWith("/") || !task || (mode !== undefined && mode !== "--resume" && mode !== "--preflight")) {
    throw new Error(`usage: bun bench/run-claude.ts /absolute/output-directory <${tasks.map((t) => t.id).join("|")}> [--resume|--preflight]`);
  }
  // A neutral working directory: Claude Code puts it in the prompt.
  const cwd = await mkdtemp(join(tmpdir(), "gui-bench-"));
  const completed = new Set<string>();
  if (mode === "--resume") {
    for (const line of (await Bun.file(join(path, "results.jsonl")).text()).split("\n").filter(Boolean)) {
      const r = JSON.parse(line);
      if (r.task !== task.id || r.model !== MODEL || r.effort !== EFFORT) throw new Error("Resume data does not match the requested task and model.");
      if (r.valid) completed.add(`${r.repeat}:${r.arm}`);
    }
  } else {
    await mkdir(path, { recursive: true, mode: 0o700 });
    if (await Bun.file(join(path, "results.jsonl")).exists()) throw new Error("results.jsonl exists: use --resume or a new directory");
  }
  const hidden = await preflight(path, cwd, task);
  await useDaemonFor("cua-driver");
  await task.preflight?.();
  if (mode === "--preflight") return;
  for (let i = 0; i < REPEATS; i++) {
    for (let j = 0; j < ARMS.length; j++) {
      if (await Bun.file(join(path, "STOP")).exists()) { console.log("Stopped before next sample."); return; }
      const arm = ARMS[(i + j) % ARMS.length]!;
      if (RUN_ARMS.includes(arm) && !completed.has(`${i + 1}:${arm}`)) await sample(task, arm, i + 1, path, cwd, hidden[arm] ?? []);
    }
  }
}

try { await main(); }
catch (e) { console.error(e instanceof cua.CuaError ? `Cua ${e.tool} failed (raw window data suppressed).` : String(e)); process.exitCode = 1; }
finally {
  await cua.shutdown();
  process.exit(process.exitCode ?? 0);
}
