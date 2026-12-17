// User config in ~/.jevdrive/config.json (mode 0600). Holds the TypeSafe API key so the CLI and the
// MCP server find it from any directory; no key goes into agents' MCP configs.
// Precedence: TYPESAFE_API_KEY in the environment (incl. a .env Bun loads from the cwd) > config file.
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export interface Config {
  typesafe_api_key?: string;
  /** false: the Cua daemon jevdrive starts may not use your own browser profile (`jevdrive setup --no-own-browser`). */
  own_browser?: boolean;
}

export const jevdriveHome = () => process.env.JEVDRIVE_HOME ?? join(homedir(), ".jevdrive");
export const configPath = () => join(jevdriveHome(), "config.json");

export function readConfig(): Config {
  try {
    return JSON.parse(readFileSync(configPath(), "utf8"));
  } catch {
    return {};
  }
}

export function writeConfig(c: Config): void {
  mkdirSync(jevdriveHome(), { recursive: true, mode: 0o700 });
  writeFileSync(configPath(), JSON.stringify(c, null, 2) + "\n", { mode: 0o600 });
  chmodSync(configPath(), 0o600); // also tighten an existing file
}

/** Put the saved key into the environment unless one is already set. Returns where the key came from. */
export function loadKeyIntoEnv(): "env" | "config" | "none" {
  if (process.env.TYPESAFE_API_KEY) return "env";
  const k = existsSync(configPath()) ? readConfig().typesafe_api_key : undefined;
  if (k) {
    process.env.TYPESAFE_API_KEY = k;
    return "config";
  }
  return "none";
}
