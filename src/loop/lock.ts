// Exclusive locks for target apps and run records, shared across CLI and MCP processes.
import { unlinkSync } from "node:fs";
import { mkdir, open, unlink } from "node:fs/promises";
import { readJson } from "../util/rt";
import { join } from "node:path";

interface LockInfo {
  run_id: string;
  owner_pid: number;
}

const errorCode = (e: unknown) => (e as NodeJS.ErrnoException | undefined)?.code;
const ownerExited = (pid: number) => {
  if (!Number.isSafeInteger(pid) || pid < 1) return false;
  try { process.kill(pid, 0); return false; }
  catch (e) { return errorCode(e) === "ESRCH"; }
};

/** Remove locks whose owner process has exited (a controller that was killed mid-run). Only call this
 * from a process that starts before any run of its own: it is what a user would do by hand. */
export async function clearDeadLocks(locksDir: string): Promise<string[]> {
  const { readdir } = await import("node:fs/promises");
  const removed: string[] = [];
  for (const name of await readdir(locksDir).catch(() => [] as string[])) {
    if (!name.endsWith(".json")) continue;
    const info = await readJson(join(locksDir, name)).catch(() => undefined) as LockInfo | undefined;
    if (info && ownerExited(info.owner_pid)) {
      await unlink(join(locksDir, name)).catch(() => {});
      removed.push(name);
    }
  }
  return removed;
}

// Locks this process holds, removed on any exit (process.exit included; a SIGKILL can't be caught, which is
// what takeOver is for).
const held = new Set<string>();
process.once("exit", () => { for (const path of held) try { unlinkSync(path); } catch {} });

/** Remove a lock whose owner has exited, if it is still that same lock. Removals of a dead owner's lock are
 * serialized by a breaker file, and the lock is re-read under it: a contender that lost the race finds the
 * winner's fresh lock and leaves it alone. Returns false if another process is recovering it right now. */
async function takeOver(path: string, stale: LockInfo): Promise<boolean> {
  const breaker = `${path}.break`;
  let handle;
  try { handle = await open(breaker, "wx", 0o600); }
  catch (e) { if (errorCode(e) === "EEXIST") return false; throw e; }
  try {
    const now: LockInfo | undefined = await readJson(path).catch(() => undefined);
    if (now?.owner_pid === stale.owner_pid && now.run_id === stale.run_id) await unlink(path).catch(() => {});
    return true;
  } finally {
    await handle.close().catch(() => {});
    await unlink(breaker).catch(() => {});
  }
}

async function acquire(locksDir: string, key: string, runId: string, subject: string): Promise<() => Promise<void>> {
  await mkdir(locksDir, { recursive: true, mode: 0o700 });
  const path = join(locksDir, `${key}.json`);
  let handle;
  for (let attempt = 0; ; attempt++) {
    try {
      // O_EXCL claims the file atomically, even across processes. Busy includes a same-run contender.
      handle = await open(path, "wx", 0o600);
      break;
    } catch (e) {
      if (errorCode(e) !== "EEXIST") throw e;
      const info: LockInfo | undefined = await readJson(path).catch(() => undefined);
      if (info && ownerExited(info.owner_pid)) {
        if (attempt === 0 && await takeOver(path, info)) continue;
        throw new Error(`${subject} has a lock from an exited process that could not be cleared. With all jevdrive controllers stopped, remove ${path} and try again.`);
      }
      throw new Error(`${subject} is busy${info?.run_id ? ` with run ${info.run_id}` : ""}; wait for it, or call stop on it first`);
    }
  }
  held.add(path);
  try {
    await handle.writeFile(JSON.stringify({ run_id: runId, owner_pid: process.pid } satisfies LockInfo));
  } catch (e) {
    held.delete(path);
    await unlink(path).catch(() => {});
    throw e;
  } finally {
    await handle.close().catch(() => {});
  }
  let released = false;
  return async () => {
    if (released) return;
    released = true;
    held.delete(path);
    await unlink(path).catch(() => {});
  };
}

export function acquireAppLock(dir: string, appPid: number, runId: string) {
  return acquire(dir, `app-${appPid}`, runId, "this app");
}

export function acquireRunLock(dir: string, runId: string) {
  return acquire(dir, `run-${runId}`, runId, "this run");
}
