// Small runtime helpers on Node APIs, so jevdrive runs the same under Node (npm) and Bun.
import { existsSync, statSync } from "node:fs";
import { readFile, rm, writeFile } from "node:fs/promises";
import { delimiter, join } from "node:path";

export const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, Math.max(0, ms)));

export async function readJson<T = any>(path: string): Promise<T> {
  return JSON.parse(await readFile(path, "utf8")) as T;
}

export const readText = (path: string) => readFile(path, "utf8");

export async function write(path: string, data: string | Uint8Array): Promise<void> {
  await writeFile(path, data);
}

export const remove = (path: string) => rm(path, { force: true });

/** Absolute path of an executable on PATH, like `which`. */
export function which(bin: string): string | null {
  for (const dir of (process.env.PATH ?? "").split(delimiter)) {
    if (!dir) continue;
    const p = join(dir, bin);
    try {
      if (existsSync(p) && statSync(p).isFile()) return p;
    } catch {}
  }
  return null;
}
