// API keys for the voice brain in the macOS Keychain (login keychain, service "jevdrive", one item per
// key name: "openai", "anthropic", "openrouter", "custom"). Written and read with /usr/bin/security:
// an item it creates trusts it, so reading needs no dialog. The key goes to `security -i` on stdin,
// never on a command line (where `ps` would show it).
import { execFile, spawn } from "node:child_process";

const SERVICE = "jevdrive";
const SECURITY = "/usr/bin/security";

function run(args: string[], input?: string): Promise<{ code: number; out: string }> {
  return new Promise((resolve) => {
    const p = input === undefined ? execFile(SECURITY, args, { timeout: 10_000 }) : spawn(SECURITY, args);
    let out = "";
    p.stdout?.on("data", (d) => { out += d; });
    p.on("error", () => resolve({ code: -1, out: "" }));
    p.on("close", (code) => resolve({ code: code ?? -1, out }));
    if (input !== undefined) { p.stdin?.end(input); }
  });
}

const validName = (name: string) => /^[a-z][a-z0-9-]{0,40}$/.test(name);

/** The saved key, or undefined when there is none. */
export async function keychainGet(name: string): Promise<string | undefined> {
  if (!validName(name)) return undefined;
  const r = await run(["find-generic-password", "-s", SERVICE, "-a", name, "-w"]);
  const key = r.out.trim();
  return r.code === 0 && key ? key : undefined;
}

export async function keychainHas(name: string): Promise<boolean> {
  if (!validName(name)) return false;
  return (await run(["find-generic-password", "-s", SERVICE, "-a", name])).code === 0;
}

/** Save (or replace) a key. Keys are one printable token: no spaces, quotes or backslashes. */
export async function keychainSet(name: string, key: string): Promise<void> {
  key = key.trim();
  if (!validName(name)) throw new Error(`not a key name: ${name}`);
  if (!/^[\x21-\x7e]{8,1000}$/.test(key) || /["\\]/.test(key)) throw new Error("that doesn't look like an API key (one word, no spaces or quotes)");
  const r = await run(["-i"], `add-generic-password -U -s ${SERVICE} -a ${name} -l "jevdrive ${name} key" -w "${key}"\n`);
  if (r.code !== 0 || !(await keychainHas(name))) throw new Error("couldn't save the key in the Keychain");
}

export async function keychainDelete(name: string): Promise<void> {
  if (validName(name)) await run(["delete-generic-password", "-s", SERVICE, "-a", name]);
}
