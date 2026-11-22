import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { atLeast } from "../src/setup";
import { configPath, loadKeyIntoEnv, writeConfig } from "../src/config";

test("version check", () => {
  expect(atLeast("0.56.4", [0, 56, 0])).toBe(true);
  expect(atLeast("0.57.0", [0, 56, 0])).toBe(true);
  expect(atLeast("1.0.0", [0, 56, 0])).toBe(true);
  expect(atLeast("0.55.9", [0, 56, 0])).toBe(false);
  expect(atLeast("", [0, 56, 0])).toBe(false);
});

const currentKey = (): string | undefined => process.env.TYPESAFE_API_KEY;
const saved = { home: process.env.JEVDRIVE_HOME, key: process.env.TYPESAFE_API_KEY };
afterEach(() => {
  process.env.JEVDRIVE_HOME = saved.home;
  if (saved.key === undefined) delete process.env.TYPESAFE_API_KEY;
  else process.env.TYPESAFE_API_KEY = saved.key;
  if (saved.home === undefined) delete process.env.JEVDRIVE_HOME;
});

test("key: config file is private and used only when the env has none", () => {
  process.env.JEVDRIVE_HOME = mkdtempSync(join(tmpdir(), "jevdrive-test-"));
  writeConfig({ typesafe_api_key: "from-config" });
  expect(statSync(configPath()).mode & 0o777).toBe(0o600);

  delete process.env.TYPESAFE_API_KEY;
  expect(loadKeyIntoEnv()).toBe("config");
  expect(currentKey()).toBe("from-config");

  process.env.TYPESAFE_API_KEY = "from-env";
  expect(loadKeyIntoEnv()).toBe("env");
  expect(currentKey()).toBe("from-env");
});
