// Thin adapter over the driver daemon (Poltergeist, jevdrive's build of Cua Driver; or Cua Driver) via @trycua/cua-driver.
import { existsSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";
// connect() (not create()) so we never fall back to an in-process runtime, which would
// attribute macOS permissions to our process instead of CuaDriver.app.
import { CuaDriver } from "@trycua/cua-driver";
import { sleep, write } from "../util/rt";
import { readConfig } from "../config";

export class CuaError extends Error {
  constructor(
    readonly tool: string,
    readonly payload: unknown,
  ) {
    super(`cua-driver ${tool} failed: ${JSON.stringify(payload)}`);
  }
}

/** A driver app jevdrive can run: Poltergeist (jevdrive's build of Cua Driver), the earlier jevdrive build,
 * or upstream Cua Driver. Each has its own daemon socket. */
export interface DriverApp {
  path: string; // the .app
  open: string; // its name for `open -a`
  bin: string; // its CLI, inside the app
  socket?: string; // undefined: the SDK's default (upstream Cua)
  shown: string; // how macOS lists it in Privacy & Security
}
const caches = join(homedir(), "Library/Caches");
export const DRIVERS: DriverApp[] = [
  { path: "/Applications/Poltergeist.app", open: "Poltergeist", bin: "/Applications/Poltergeist.app/Contents/MacOS/poltergeist-driver", socket: join(caches, "poltergeist/poltergeist.sock"), shown: "Poltergeist" },
  { path: "/Applications/CuaDriverLocal.app", open: "CuaDriverLocal", bin: "/Applications/CuaDriverLocal.app/Contents/MacOS/cua-driver-local", socket: join(caches, "cua-driver-local/cua-driver-local.sock"), shown: "Cua Driver Local" },
  { path: "/Applications/CuaDriver.app", open: "CuaDriver", bin: "/Applications/CuaDriver.app/Contents/MacOS/cua-driver", shown: "CuaDriver" },
];
/** The driver jevdrive uses: the first one installed. */
export const installedDriver = (): DriverApp | undefined => DRIVERS.find((d) => existsSync(d.path));

/** The app macOS lists in Privacy & Security for the daemon jevdrive uses. */
export const DAEMON_APP_NAME = process.env.JEVDRIVE_CUA_SOCKET ? "the Cua daemon" : installedDriver()?.shown ?? "CuaDriver";

let driver: ReturnType<typeof CuaDriver.connect> | undefined;
let traceT0: number | undefined;
let session: Promise<string> | undefined;

/** Whether the daemon may use the user's own browser profile: yes unless `jevdrive setup --no-own-browser`. */
export const grantsOwnBrowser = () => readConfig().own_browser !== false;
/** The daemon's command line (after the binary). */
export const daemonArgs = (grant = grantsOwnBrowser()) => ["serve", ...(grant ? ["--grant", "existing-profile"] : [])];
/** The installed driver app jevdrive starts its daemon from (its `open -a` name). */
export const daemonApp = () => installedDriver()?.open;

/** Start the daemon through LaunchServices, so macOS attributes its permissions to the app, not to us. */
export function launchDaemon(grant = grantsOwnBrowser()): boolean {
  const app = daemonApp();
  if (process.platform !== "darwin" || !app) return false;
  // The daemon passes its environment to the apps it launches; ELECTRON_RUN_AS_NODE (inherited inside
  // VS Code, Cursor, T3 Code) would make every Electron app it opens quit without a window.
  const env = { ...process.env };
  for (const k of Object.keys(env)) if (k.startsWith("ELECTRON_")) delete env[k];
  return spawnSync("open", ["-n", "-g", "-a", app, "--args", ...daemonArgs(grant)], { env, stdio: "ignore" }).status === 0;
}

/** Whether the running daemon was started with the browser-profile grant (read from its command line). */
export function daemonHasGrant(): boolean | undefined {
  const app = daemonApp();
  if (!app) return undefined;
  const ps = spawnSync("ps", ["-axo", "args="], { encoding: "utf8" }).stdout ?? "";
  const line = ps.split("\n").find((l) => l.includes(`/${app}.app/Contents/MacOS/`) && / serve\b/.test(l));
  return line === undefined ? undefined : line.includes("--grant existing-profile");
}

let starting: Promise<void> | undefined;

async function getDriver() {
  if (driver) return driver;
  // The installed driver's daemon (Poltergeist when installed). JEVDRIVE_CUA_SOCKET picks a daemon's
  // socket explicitly (never started by us).
  const explicit = process.env.JEVDRIVE_CUA_SOCKET;
  const socket = explicit || installedDriver()?.socket;
  let d = CuaDriver.connect(socket);
  if (!d.isAvailable() && !explicit && daemonApp()) {
    // Not running: start it (one start for concurrent callers) and wait for its socket.
    starting ??= (async () => {
      if (!launchDaemon()) return;
      for (let i = 0; i < 60 && !CuaDriver.connect(socket).isAvailable(); i++) await sleep(250);
    })().finally(() => { starting = undefined; });
    await starting;
    d = CuaDriver.connect(socket);
  }
  if (!d.isAvailable()) {
    throw new Error(explicit
      ? `No Cua Driver daemon at JEVDRIVE_CUA_SOCKET (${explicit}).`
      : daemonApp()
        ? `The driver's daemon did not start (tried \`open -g -a ${daemonApp()} --args ${daemonArgs().join(" ")}\`). Run \`jevdrive setup\` to check it.`
        : "Cua Driver is not installed. Run `jevdrive setup`.");
  }
  return (driver = d);
}

/** On its first start after an install or update the driver checks its macOS permissions, and answers every
 * call with "try again" (75) until that is done. Opening a session touches no app, so asking again is safe. */
const PERMISSION_CHECK_MS = 5000;
async function openSession(d: Awaited<ReturnType<typeof getDriver>>, label: string): Promise<void> {
  for (const until = performance.now() + PERMISSION_CHECK_MS; ; await sleep(100)) {
    try {
      await d.callTool("start_session", JSON.stringify({ session: label }));
      return;
    } catch (e) {
      const inner = (e as { inner?: { errorCode?: string; message?: string } }).inner;
      if (inner?.errorCode !== "75") throw e;
      if (performance.now() >= until) {
        throw new NeedsUserError(`${DAEMON_APP_NAME} is still waiting for its macOS permissions (Accessibility and Screen Recording). Turn them on in System Settings → Privacy & Security, or run \`jevdrive setup\`. It said: ${inner.message ?? "permissions pending"}`);
      }
    }
  }
}

/**
 * One named Cua session per process. Browser tools need a label, and the agent cursor (on by default)
 * costs time: measured Nov 22, native click+observe median ~910 ms with it vs ~530 ms without, and
 * browser clicks ~0.6–1.5 s vs ~0.3 s. Set JEVDRIVE_CURSOR=1 to show it (e.g. for demos).
 */
function getSession(): Promise<string> {
  if (session) return session;
  const p = (async () => {
    const label = `jevdrive-${process.pid}-${Math.random().toString(36).slice(2, 6)}`;
    const d = await getDriver();
    await openSession(d, label);
    if (process.env.JEVDRIVE_CURSOR !== "1") {
      await d.callTool("set_agent_cursor_enabled", JSON.stringify({ session: label, enabled: false }));
    }
    return label;
  })();
  // A failed start (daemon not running yet) must not be remembered: a long-lived MCP server would
  // otherwise fail every later run with the same error, even after the daemon starts.
  p.catch(() => { if (session === p) forget(); });
  return (session = p);
}

/** Drop the connection and session so the next call connects again (the daemon stopped or restarted). */
function forget() {
  driver = undefined;
  session = undefined;
  inputs = undefined;
}

export async function call<T = any>(tool: string, args: Record<string, unknown> = {}): Promise<T> {
  return (await callWithImages<T>(tool, args)).json;
}

/** A refusal only the user can clear (a macOS permission, a locked screen, a browser prompt): the agent
 * should ask them, not work around it. */
export class NeedsUserError extends Error {}

export async function callWithImages<T = any>(
  tool: string,
  args: Record<string, unknown> = {},
): Promise<{ json: T; images: { mimeType: string; dataBase64: string }[] }> {
  const mine = getSession(), label = await mine;
  const started = performance.now();
  let res;
  try {
    res = await (await getDriver()).callTool(tool, JSON.stringify({ session: label, ...args }));
  } catch (e) {
    // Transport failure (the daemon went away). Reconnect on the next call instead of keeping a dead client.
    if (session === mine) forget();
    throw e;
  }
  const ms = performance.now() - started;
  // Only while that is still our session: a read left over from a task that has finished answers "ended" too,
  // and dropping the session then took it from the next task (its tab was "not a live binding", its test
  // browser was never closed; Dec 23).
  if (res.isError && res.errorCode === "session_ended" && session === mine) {
    // Idle sessions expire (long-lived MCP server); start a fresh one and retry once.
    session = undefined;
    res = await (await getDriver()).callTool(tool, JSON.stringify({ session: await getSession(), ...args }));
  }
  const body = res.structuredJson ?? res.rawJson;
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    parsed = { text: res.text, raw: body.slice(0, 500) };
  }
  // JEVDRIVE_TRACE=1: one stderr line per Cua call (start offset, duration, tool, args head, and for an
  // action what it reported: its effect, or why it was refused).
  if (process.env.JEVDRIVE_TRACE) {
    traceT0 ??= started;
    const p = parsed as { effect?: string; status?: string; error?: { code?: string } } | undefined;
    const outcome = res.isError ? ` -> error ${res.errorCode ?? ""}` : p?.effect || p?.error?.code ? ` -> ${p.effect ?? ""}${p.error?.code ? ` ${p.error.code}` : ""}` : "";
    process.stderr.write(`cua +${Math.round(started - traceT0)}ms ${tool} ${Math.round(ms)}ms ${JSON.stringify(args).slice(0, 90)}${outcome}\n`);
  }
  // macOS blocks input while the screen is locked, the screen saver runs or the display sleeps. Only the
  // user can end that; retrying or rewording (an agent's resume guidance) fails the same way.
  if ((res.isError || body.length < 20000) && (res.errorCode === "screen_locked" || body.includes('"screen_locked"'))) {
    throw new NeedsUserError("The Mac's screen is locked (or the screen saver is on, or the display is asleep), so macOS blocks input to apps. Ask the user to unlock it, then run the task again.");
  }
  if (res.isError) throw new CuaError(tool, { code: res.errorCode, ...(parsed as object) });
  return { json: parsed as T, images: res.images as any };
}

/** Names of the daemon's tools. */
export async function listTools(): Promise<string[]> {
  const inventory = JSON.parse(await (await getDriver()).listToolsJson()) as { tools?: { name: string }[] };
  return (inventory.tools ?? []).map((t) => t.name);
}

let inputs: Promise<Map<string, any>> | undefined;
/** Whether the daemon's `tool` takes the argument `name` (its input schema lists it). */
/** Whether the daemon's `tool` takes the argument `name`; a dotted name looks inside an object
 * argument ("expect.frame"). */
export async function accepts(tool: string, name: string): Promise<boolean> {
  inputs ??= getDriver().then((d) => d.listToolsJson()).then((s) => {
    const tools = (JSON.parse(s) as { tools?: { name: string; input_schema?: any; inputSchema?: any }[] }).tools ?? [];
    return new Map(tools.map((t) => [t.name, t.input_schema ?? t.inputSchema ?? {}]));
  }).catch(() => new Map());
  let schema = (await inputs).get(tool);
  for (const part of name.split(".")) schema = schema?.properties?.[part];
  return !!schema;
}

export async function shutdown(): Promise<void> {
  if (driver && session) {
    const label = await session.catch(() => undefined);
    if (label) await driver.callTool("end_session", JSON.stringify({ session: label })).catch(() => {});
  }
  await driver?.shutdown();
  driver = undefined;
  session = undefined;
  inputs = undefined;
}

export interface WindowRef {
  pid: number;
  window_id: number;
  app_name: string;
  title: string;
}

// Cua's default read budget (1000 ms) truncates slow trees such as System Settings.
const READ_TIMEOUT_MS = 3000;
// Cua walks 250 nodes by default, which cuts web pages mid-article. Jev input is cheap; read more.
const MAX_ELEMENTS = 2000; // Notion: another tab's AX subtree used up the 800-node walk before the test page

export interface WindowState {
  snapshot_id: string;
  tree_markdown?: string;
  tree_diff?: string;
  /** With tree_format "both": the same rows with their on-screen frames (element_index = row [N]). */
  elements?: { element_index: number; role: string; label?: string; value?: string; selected?: boolean; frame?: { x: number; y: number; w: number; h: number } }[];
  window_title?: string;
  truncated?: boolean;
  [k: string]: unknown;
}

/**
 * Launch (in the background) or find an app and return its first on-screen window.
 * `app` is a bundle id (com.apple.calculator) or a display name (Calculator).
 */
/** Apps built on the Chromium Embedded Framework (Spotify, Steam) expose their UI to accessibility only when
 * started with this flag (Spotify: 13 elements without it, 1,713 with; Dec 18). It can't be turned on in a
 * running app, so only a launch jevdrive does itself gets it; a running app stays as it is. */
export function launchArgs(path?: string): string[] {
  return path && existsSync(join(path, "Contents/Frameworks/Chromium Embedded Framework.framework")) ? ["--force-renderer-accessibility"] : [];
}

/** `launch: false`: only a window already open (for reading the screen, which must never open an app). */
export async function openApp(app: string, windowTitle?: string, launch = true): Promise<WindowRef> {
  const isBundleId = /^[\w-]+(\.[\w-]+)+$/.test(app);
  const want = windowTitle?.toLowerCase();
  // launch_app takes ~540 ms even for an app that is already running (list_apps: ~40 ms). If the app is
  // running and already has the wanted window, use it; otherwise launch as before (which also reopens a
  // window for a running app that has none).
  const { apps } = await call<{ apps: { bundle_id?: string; name?: string; pid?: number; running?: boolean; launch_path?: string }[] }>("list_apps");
  const matches = (a: { bundle_id?: string; name?: string }) => isBundleId ? a.bundle_id === app : a.name?.toLowerCase() === app.toLowerCase();
  const running = apps.find((a) => a.running && (a.pid ?? 0) > 0 && matches(a));
  if (running) {
    const w = pickWindow((await call<{ windows: any[] }>("list_windows", { pid: running.pid })).windows, want);
    if (w) return { pid: w.pid, window_id: w.window_id, app_name: w.app_name, title: w.title };
  }
  if (!launch) throw new Error(`${app} has no open window`);
  const args = launchArgs(apps.find(matches)?.launch_path);
  const launched = await call<{ pid: number; name: string }>("launch_app", {
    ...(isBundleId ? { bundle_id: app } : { name: app }),
    ...(args.length ? { additional_arguments: args } : {}),
  });
  for (let i = 0; i < 20; i++) {
    const { windows } = await call<{ windows: any[] }>("list_windows", { pid: launched.pid });
    const w = pickWindow(windows, want);
    if (w) return { pid: w.pid, window_id: w.window_id, app_name: w.app_name, title: w.title };
    await sleep(250);
  }
  const { windows } = await call<{ windows: any[] }>("list_windows", { pid: launched.pid });
  const titles = windows.filter((w) => w.layer === 0).map((w) => w.title);
  throw new Error(want ? `no ${app} window titled like "${windowTitle}"; open windows: ${JSON.stringify(titles)}` : `no window for ${app}`);
}

/**
 * The app's frontmost normal window (with a pid, a higher z_index is further front; verified with two
 * Chrome windows), optionally the frontmost one whose title contains `want`.
 */
export function pickWindow(windows: any[], want?: string): any | undefined {
  // Normal windows (layer 0) and on-screen modal panels (layer 8: kCGModalPanelWindowLevel). A modal is
  // what the user faces and must be answered first: DaVinci Resolve's "Software Update" sits at layer 8
  // over its Project Manager, and with layer 0 only, tasks went to a hidden "New Project" window (Dec 19).
  const named = windows.filter((w) => !want || String(w.title ?? "").toLowerCase().includes(want));
  let normal = named.filter((w) => w.layer === 0 || (w.layer === 8 && w.is_on_screen));
  // None of those on screen: a window the app floats above the normal layer is the one the user sees (Resolve's
  // Project Manager is on layer 4). Below the Dock's layer (20), and big enough not to be a tool palette.
  if (!normal.some((w) => w.is_on_screen)) {
    const floating = named.filter((w) => w.is_on_screen && w.layer > 0 && w.layer < 20 && (w.bounds?.width ?? 0) >= 300 && (w.bounds?.height ?? 0) >= 200);
    if (floating.length) normal = floating;
  }
  normal = normal
    .sort((a, b) => Number(b.is_on_screen) - Number(a.is_on_screen) || (b.layer ?? 0) - (a.layer ?? 0) || (b.z_index ?? -1) - (a.z_index ?? -1));
  return normal[0];
}

/** The running apps (not the installed ones: that scans the disk, ~50 ms). `active`: the one in front. */
export async function runningApps(): Promise<{ name: string; bundle_id?: string; pid?: number; running?: boolean; active?: boolean }[]> {
  const only = (await accepts("list_apps", "running_only")) ? { running_only: true } : {};
  return (await call<{ apps: any[] }>("list_apps", only)).apps.filter((a) => a.running);
}

/** Is this process the frontmost app (the one the user is looking at)? */
export async function isFrontmost(pid: number): Promise<boolean> {
  const apps = await runningApps().catch(() => []);
  return apps.some((a) => a.pid === pid && a.active === true);
}

/** Is this window still there? */
export async function windowExists(win: WindowRef): Promise<boolean> {
  try {
    const { windows } = await call<{ windows: any[] }>("list_windows", { pid: win.pid });
    return windows.some((w) => w.window_id === win.window_id);
  } catch {
    return false;
  }
}

/** Save a PNG of the window to `path`. Returns the path, or undefined if capture failed. */
export async function screenshot(win: WindowRef, path: string): Promise<string | undefined> {
  try {
    const { images } = await callWithImages("get_window_state", {
      pid: win.pid,
      window_id: win.window_id,
      include_screenshot: true,
      include_accessibility_tree: false,
    });
    const img = images[0];
    if (!img?.dataBase64) return undefined;
    await write(path, Buffer.from(img.dataBase64, "base64"));
    return path;
  } catch {
    return undefined;
  }
}

/** Windows whose whole tree is over the read limit: what comes last was cut off (Spotify's open queue, after a long
 * playlist; Dec 24). From then on only the part of their web content in view is read: complete, and faster. */
const tooBig = new Set<number>();

export async function observe(win: WindowRef, opts: { screenshot?: boolean } = {}): Promise<WindowState> {
  const s = await readWindow(win, opts);
  if (!s.truncated || tooBig.has(win.window_id) || !(await accepts("get_window_state", "web_viewport_only"))) return s;
  tooBig.add(win.window_id);
  return readWindow(win, opts);
}

const inViewOnly = (win: WindowRef) => (tooBig.has(win.window_id) ? { web_viewport_only: true } : {});

function readWindow(win: WindowRef, opts: { screenshot?: boolean }): Promise<WindowState> {
  return call<WindowState>("get_window_state", {
    ...inViewOnly(win),
    pid: win.pid,
    window_id: win.window_id,
    include_screenshot: opts.screenshot ?? false,
    timeout_ms: READ_TIMEOUT_MS,
    max_elements: MAX_ELEMENTS,
    tree_format: "both", // frames: which list items are on screen (a list's tree also holds off-screen ones)
  });
}

interface ActStep {
  ok: boolean;
  phase?: string;
  message?: string;
  refound?: string;
}

/** Retry only an explicit action refusal, not a failed observation after an action ran. */
export function isStaleElementRefusal(step?: ActStep): boolean {
  return step?.ok === false && step.phase === "action" && /^element_token is stale\b/i.test(step.message ?? "");
}

export interface ActResult {
  ok: boolean;
  steps: ActStep[];
  state?: WindowState;
  raw: any;
}

/** Click one element and read the full window back in the same call. */
export async function clickAndObserve(win: WindowRef, elementToken: string, tool: "click" | "double_click" = "click"): Promise<ActResult> {
  let raw: any;
  try {
    raw = await call("run_steps", {
      pid: win.pid,
      window_id: win.window_id,
      // No post-action wait (Cua waits up to 300 ms for a new window or menu on every click): the caller
      // re-reads until the tree changes, so an instant effect costs nothing extra.
      steps: [{ tool, args: { pid: win.pid, window_id: win.window_id, element_token: elementToken, post_action_wait: "none" } }],
      // Full read (not a diff): the decision model needs the whole current tree.
      observe: { ...inViewOnly(win), since: null, timeout_ms: READ_TIMEOUT_MS, max_elements: MAX_ELEMENTS, tree_format: "both" },
    });
  } catch (e) {
    // A failed step comes back as a tool error; its report (and a fresh read) is in the payload.
    if (!(e instanceof CuaError)) throw e;
    raw = e.payload;
  }
  return { ok: raw?.ok === true, steps: raw?.steps ?? [], state: raw?.observation?.state, raw };
}
