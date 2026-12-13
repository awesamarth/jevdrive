// GUI benchmark. Run only on an idle desktop: the arms share one macOS session.
import { appendFile, mkdir, mkdtemp, readdir } from "node:fs/promises";
import { existsSync, readdirSync, realpathSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import * as cua from "../src/driver/cua";
import type { RunRecord } from "../src/loop/run";
import { tasks, type Task } from "./tasks";
import { FORK_SOCKET, useDaemonFor } from "./daemons";

const MODEL = "gpt-6.3-astra";
const EFFORT = "medium";
const REPEATS = 5;
const TIMEOUT_MS = 180_000;
const ARMS = ["cua_repl", "cua-driver", "jevdrive"] as const;
type Arm = (typeof ARMS)[number];
// BENCH_ARMS=jevdrive runs only those arms (e.g. after a change to one tool; the others are unchanged).
const RUN_ARMS = (process.env.BENCH_ARMS?.split(",") ?? [...ARMS]) as Arm[];
if (RUN_ARMS.some((a) => !ARMS.includes(a))) throw new Error(`BENCH_ARMS: unknown arm in ${process.env.BENCH_ARMS}`);
const COMMON = [
  "--disable", "shell_tool", "--disable", "multi_agent", "--disable", "hooks", "--disable", "apps",
  "--enable", "skip_host_skill_discovery", "-c", 'web_search="disabled"', "-c", "project_doc_max_bytes=0",
  "-c", "suppress_unstable_features_warning=true",
];
const controls = [...ARMS, "node_repl"];
const discoveryOnly = new Set(["list_mcp_resources", "list_mcp_resource_templates"]);
// Approve only the native navigation tools needed for this authorized benchmark,
// and only for these invocations. Keep the shell and other MCP servers off.
const nativeTools = ["list_apps", "launch_app", "list_windows", "get_window_state", "click", "double_click", "press_key", "hotkey", "scroll", "run_steps", "run_script", "verify_state", "start_session", "end_session", "set_agent_cursor_enabled"];
// browser_prepare: Cua 0.62.1 refuses get_browser_state until it attaches. No browser_navigate (URL shortcuts).
const browserTools = ["browser_prepare", "get_browser_state", "browser_click", "browser_pointer", "browser_type", "type_text"];
// Skills: each arm sees only its own product's skill (as installed by that product); ChatGPT computer use
// ships none. `skip_host_skill_discovery` does not hide ~/.agents/skills: before Nov 26 every arm saw
// every installed skill's description, including jevdrive's and cua-driver's (checked with
// `codex debug prompt-input`).
const OWN_SKILL: Record<Arm, string | undefined> = { cua_repl: undefined, "cua-driver": "cua-driver", jevdrive: "jevdrive" };
const installedSkills = [join(homedir(), ".agents", "skills"), join(homedir(), ".codex", "skills")].flatMap((dir) => {
  try {
    return readdirSync(dir).flatMap((name) => {
      const file = join(dir, name, "SKILL.md");
      return existsSync(file) ? [{ name, path: realpathSync(file) }] : [];
    });
  } catch { return []; }
});
const skillArgs = (arm: Arm) => {
  const off = installedSkills.filter((s) => s.name !== OWN_SKILL[arm]).map((s) => `{path=${JSON.stringify(s.path)},enabled=false}`);
  return ["-c", `skills.config=[${off.join(",")}]`, "-c", "skills.bundled.enabled=false"];
};
const armArgs = (arm: Arm) => [
  ...COMMON,
  ...skillArgs(arm),
  ...(arm === "cua_repl" ? [] : ["--disable", "plugins", "--disable", "computer_use"]),
  // Disabling plugins removes cua_repl entirely; a partial override for it would be an invalid transport.
  ...controls.filter((name) => name !== arm && name !== "cua_repl").flatMap((name) => ["-c", `mcp_servers.${name}.enabled=false`]),
];

interface Item {
  type: string;
  server?: string;
  tool?: string;
  status?: string;
  result?: { content?: { type?: string; text?: string }[] };
  error?: { message?: string };
}
interface Usage {
  input_tokens: number;
  cached_input_tokens: number;
  cache_write_input_tokens?: number;
  output_tokens: number;
  reasoning_output_tokens?: number;
}
interface Event { type: string; item?: Item; usage?: Usage; message?: string; error?: { message?: string } }

async function preflight(cwd: string) {
  for (const arm of RUN_ARMS) {
    const cmd = Bun.spawnSync(["codex", ...armArgs(arm), "mcp", "list", "--json"], { cwd });
    if (cmd.exitCode !== 0) throw new Error(`Codex MCP preflight failed for ${arm}: ${cmd.stderr.toString().slice(0, 400)}`);
    const enabled = (JSON.parse(cmd.stdout.toString()) as { name: string; enabled: boolean }[]).filter((x) => x.enabled).map((x) => x.name);
    if (enabled.length !== 1 || enabled[0] !== arm) throw new Error(`${arm}: unexpected enabled MCP tools: ${enabled.join(", ")}`);
    // What the model would see (no API call): no other product's skill or name.
    const prompt = Bun.spawnSync(["codex", "debug", "prompt-input", ...armArgs(arm), "preflight"], { cwd, stdin: "ignore" });
    if (prompt.exitCode !== 0) throw new Error(`${arm}: prompt preflight failed: ${prompt.stderr.toString().slice(0, 300)}`);
    const text = prompt.stdout.toString();
    const leaked = ["jevdrive", "cua-driver"].filter((name) => name !== OWN_SKILL[arm] && text.toLowerCase().includes(name));
    if (leaked.length) throw new Error(`${arm}: the model prompt mentions ${leaked.join(", ")}`);
    const own = OWN_SKILL[arm];
    if (own && !text.includes(`- ${own}: `)) throw new Error(`${arm}: its own skill ${own} is missing from the prompt`);
    console.log(`preflight ${arm}: only its own MCP server is enabled; prompt has ${own ? `only the ${own} skill` : "no skills"}`);
  }
}

async function readJevRuns(path: string) {
  const ids = await readdir(path);
  const runs = await Promise.all(ids.map(async (id) => {
    const file = Bun.file(join(path, id, "run.json"));
    return (await file.exists()) ? await file.json() as RunRecord : undefined;
  }));
  return runs.filter((r) => r !== undefined).map((r) => ({
    id: r.run_id, status: r.status, ...r.totals,
    retries: r.steps.slice(0, -1).filter((s) => !s.action?.ok && /element_token is stale|off_space_or_ax_unresolved/i.test(s.action?.message ?? "")).length,
    vision_input_tokens: r.steps.reduce((sum, s) => sum + (s.decision.vision ? s.decision.inputTokens : 0), 0),
  }));
}

function toolApprovals(arm: Arm, task: Task) {
  if (arm === "cua_repl") return [];
  const tools = arm === "cua-driver" ? [...nativeTools, ...(task.browser ? browserTools : [])] : ["run_task", "run_tasks", "resume", "status", "stop"];
  return ["-c", `mcp_servers.${arm}.enabled_tools=${JSON.stringify(tools)}`,
    ...tools.flatMap((tool) => ["-c", `mcp_servers.${arm}.tools.${tool}.approval_mode="approve"`])];
}

async function sample(task: Task, arm: Arm, repeat: number, root: string, cwd: string) {
  const prefix = join(root, `${task.id}-${repeat}-${arm}`);
  let runDir = prefix;
  for (let n = 2; await Bun.file(join(runDir, "invocation.json")).exists(); n++) runDir = `${prefix}-attempt-${n}`;
  const jevDir = join(runDir, "jevdrive-runs");
  await mkdir(jevDir, { recursive: true, mode: 0o700 });
  await useDaemonFor(arm);
  const state = await task.reset();
  const args = ["codex", "exec", ...armArgs(arm), ...toolApprovals(arm, task), "--json", "--ephemeral", "--skip-git-repo-check", "-s", "read-only", "-m", MODEL,
    "-c", `model_reasoning_effort=${JSON.stringify(EFFORT)}`, "-c", 'approval_policy="never"',
    ...(arm === "jevdrive" ? ["-c", `mcp_servers.jevdrive.env.JEVDRIVE_RUNS_DIR=${JSON.stringify(jevDir)}`, "-c", `mcp_servers.jevdrive.env.JEVDRIVE_CUA_SOCKET=${JSON.stringify(FORK_SOCKET)}`, "-c", `mcp_servers.jevdrive.command=${JSON.stringify(process.execPath)}`, "-c", `mcp_servers.jevdrive.args=${JSON.stringify([join(import.meta.dir, "..", "src", "cli.ts"), "mcp"])}`] : []), // pinned to this checkout
    ...(arm === "jevdrive" && task.jevdriveInstructions ? ["-c", `developer_instructions=${JSON.stringify(task.jevdriveInstructions)}`] : []),
    task.prompt];
  await Bun.write(join(runDir, "invocation.json"), JSON.stringify({ args, model: MODEL, effort: EFFORT }, null, 2));
  const startedAt = new Date().toISOString();
  console.log(`start ${task.id} #${repeat} ${arm}`);
  const t0 = performance.now();
  const proc = Bun.spawn(args, { cwd, stdin: "ignore", stdout: Bun.file(join(runDir, "codex.jsonl")), stderr: Bun.file(join(runDir, "codex.stderr")) });
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; proc.kill("SIGKILL"); }, TIMEOUT_MS);
  const exitCode = await proc.exited.finally(() => clearTimeout(timer));
  const wallMs = Math.round(performance.now() - t0);
  // Grading is outside the timed interval, with no Codex or Jev call.
  let gradeError: string | undefined;
  const grade = await task.grade(state).catch((e) => {
    gradeError = e instanceof cua.CuaError ? `Cua ${e.tool} failed` : String(e);
    return { pass: false, observed: null };
  });
  await task.cleanup?.(state);
  let traceError: string | undefined;
  const events = (await Bun.file(join(runDir, "codex.jsonl")).text()).split("\n").filter(Boolean).flatMap((line) => {
    try { return [JSON.parse(line) as Event]; }
    catch { traceError = "Malformed Codex event; see raw log"; return []; }
  });
  const items = events.filter((e) => ["item.completed", "item.started", "item.updated"].includes(e.type)).flatMap((e) => e.item ? [e.item] : []);
  const calls = events.flatMap((e) => e.type === "item.completed" && e.item?.type === "mcp_tool_call" ? [e.item] : []);
  const usage = events.findLast((e) => e.type === "turn.completed")?.usage;
  const unexpected = items.filter((i) => {
    if (i.type === "mcp_tool_call") return i.server !== arm && !(i.server === "codex" && discoveryOnly.has(i.tool ?? ""));
    return ["command_execution", "web_search", "file_change", "collab_agent_tool_call"].includes(i.type);
  });
  const infraError = events.find((e) => e.type === "turn.failed")?.error?.message;
  const callErrors = calls.flatMap((i) => [i.error?.message, ...(i.result?.content?.filter((c) => c.type === "text").map((c) => c.text) ?? [])]).filter(Boolean);
  const accessBlocked = callErrors.some((x) => /Sky Computer Use native pipe startup failed|Computer Use was not approved to use|Cua Driver daemon is not running|MCP tool call requires approval/.test(x!));
  const handoffs = arm === "jevdrive" ? calls.filter((i) => i.tool === "run_task" || i.tool === "resume").flatMap((i) => i.result?.content ?? []).filter((c) => {
    try { return JSON.parse(c.text ?? "").status === "handoff"; } catch { return false; }
  }).length : 0;
  const result = {
    task: task.id, arm, repeat, model: MODEL, effort: EFFORT, startedAt, wallMs, exitCode, timedOut, runDir,
    grade, gradeError, traceError, usage, mcpCalls: calls.map(({ server, tool, status }) => ({ server, tool, status })),
    unexpected: unexpected.map(({ type, server, tool }) => ({ type, server, tool })), infraError, accessBlocked, handoffs,
    jev: arm === "jevdrive" ? await readJevRuns(jevDir) : [],
    valid: !gradeError && !traceError && !unexpected.length && !accessBlocked && (timedOut || (exitCode === 0 && !!usage)),
  };
  await appendFile(join(root, "results.jsonl"), JSON.stringify(result) + "\n");
  console.log(`end   ${task.id} #${repeat} ${arm} ${wallMs}ms ${!result.valid ? "INVALID" : grade.pass && !timedOut ? "PASS" : "FAIL"}`);
  if (!result.valid || timedOut) throw new Error(`${task.id} ${arm}: stopped batch for review; details in ${runDir}`);
}

async function main() {
  const [path, taskId = "calculator-add", mode] = process.argv.slice(2);
  const task = tasks.find((t) => t.id === taskId);
  if (!path || !path.startsWith("/") || !task || (mode !== undefined && mode !== "--resume" && mode !== "--preflight")) {
    throw new Error(`usage: bun bench/run.ts /absolute/output-directory [${tasks.map((t) => t.id).join("|")}] [--resume|--preflight]`);
  }
  // Codex puts its working directory in the model prompt; a path under ~/.jevdrive would name jevdrive to every arm.
  const cwd = await mkdtemp(join(tmpdir(), "gui-bench-"));
  const completed = new Set<string>();
  if (mode === "--resume") {
    const lines = (await Bun.file(join(path, "results.jsonl")).text()).split("\n").filter(Boolean);
    for (const line of lines) {
      const r = JSON.parse(line);
      if (r.task !== task.id || r.model !== MODEL || r.effort !== EFFORT || !ARMS.includes(r.arm)) throw new Error("Resume data does not match the requested task and arms.");
      if (r.valid) {
        const original = r.runDir ?? join(path, `${task.id}-${r.repeat}-${r.arm}`);
        const saved = await Bun.file(join(original, "invocation.json")).json();
        if (saved.args?.at(-1) !== task.prompt) throw new Error("Cannot resume with a changed task prompt.");
        completed.add(`${r.repeat}:${r.arm}`);
      }
    }
  } else {
    await mkdir(path, { mode: 0o700 }); // refuse to mix with a previous batch
  }
  await preflight(cwd);
  await useDaemonFor("cua-driver");
  await task.preflight?.();
  if (mode === "--preflight") return;
  for (let i = 0; i < REPEATS; i++) {
    for (let j = 0; j < ARMS.length; j++) {
      if (await Bun.file(join(path, "STOP")).exists()) {
        console.log("Stopped before next sample.");
        return;
      }
      const arm = ARMS[(i + j + (task.browser ? 0 : 1)) % ARMS.length]!;
      if (RUN_ARMS.includes(arm) && !completed.has(`${i + 1}:${arm}`)) await sample(task, arm, i + 1, path, cwd);
    }
  }
}

try { await main(); }
catch (e) { console.error(e instanceof cua.CuaError ? `Cua ${e.tool} failed (raw window data suppressed).` : String(e)); process.exitCode = 1; }
finally {
  await cua.shutdown();
  process.exit(process.exitCode ?? 0); // a task's local fixture server would keep the process alive
}
