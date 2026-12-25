// `jevdrive setup`: one command from zero to working, safe to re-run.
//  1. The driver: Poltergeist, jevdrive's build of Cua Driver (Apple Silicon: a pinned, checksummed
//     GitHub release signed with one certificate), else Cua's official installer (after showing the command).
//  2. macOS permissions for the driver app (its own `permissions grant` flow).
//  3. The driver daemon: running, optionally with the grant that lets jevdrive use your own browser.
//  4. TypeSafe API key: checked with one tiny Jev call, saved to ~/.jevdrive/config.json (0600).
//  5. MCP server registered with each installed agent through its own CLI (Claude Code, Codex /
//     ChatGPT desktop, Pi), and the jevdrive skill linked where those agents look for skills.
// Human-readable progress goes to stderr; a JSON summary goes to stdout.
import { existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, renameSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { createInterface } from "node:readline/promises";
import { choice } from "@typesafe-ai/sdk";
import { configPath, jevdriveHome, readConfig, writeConfig } from "./config";
import { createTypeSafeClient } from "./decide/client";
import { JEV_MODEL } from "./decide/jev";
import { sleep, which } from "./util/rt";
import { checkOwnBrowser } from "./surface/browser";
import { CHROMIUM_BROWSERS, frontmostRunningBrowser, resolveBrowser, type BrowserApp } from "./surface/browsers";
import { shutdown as closeCua, daemonApp, daemonArgs, daemonHasGrant, installedDriver, DRIVERS } from "./driver/cua";

const MIN_CUA = [0, 73, 7]; // the daemon version tested with the pinned @trycua/cua-driver SDK
/** Cua 0.85 (Dec 23) removed browser_click, browser_type and the other browser tools jevdrive calls. Where
 * Poltergeist doesn't run (Intel Macs), the last release that has them is installed. */
const LAST_CUA = "0.84.1", NO_BROWSER_TOOLS = [0, 85];
const INSTALL_CMD =
  process.platform === "win32"
    ? `$env:CUA_DRIVER_RS_VERSION="${LAST_CUA}"; irm https://cua.ai/driver/install.ps1 | iex`
    : `curl -fsSL https://cua.ai/driver/install.sh | CUA_DRIVER_RS_VERSION=${LAST_CUA} bash`;

export interface SetupOptions {
  yes: boolean; // answer "yes" to every question (non-interactive)
  dryRun: boolean; // report what would change; change nothing
  ownBrowser: boolean; // check the frontmost browser now (the daemon may use your browser by default)
  noOwnBrowser?: boolean; // the daemon may not use your own browser profile (saved; undo with --own-browser)
  browsers?: string[]; // set up these browsers for use with your logins (asked interactively when not given)
  agents?: string[]; // limit to these agents: claude, codex, pi
}

type Status = "ok" | "changed" | "skipped" | "failed" | "would-change";
interface StepResult {
  step: string;
  status: Status;
  detail: string;
}

const home = homedir();
const say = (s = "") => process.stderr.write(s + "\n");
const mark: Record<Status, string> = { ok: "✓", changed: "✓", skipped: "·", failed: "✗", "would-change": "→" };

/**
 * The daemon passes its environment to every app it launches. Started from a terminal inside an
 * Electron app (VS Code, Cursor, T3 Code), it inherits ELECTRON_RUN_AS_NODE=1, and then every Electron
 * app it launches (VS Code, Slack, Notion) runs as plain Node and quits without a window.
 */
function daemonEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const k of Object.keys(env)) if (k.startsWith("ELECTRON_")) delete env[k];
  return env;
}

function run(cmd: string[], opts: { inherit?: boolean; env?: NodeJS.ProcessEnv } = {}) {
  const p = spawnSync(cmd[0]!, cmd.slice(1), {
    stdio: opts.inherit ? "inherit" : ["ignore", "pipe", "pipe"],
    encoding: "utf8",
    env: opts.env ?? process.env,
  });
  return { code: p.status ?? (p.error ? 1 : 0), out: p.stdout ?? "", err: p.stderr ?? (p.error ? String(p.error) : "") };
}

export async function setup(o: SetupOptions): Promise<StepResult[]> {
  const results: StepResult[] = [];
  const rl = process.stdin.isTTY && !o.yes ? createInterface({ input: process.stdin, output: process.stderr }) : undefined;
  const ask = async (q: string, dflt = true): Promise<boolean> => {
    if (o.yes) return true;
    if (!rl) return false; // not interactive and no --yes: never change things silently
    const a = (await rl.question(`${q} ${dflt ? "[Y/n]" : "[y/N]"} `)).trim().toLowerCase();
    return a === "" ? dflt : a.startsWith("y");
  };
  const record = (step: string, status: Status, detail: string) => {
    results.push({ step, status, detail });
    say(`${mark[status]} ${step}: ${detail}`);
  };

  say(`jevdrive setup${o.dryRun ? " (dry run: nothing will be changed)" : ""}\n`);
  try {
    // 1. Driver ------------------------------------------------------------------------------
    let cua = findCua();
    const polt = DRIVERS[0]!, oldBuild = DRIVERS[1]!;
    if (process.platform === "darwin" && process.arch === "arm64") {
      const installedVersion = appVersion(polt.path);
      if (!installedVersion || older(installedVersion, POLTERGEIST.version)) {
        const update = !!installedVersion;
        say(update
          ? `Poltergeist ${installedVersion} is older than ${POLTERGEIST.version}, which this jevdrive needs.\n`
          : `jevdrive runs on Poltergeist, its own build of Cua Driver (MIT; source: ${POLTERGEIST.source}).\nIt installs to ${polt.path}, downloaded from GitHub and checked against a pinned SHA-256 and its signing certificate.\n`);
        if (o.dryRun) record("Poltergeist", "would-change", `would ${update ? "update to" : "install"} ${POLTERGEIST.version}`);
        else if (await ask(update ? "Update it now?" : "Install it now?")) {
          await closeCua().catch(() => {});
          for (const d of [polt, oldBuild]) if (existsSync(d.bin)) run([d.bin, "stop"]);
          const r = await installPoltergeist(polt.path, update);
          record("Poltergeist", r.ok ? "changed" : "failed", r.message);
          if (r.ok && existsSync(oldBuild.path)) say(`The earlier jevdrive build at ${oldBuild.path} is no longer used; you can delete it.`);
          cua = findCua();
        } else record("Poltergeist", "skipped", cua ? `using ${installedDriver()?.shown ?? cua}` : "not installed");
      }
    }
    if (!cua) {
      say(`Cua Driver is not installed. jevdrive is built on it. Cua's official installer is:\n\n    ${INSTALL_CMD}\n`);
      say("It installs CuaDriver.app, may add cua-driver to Claude Code / Codex / Cursor MCP configs, and has telemetry on by default (`cua-driver telemetry disable`).");
      if (o.dryRun) record("Cua Driver", "would-change", "would run the installer above");
      else if (await ask("Run it now?")) {
        const r = run(["bash", "-c", INSTALL_CMD], { inherit: true });
        cua = findCua();
        if (r.code !== 0 || !cua) return done(record("Cua Driver", "failed", "installer did not finish; run it yourself, then re-run setup"));
        record("Cua Driver", "changed", `installed (${cua})`);
      } else return done(record("Cua Driver", "skipped", "not installed; install it, then re-run setup"));
    }
    if (!cua) return results;
    const c: string = cua;
    const version = /\d+(?:\.\d+)+/.exec(run([c, "--version"]).out)?.[0] ?? "";
    if (!atLeast(version, MIN_CUA)) {
      record("Cua Driver", "failed", `version ${version || "?"} is older than ${MIN_CUA.join(".")}; install ${LAST_CUA}: ${INSTALL_CMD}`);
    } else if (installedDriver() !== polt && atLeast(version, NO_BROWSER_TOOLS)) {
      record("Cua Driver", "failed", `version ${version} has no browser tools jevdrive can use (removed in 0.85), so browser tasks would fail; install ${LAST_CUA}: ${INSTALL_CMD}`);
    } else if (!results.some((r) => r.step === "Cua Driver" || r.step === "Poltergeist")) {
      record("Driver", "ok", installedDriver() === polt ? `Poltergeist ${appVersion(polt.path)} (Cua Driver ${version})` : `${installedDriver()?.shown ?? "Cua Driver"} (Cua ${version})`);
    }

    // 2. macOS permissions -------------------------------------------------------------------
    if (process.platform === "darwin") {
      const perm = run([c, "permissions", "status"]).out;
      const on = (perm.match(/✅ on/g) ?? []).length;
      const app = installedDriver()?.shown ?? "CuaDriver";
      if (on >= 2) record("macOS permissions", "ok", `Accessibility and Screen Recording are on for ${app}`);
      else if (o.dryRun) record("macOS permissions", "would-change", `would ask macOS for ${app}'s permissions`);
      else if (await ask(`${app} needs Accessibility and Screen Recording. Walk through granting them now?`)) {
        run([c, "permissions", "grant"], { inherit: true });
        const again = (run([c, "permissions", "status"]).out.match(/✅ on/g) ?? []).length;
        record("macOS permissions", again >= 2 ? "changed" : "failed", again >= 2 ? "granted" : "still missing; run `jevdrive setup` again");
      } else record("macOS permissions", "skipped", "run `jevdrive setup` again later");
    }

    // 3a. Which of your browsers jevdrive may use, with your logins ---------------------------
    // Using your own browser is the default; --no-own-browser turns it off (saved for the daemon jevdrive
    // starts on demand), --own-browser or --browser turns it back on.
    const grant = o.noOwnBrowser ? false : o.ownBrowser || !!o.browsers?.length ? true : readConfig().own_browser !== false;
    if (!o.dryRun && (readConfig().own_browser !== false) !== grant) {
      const cfg = readConfig();
      if (grant) delete cfg.own_browser;
      else cfg.own_browser = false;
      writeConfig(cfg);
    }
    const installed = installedBrowsers();
    let chosen: BrowserApp[] = [];
    if (!grant) {
      record("Your browser", "skipped", "off (--no-own-browser): browser tasks use a separate browser without your logins; `jevdrive setup --own-browser` turns it back on");
    } else if (o.browsers?.length) {
      for (const n of o.browsers) {
        const b = resolveBrowser(n);
        if (b) chosen.push(b);
        else record("Your browser", "failed", `"${n}" is not a supported browser (Chrome, Brave, Edge, Chromium, Vivaldi, Opera)`);
      }
    } else if (!o.ownBrowser && installed.length === 0) {
      record("Your browser", "skipped", "no Chromium browser installed (Chrome, Brave, Edge, Chromium, Vivaldi, Opera); browser tasks use a separate browser without your logins");
    } else if (!o.ownBrowser && o.dryRun) {
      record("Your browser", "would-change", `would ask which to use with your logins: ${installed.map((b) => b.name).join(", ")}`);
    } else if (!o.ownBrowser && rl) {
      const front = (await frontmostRunningBrowser().catch(() => undefined)) ?? installed[0]!;
      const dflt = Math.max(0, installed.findIndex((b) => b.bundleId === front.bundleId)) + 1;
      say("\nWhich browser should jevdrive use, with your logins? (Without one, browser tasks run in a separate browser that has no logins.)");
      installed.forEach((b, i) => say(`  ${i + 1}. ${b.name}`));
      const a = (await rl.question(`Numbers separated by commas, "all", or "none" [${dflt}]: `)).trim().toLowerCase();
      if (a === "all") chosen = installed;
      else if (a === "none" || a === "n") chosen = [];
      else if (a === "") chosen = [installed[dflt - 1]!];
      else chosen = [...new Set(a.split(/[\s,]+/).map((x) => installed[Number(x) - 1]).filter((b): b is BrowserApp => !!b))];
      if (!chosen.length) record("Your browser", "skipped", "none chosen; add one later with `jevdrive setup --browser <name>`");
    } else if (!o.ownBrowser) {
      record("Your browser", "skipped", "not asked (non-interactive); add one with `jevdrive setup --browser <name>`");
    }

    // 3. Daemon ------------------------------------------------------------------------------
    const running = () => run([c, "status"]).out.includes("is running");
    const startArgs = daemonArgs(grant);
    const start = async () => {
      // Through LaunchServices, so macOS attributes the grants to the driver app (as Cua's SDK does).
      const appName = daemonApp();
      if (process.platform === "darwin" && appName) {
        run(["open", "-n", "-g", "-a", appName, "--args", ...startArgs], { env: daemonEnv() });
      } else {
        spawn(c, startArgs, { stdio: "ignore", detached: true, env: daemonEnv() }).unref();
      }
      for (let i = 0; i < 60 && !running(); i++) await sleep(250);
      return running();
    };
    // The grant is given at start only; the running daemon's command line says whether it has it.
    const has = running() ? daemonHasGrant() : undefined;
    if (running() && (has === grant || (has === undefined && !grant))) {
      record("Driver daemon", "ok", grant ? "running, may use your browser" : "running");
    } else if (running()) {
      const what = grant ? "so jevdrive can use your browser and its logins" : "without access to your browser";
      if (o.dryRun) record("Driver daemon", "would-change", `would restart it ${what}`);
      else if (await ask(`Restart the driver daemon ${what}? Other agents using it lose their session.`)) {
        run([c, "stop"]);
        for (let i = 0; i < 40 && running(); i++) await sleep(250);
        record("Driver daemon", (await start()) ? "changed" : "failed", `restarted \`${installedDriver()?.open ?? "cua-driver"} ${startArgs.join(" ")}\``);
      } else record("Driver daemon", "skipped", grant ? "running without access to your browser" : "running with access to your browser");
    } else if (o.dryRun) {
      record("Driver daemon", "would-change", `would start \`${installedDriver()?.open ?? "cua-driver"} ${startArgs.join(" ")}\``);
    } else {
      record("Driver daemon", (await start()) ? "changed" : "failed", `started \`${installedDriver()?.open ?? "cua-driver"} ${startArgs.join(" ")}\``);
    }

    // 3b. Your browser: attach once, the way a run does, so a blocked permission shows up now and not on
    // the user's first task. macOS 27+ blocks reading the browser's profile folder until the user turns
    // the browser on for the driver app (Privacy & Security); the daemon must then restart to pick it up.
    for (const target of grant && !o.dryRun && running() ? (chosen.length ? chosen : o.ownBrowser ? [undefined] : []) : []) {
      say(`\nChecking ${target?.name ?? "your browser"}. It may ask "Allow remote debugging?": click Allow.`);
      let check = await checkOwnBrowser(target?.name);
      // A chosen browser that isn't open: open it and wait for its window.
      if (target && !check.ok && /no open window|is running/.test(check.message)) {
        run(["open", "-b", target.bundleId]);
        for (let i = 0; i < 20 && !check.ok && /no open window|is running/.test(check.message); i++) {
          await sleep(750);
          check = await checkOwnBrowser(target.name);
        }
      }
      if (!check.ok && check.needsUser && /profile folder/.test(check.message)) {
        say(`\n${check.message}\n`);
        if (process.platform === "darwin") run(["open", "x-apple.systempreferences:com.apple.preference.security?Privacy"]);
        if (await ask(`Turned ${check.browser} on for ${installedDriver()?.shown ?? "the driver"}? Restart the daemon and check again?`)) {
          await closeCua();
          run([c, "stop"]);
          for (let i = 0; i < 40 && running(); i++) await sleep(250);
          if (await start()) check = await checkOwnBrowser(check.browser);
        }
      }
      await closeCua();
      record(`Your browser${check.browser ? ` (${check.browser})` : ""}`, check.ok ? "ok" : check.needsUser ? "failed" : "skipped", check.message.slice(0, 400));
    }

    // 4. API key -----------------------------------------------------------------------------
    const saved = readConfig().typesafe_api_key;
    let key = process.env.TYPESAFE_API_KEY || saved;
    let from = process.env.TYPESAFE_API_KEY ? "environment" : saved ? "config" : "";
    if (!key && !o.dryRun) {
      key = await readSecret("TypeSafe API key (from typesafe.ai; input hidden): ");
      from = "prompt";
    }
    if (!key) {
      record("TypeSafe API key", o.dryRun ? "would-change" : "failed", o.dryRun ? "would ask for it" : "none given. Get one at https://typesafe.ai, then re-run setup or set TYPESAFE_API_KEY");
    } else {
      const check = await checkKey(key);
      if (!check.ok) record("TypeSafe API key", "failed", `rejected: ${check.error} (check your key at https://typesafe.ai)`);
      else if (key === saved) record("TypeSafe API key", "ok", `works (${check.ms} ms), saved in ${configPath()}`);
      else if (o.dryRun) record("TypeSafe API key", "would-change", `works; would save it to ${configPath()}`);
      else {
        writeConfig({ ...readConfig(), typesafe_api_key: key });
        record("TypeSafe API key", "changed", `works (${check.ms} ms); saved to ${configPath()} (only you can read it), from ${from}`);
      }
    }

    // 5. Agents ------------------------------------------------------------------------------
    const launch = mcpLaunch();
    say(`\njevdrive MCP server command: ${[launch.command, ...launch.args].join(" ")}`);
    const want = (name: string) => !o.agents || o.agents.includes(name);
    for (const agent of AGENTS.filter((a) => want(a.name))) {
      const bin = which(agent.bin);
      if (!bin) {
        record(`${agent.label} MCP`, "skipped", `${agent.bin} not found`);
        continue;
      }
      const current = agent.get(bin);
      if (current?.includes(launch.args[0]!)) {
        record(`${agent.label} MCP`, "ok", "already registered");
        if (agent.name === "codex") codexServerSettings(o.dryRun, record);
        continue;
      }
      if (o.dryRun) {
        record(`${agent.label} MCP`, "would-change", current ? "would replace the existing jevdrive entry" : "would register jevdrive");
        continue;
      }
      if (current) agent.remove(bin);
      const r = run([bin, ...agent.add, "--", launch.command, ...launch.args]);
      record(`${agent.label} MCP`, r.code === 0 ? "changed" : "failed", r.code === 0 ? "registered jevdrive" : (r.err || r.out).trim().slice(0, 300));
      if (r.code === 0 && agent.name === "codex") codexServerSettings(o.dryRun, record);
    }

    // Skill: one copy in ~/.jevdrive/skills, linked where agents look (as Cua does for its skill).
    const skillSrc = new URL("../skills/jevdrive/SKILL.md", import.meta.url).pathname;
    const skillDir = join(jevdriveHome(), "skills", "jevdrive");
    if (!o.dryRun) {
      mkdirSync(skillDir, { recursive: true });
      writeFileSync(join(skillDir, "SKILL.md"), readFileSync(skillSrc, "utf8"));
    }
    const links = [
      { label: "skill for Pi / Codex (~/.agents/skills)", path: join(home, ".agents", "skills", "jevdrive"), needs: undefined as string | undefined },
      { label: "skill for Claude Code (~/.claude/skills)", path: join(home, ".claude", "skills", "jevdrive"), needs: join(home, ".claude") },
    ];
    for (const l of links) {
      if ((l.needs && !existsSync(l.needs)) || (!want("claude") && l.path.includes(".claude")) || (!want("pi") && !want("codex") && l.path.includes(".agents"))) {
        record(l.label, "skipped", "agent not present");
        continue;
      }
      const state = linkState(l.path, skillDir);
      if (state === "ours") record(l.label, "ok", "linked");
      else if (state === "foreign") record(l.label, "skipped", `${l.path} exists and is not jevdrive's; left alone`);
      else if (o.dryRun) record(l.label, "would-change", `would link ${l.path}`);
      else {
        mkdirSync(dirname(l.path), { recursive: true });
        symlinkSync(skillDir, l.path);
        record(l.label, "changed", `linked ${l.path}`);
      }
    }

    say("\nNext: restart your agents (ChatGPT desktop: quit and reopen; it reads Codex's MCP config) so they load jevdrive.");
    say("Try: jevdrive run \"Open the Bluetooth page\" --app \"System Settings\"");
    say("To add another browser later: jevdrive setup --browser <name> (Chrome, Brave, Edge, ...)");
    return results;
  } finally {
    rl?.close();
  }

  function done(_: void) {
    return results;
  }
}

// ---- pieces ------------------------------------------------------------------------------------

/** jevdrive's Cua build, when installed: jevdrive's driver talks to its daemon (driver/cua.ts). */
const POLTERGEIST = {
  version: "0.1.4",
  url: "https://github.com/awesamarth/poltergeist/releases/download/v0.1.4/Poltergeist-0.1.4-macos-arm64.zip",
  sha256: "29c25ac2d1c94a4b9d60be725d31a61475fdffac1e7cc243a2e4d668796e40f8",
  // SHA-1 of the "Poltergeist (awesamarth)" signing certificate: every release is signed with it, so macOS
  // keeps the app's permissions across updates.
  certificate: "7cde2d3a21a63adf6025a36e3ad377cb2ea2d119",
  source: "https://github.com/awesamarth/poltergeist",
};

/** An app's CFBundleShortVersionString, or undefined when it isn't installed. */
function appVersion(app: string): string | undefined {
  if (!existsSync(app)) return undefined;
  const v = run(["plutil", "-extract", "CFBundleShortVersionString", "raw", "-o", "-", `${app}/Contents/Info.plist`]).out.trim();
  return v || "0";
}
const older = (a: string, b: string) => !atLeast(a, b.split(".").map((x) => parseInt(x, 10)));

/** Download Poltergeist, check its SHA-256 and signing certificate, put it at `target`. Replaces an
 * existing app only when `replace` (an update), and only after the new one verified.
 * JEVDRIVE_POLTERGEIST_ZIP: a local zip to install instead of the download (testing a release). */
export async function installPoltergeist(target: string, replace = false): Promise<{ ok: boolean; message: string }> {
  const dir = mkdtempSync(join(tmpdir(), "jevdrive-poltergeist-"));
  try {
    const local = process.env.JEVDRIVE_POLTERGEIST_ZIP;
    let zip: Buffer;
    if (local) zip = readFileSync(local);
    else {
      const res = await fetch(POLTERGEIST.url);
      if (!res.ok) return { ok: false, message: `download failed (HTTP ${res.status}): ${POLTERGEIST.url}` };
      zip = Buffer.from(await res.arrayBuffer());
    }
    const sum = createHash("sha256").update(zip).digest("hex");
    if (sum !== POLTERGEIST.sha256) return { ok: false, message: `checksum mismatch (got ${sum}); not installed` };
    const file = join(dir, "poltergeist.zip");
    writeFileSync(file, zip);
    if (run(["ditto", "-x", "-k", file, dir]).code !== 0) return { ok: false, message: "could not unpack the download" };
    const app = join(dir, "Poltergeist.app");
    const sig = run(["codesign", "--verify", "--deep", "--strict", `-R=certificate leaf = H"${POLTERGEIST.certificate}"`, app]);
    if (sig.code !== 0) return { ok: false, message: `the app is not signed with Poltergeist's certificate: ${sig.err.trim().slice(0, 200)}` };
    if (existsSync(target) && !replace) return { ok: false, message: `${target} already exists; left alone` };
    // Copy next to the target first, then swap: a failed copy leaves the old app in place.
    const next = `${target}.new`, old = `${target}.old`;
    rmSync(next, { recursive: true, force: true });
    const copy = run(["ditto", app, next]);
    if (copy.code !== 0) {
      rmSync(next, { recursive: true, force: true });
      return { ok: false, message: `could not write ${target} (${copy.err.trim().slice(0, 160)}); copy it there yourself from ${POLTERGEIST.url}` };
    }
    rmSync(old, { recursive: true, force: true });
    if (existsSync(target)) renameSync(target, old);
    renameSync(next, target);
    rmSync(old, { recursive: true, force: true });
    run(["/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister", "-f", target]);
    return { ok: true, message: `${replace ? "updated to" : "installed"} Poltergeist ${POLTERGEIST.version} at ${target}` };
  } catch (e) {
    return { ok: false, message: `download failed: ${e instanceof Error ? e.message : String(e)}` };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function findCua(): string | undefined {
  const candidates = [
    installedDriver()?.bin,
    which("cua-driver"),
    join(home, ".local", "bin", "cua-driver"),
    "/Applications/CuaDriver.app/Contents/MacOS/cua-driver",
  ];
  return candidates.find((p): p is string => !!p && existsSync(p));
}

export function atLeast(v: string, min: number[]): boolean {
  const parts = v.split(".").map((x) => parseInt(x, 10));
  for (let i = 0; i < min.length; i++) {
    const a = parts[i] ?? 0;
    if (Number.isNaN(a)) return false;
    if (a !== min[i]) return a > min[i]!;
  }
  return true;
}

/**
 * How agents should start the MCP server. Absolute bun + script path: agents launched from the Dock
 * (ChatGPT desktop) get a minimal PATH where `#!/usr/bin/env bun` would not resolve.
 */
export function mcpLaunch(): { command: string; args: string[] } {
  const bin = which("jevdrive");
  const script = bin ?? resolve(new URL("./cli.ts", import.meta.url).pathname);
  return { command: process.execPath, args: [script, "mcp"] };
}

async function checkKey(apiKey: string): Promise<{ ok: true; ms: number } | { ok: false; error: string }> {
  try {
    const t = performance.now();
    await createTypeSafeClient({ apiKey }).systemOne({
      model: JEV_MODEL,
      state: { note: "jevdrive setup key check" },
      questions: { ok: choice("Is this a setup check?", { yes: null, no: null }) },
    });
    return { ok: true, ms: Math.round(performance.now() - t) };
  } catch (e) {
    return { ok: false, error: (e instanceof Error ? e.message : String(e)).slice(0, 200) };
  }
}

/** Read a line without echoing it (falls back to a plain line when stdin is not a terminal). */
/** Chromium browsers installed on this Mac, in CHROMIUM_BROWSERS order. */
function installedBrowsers(): BrowserApp[] {
  if (process.platform !== "darwin") return [];
  return CHROMIUM_BROWSERS.filter((b) =>
    ["/Applications", join(home, "Applications")].some((d) => existsSync(join(d, `${b.name}.app`))) ||
    run(["mdfind", `kMDItemCFBundleIdentifier == '${b.bundleId}'`]).out.trim() !== "");
}

export async function readSecret(prompt: string): Promise<string> {
  process.stderr.write(prompt);
  if (!process.stdin.isTTY) {
    for await (const line of console) return line.trim();
    return "";
  }
  return new Promise((done) => {
    let buf = "";
    process.stdin.setRawMode(true);
    process.stdin.resume();
    const onData = (d: Buffer) => {
      for (const ch of d.toString("utf8")) {
        if (ch === "\r" || ch === "\n") {
          process.stdin.setRawMode(false);
          process.stdin.pause();
          process.stdin.off("data", onData);
          process.stderr.write("\n");
          return done(buf.trim());
        }
        if (ch === "\u0003") process.exit(130); // Ctrl-C
        if (ch === "\u007f") buf = buf.slice(0, -1);
        else buf += ch;
      }
    };
    process.stdin.on("data", onData);
  });
}

function linkState(path: string, target: string): "missing" | "ours" | "foreign" {
  try {
    const st = lstatSync(path);
    if (st.isSymbolicLink() && resolve(dirname(path), readlinkSync(path)) === target) return "ours";
    return "foreign";
  } catch {
    return "missing";
  }
}

/**
 * Two Codex settings for the jevdrive server, as Codex's own Computer Use plugin has them:
 * - omit_tools_from = ["deferred"]: Codex otherwise shows only the server name and the model looks a
 *   tool up before its first call (~4–6 s per session with gpt-6.2-astra).
 * - default_tools_approval_mode = "approve": otherwise every run_task asks for approval, and a
 *   non-interactive `codex exec` rejects it outright (measured: Codex then fell back to another GUI tool).
 *   jevdrive clicks without asking either way; the skill tells the agent to confirm destructive goals.
 */
const CODEX_SETTINGS: [key: string, value: string][] = [
  ["omit_tools_from", `["deferred"]`],
  ["default_tools_approval_mode", `"approve"`],
];

function codexServerSettings(dryRun: boolean | undefined, record: (step: string, status: Status, detail: string) => void) {
  const path = join(process.env.CODEX_HOME ?? join(home, ".codex"), "config.toml");
  const step = "Codex: jevdrive tools loaded up front, no per-call approval";
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    return record(step, "skipped", `no ${path}`);
  }
  const lines = text.split("\n");
  const start = lines.findIndex((l) => l.trim() === "[mcp_servers.jevdrive]");
  if (start === -1) return record(step, "skipped", "no [mcp_servers.jevdrive] table");
  let end = lines.findIndex((l, i) => i > start && /^\s*\[/.test(l));
  if (end === -1) end = lines.length;
  const table = lines.slice(start + 1, end);
  const missing = CODEX_SETTINGS.filter(([k]) => !table.some((l) => new RegExp(`^\\s*${k}\\s*=`).test(l)));
  if (!missing.length) return record(step, "ok", "already set");
  const add = missing.map(([k, v]) => `${k} = ${v}`);
  if (dryRun) return record(step, "would-change", `would add ${add.join(", ")} to ${path}`);
  lines.splice(start + 1, 0, ...add);
  writeFileSync(path, lines.join("\n"));
  record(step, "changed", `${add.join(", ")} in ${path}`);
}

interface Agent {
  name: string;
  label: string;
  bin: string;
  add: string[]; // args before `--` and the server command
  get: (bin: string) => string | undefined; // current jevdrive entry, if any
  remove: (bin: string) => void;
}

const AGENTS: Agent[] = [
  {
    name: "claude",
    label: "Claude Code",
    bin: "claude",
    add: ["mcp", "add", "--scope", "user", "jevdrive"],
    get: (bin) => {
      const r = run([bin, "mcp", "get", "jevdrive"]);
      return r.code === 0 ? r.out : undefined;
    },
    remove: (bin) => void run([bin, "mcp", "remove", "--scope", "user", "jevdrive"]),
  },
  {
    name: "codex",
    label: "Codex / ChatGPT desktop",
    bin: "codex",
    add: ["mcp", "add", "jevdrive"],
    get: (bin) => {
      const r = run([bin, "mcp", "get", "jevdrive"]);
      return r.code === 0 ? r.out : undefined;
    },
    remove: (bin) => void run([bin, "mcp", "remove", "jevdrive"]),
  },
  {
    name: "pi",
    label: "Pi",
    bin: "pi",
    add: ["mcp", "add", "jevdrive"],
    get: () => {
      try {
        const cfg = JSON.parse(readFileSync(join(home, ".pi", "agent", "mcp.json"), "utf8"));
        const e = cfg?.mcpServers?.jevdrive;
        return e ? JSON.stringify(e) : undefined;
      } catch {
        return undefined;
      }
    },
    remove: (bin) => void run([bin, "mcp", "remove", "jevdrive"]),
  },
];
