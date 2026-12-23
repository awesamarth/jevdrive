#!/usr/bin/env bun
// jevdrive CLI. Results are JSON on stdout. Exit 1 on errors, 0 on normal outcomes.
import { parseArgs } from "node:util";
import { cleanRuns, listRuns, loadRun, requestStop, resumeRun, startRun, summarize } from "./loop/run";
import { shutdown } from "./driver/cua";
import { loadKeyIntoEnv } from "./config";
// Static imports: a bundler can give a dynamically imported module its own copy of shared modules,
// and a second copy of the Cua driver module means a second session that exit cleanup never ends.
import { readSecret, setup } from "./setup";
import { serveMcp } from "./mcp";
import { batch, readPage } from "./page";
import { serveVoice, simulate } from "./voice/serve";
import { signIn, signedInAs } from "./voice/signin";
import { brainState, isKind, listModels, setBrain, KINDS, KEY_KINDS } from "./voice/models";
import { keychainSet } from "./voice/keychain";
import { behaviour } from "./voice/planner";

loadKeyIntoEnv();

const USAGE = `jevdrive: cheap, fast computer use. Jev decides, Cua Driver acts.

Usage:
  jevdrive run <goal> --app <name|bundle-id> [--window <title part>] [--max-steps N]
  jevdrive run <goal> --url <url> [--app Brave|Chrome|Edge] [--browser isolated|mine] [--tab new|current] [--max-steps N]
  jevdrive run <goal> --app Brave                    (your Brave, current tab; same for Chrome/Edge)
  jevdrive resume <run_id> [--guidance <text>] [--type <text> [--field <name>] [--submit] [--secret]] [--max-steps N]
  jevdrive status [run_id]
  jevdrive stop <run_id>
  jevdrive setup [--browser brave,chrome] [--no-own-browser] [--yes] [--dry-run] [--agents claude,codex,pi]
                                     install/check Cua Driver, pick your browser(s), save your TypeSafe key, add jevdrive to your agents
  jevdrive clean [--older-than 7d]   delete finished runs (default: older than 7 days)
  jevdrive read-page --app Brave [--window <title>]
  jevdrive batch '<JSON actions>' --app Brave --page-id <id from read-page> [--window <title>]
  jevdrive mcp                  start the MCP stdio server
  jevdrive voice                the voice engine for a UI app (JSON lines on stdin/stdout)
  jevdrive voice --say "<speech>" [--wps 2.5] [--typed] [--json]
                                try it: speak the text word by word (simulated) and watch it work
  jevdrive voice login          sign in with ChatGPT so your plan powers the voice brain
  jevdrive voice models [kind] [--base-url <url>]
                                the models a provider offers (kind: chatgpt, openai, anthropic, openrouter, custom)
  jevdrive voice use <kind> <model> [--base-url <url>]
                                choose the voice brain (custom: any OpenAI-compatible server)
  jevdrive voice prompt         the built-in behaviour prompt (~/.ultraclicky/SYSTEM.md replaces it)
  jevdrive voice key <openai|anthropic|openrouter|custom>
                                save an API key in the macOS Keychain (paste it, then Enter)

Step limit: 12 by default, 1–50 per call. Use resume to continue a handoff or correct an unverified stop.
With --url, --tab current navigates the selected tab in your browser (implies --browser mine).
Otherwise --url opens a new tab in your browser when --app names one (Brave|Chrome|Edge), else starts isolated.
Run accepts --expect-title <exact title> or --expect-url <exact browser URL> to verify completion,
and --input <text> (repeatable) for text the task needs; Jev types it when a field is visible. Not for secrets.
--fill "<field>=<text>" (repeatable) types <text> into the field with that visible name (split at the first =).
--secret types and hands off without a follow-up model read. CLI arguments can still appear
in shell history or process listings; for actual passwords, type them yourself.

Run \`jevdrive setup\` once first.`;

/** `--fill "Web Site=https://example.com/?a=b"` → { field: "Web Site", text: "https://example.com/?a=b" }. */
function fieldInput(spec: string): { field: string; text: string } {
  const at = spec.indexOf("=");
  const field = spec.slice(0, at).trim();
  if (at < 1 || !field || at === spec.length - 1) throw new Error(`--fill needs "<field>=<text>", got ${JSON.stringify(spec)}`);
  return { field, text: spec.slice(at + 1) };
}

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    app: { type: "string" },
    window: { type: "string" },
    "older-than": { type: "string" },
    "max-steps": { type: "string" },
    "expect-title": { type: "string" },
    "expect-url": { type: "string" },
    input: { type: "string", multiple: true },
    fill: { type: "string", multiple: true },
    guidance: { type: "string" },
    url: { type: "string" },
    browser: { type: "string" },
    "page-id": { type: "string" },
    tab: { type: "string" },
    type: { type: "string" },
    field: { type: "string" },
    submit: { type: "boolean" },
    secret: { type: "boolean" },
    help: { type: "boolean", short: "h" },
    yes: { type: "boolean", short: "y" },
    "dry-run": { type: "boolean" },
    "own-browser": { type: "boolean" },
    "no-own-browser": { type: "boolean" },
    agents: { type: "string" },
    say: { type: "string" },
    wps: { type: "string" },
    typed: { type: "boolean" },
    json: { type: "boolean" },
    "base-url": { type: "string" },
  },
});

const [cmd, arg] = positionals;
const maxSteps = values["max-steps"] === undefined ? undefined : Number(values["max-steps"]);
const out = (v: unknown) => console.log(JSON.stringify(v, null, 2));

function parseDuration(s: string): number {
  const m = /^(\d+)\s*(m|h|d)$/.exec(s.trim());
  if (!m) throw new Error(`bad duration "${s}"; use e.g. 30m, 12h, 7d, or 0d for all finished runs`);
  return Number(m[1]) * { m: 60_000, h: 3_600_000, d: 86_400_000 }[m[2] as "m" | "h" | "d"];
}

async function main(): Promise<number> {
  if (values.help || !cmd) {
    console.error(USAGE);
    return cmd ? 0 : 1;
  }
  switch (cmd) {
    case "read-page":
    case "batch": {
      if (!values.app) throw new Error("Specify a running browser with --app");
      const page = { app: values.app, window: values.window };
      if (cmd === "read-page") { out(await readPage(page)); return 0; }
      if (!arg || !values["page-id"]) throw new Error("Give a JSON array of actions and --page-id from read-page");
      const result = await batch({ ...page, page_id: values["page-id"], actions: JSON.parse(arg) });
      out(result);
      return result.status === "stopped" ? 1 : 0;
    }
    case "run": {
      if (!arg || !(values.app || values.url || values.browser)) throw new Error("usage: jevdrive run <goal> --app <name> | --url <url> | --browser isolated|mine");
      if (values.browser && values.browser !== "isolated" && values.browser !== "mine") throw new Error("--browser must be isolated or mine");
      if (values.tab !== undefined && values.tab !== "new" && values.tab !== "current") throw new Error("--tab must be new or current");
      const title = values["expect-title"], url = values["expect-url"];
      if (title !== undefined && url !== undefined) throw new Error("supply only one of --expect-title and --expect-url");
      const r = await startRun({
        goal: arg,
        app: values.app,
        window: values.window,
        url: values.url,
        tab: values.tab,
        browser: values.browser as "isolated" | "mine" | undefined,
        success: title !== undefined ? { window_title_is: title } : url !== undefined ? { url_is: url } : undefined,
        inputs: [...(values.input ?? []).map((text) => ({ text })), ...(values.fill ?? []).map(fieldInput)],
        options: { maxSteps },
      });
      out(summarize(r));
      return r.status === "error" ? 1 : 0;
    }
    case "resume": {
      if (!arg) throw new Error("usage: jevdrive resume <run_id>");
      const type =
        values.type !== undefined ? { text: values.type, field: values.field, submit: values.submit, secret: values.secret } : undefined;
      const r = await resumeRun(arg, { guidance: values.guidance, type }, { maxSteps });
      out(summarize(r));
      return r.status === "error" ? 1 : 0;
    }
    case "status":
      out(arg ? summarize(await loadRun(arg)) : { recent_runs: await listRuns() });
      return 0;
    case "stop":
      if (!arg) throw new Error("usage: jevdrive stop <run_id>");
      await requestStop(arg);
      out({ run_id: arg, stop_requested: true });
      return 0;
    case "setup": {
      const results = await setup({
        yes: !!values.yes,
        dryRun: !!values["dry-run"],
        ownBrowser: !!values["own-browser"],
        noOwnBrowser: !!values["no-own-browser"],
        browsers: values.browser?.split(",").map((b) => b.trim()).filter(Boolean),
        agents: values.agents?.split(",").map((a) => a.trim().toLowerCase()).filter(Boolean),
      });
      out({ setup: results });
      return results.some((r) => r.status === "failed") ? 1 : 0;
    }
    case "clean": {
      out(await cleanRuns(parseDuration(values["older-than"] ?? "7d")));
      return 0;
    }
    case "mcp": {
      await serveMcp();
      return -1; // keep running
    }
    case "voice": {
      if (arg === "login") {
        const r = await signIn();
        out({ signed_in: r.email ?? true, plan_usage: r.planUsage });
        return r.planUsage ? 0 : 1;
      }
      if (arg === "status") {
        out({ chatgpt: signedInAs() ?? "not signed in", ...(await brainState()) });
        return 0;
      }
      if (arg === "prompt") {
        console.log(behaviour("ultraclicky"));
        return 0;
      }
      if (arg === "models") {
        const kind = positionals[2] ?? (await brainState()).kind;
        if (!isKind(kind)) throw new Error(`unknown kind "${kind}"; use one of ${KINDS.join(", ")}`);
        for (const m of await listModels(kind, values["base-url"])) console.log(m.name === m.id ? m.id : `${m.id}  (${m.name})`);
        return 0;
      }
      if (arg === "use") {
        const [, , kind, model] = positionals;
        if (!isKind(kind) || !model) throw new Error(`usage: jevdrive voice use <${KINDS.join("|")}> <model> [--base-url <url>]`);
        out(setBrain(kind, model, values["base-url"]));
        return 0;
      }
      if (arg === "key") {
        const name = positionals[2];
        if (!name || !(KEY_KINDS as readonly string[]).includes(name)) throw new Error(`usage: jevdrive voice key <${KEY_KINDS.join("|")}>`);
        const key = await readSecret(`${name} API key (input hidden): `);
        await keychainSet(name, key);
        out({ saved: name, where: "macOS Keychain (service jevdrive)" });
        return 0;
      }
      if (values.say !== undefined) {
        await simulate(values.say, { wps: values.wps ? Number(values.wps) : undefined, typed: !!values.typed, json: !!values.json });
        return 0;
      }
      await serveVoice();
      return 0;
    }
    default:
      throw new Error(`unknown command: ${cmd}\n\n${USAGE}`);
  }
}

// Ctrl+C or a kill: end the Cua session (it closes isolated browsers this run opened); the exit handler in
// loop/lock.ts then removes this process's locks.
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
  process.once(signal, () => void shutdown().catch(() => {}).finally(() => process.exit(130)));
}

try {
  const code = await main();
  if (code >= 0) {
    await shutdown();
    process.exit(code);
  }
} catch (e) {
  out({ error: e instanceof Error ? e.message : String(e) });
  await shutdown();
  process.exit(1);
}
