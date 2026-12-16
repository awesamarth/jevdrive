// Exclusive locks for target apps and run records, shared across CLI and MCP processes.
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

async function acquire(locksDir: string, key: string, runId: string, subject: string): Promise<() => Promise<void>> {
  await mkdir(locksDir, { recursive: true, mode: 0o700 });
  const path = join(locksDir, `${key}.json`);
  let handle;
  try {
    // O_EXCL claims the file atomically, even across processes. Busy includes a same-run contender.
    handle = await open(path, "wx", 0o600);
  } catch (e) {
    if (errorCode(e) !== "EEXIST") throw e;
    const held: LockInfo | undefined = await readJson(path).catch(() => undefined);
    // Do not unlink on contention: another process could have claimed the name since we read it.
    if (held && ownerExited(held.owner_pid)) {
      throw new Error(`${subject} has a stale lock from an exited process. With all jevdrive controllers stopped, remove ${path} and try again.`);
    }
    throw new Error(`${subject} is busy${held?.run_id ? ` with run ${held.run_id}` : ""}; wait for it, or call stop on it first`);
  }
  try {
    await handle.writeFile(JSON.stringify({ run_id: runId, owner_pid: process.pid } satisfies LockInfo));
  } catch (e) {
    await unlink(path).catch(() => {});
    throw e;
  } finally {
    await handle.close().catch(() => {});
  }
  let released = false;
  return async () => {
    if (released) return;
    released = true;
    await unlink(path).catch(() => {});
  };
}

export function acquireAppLock(dir: string, appPid: number, runId: string) {
  return acquire(dir, `app-${appPid}`, runId, "this app");
}

export function acquireRunLock(dir: string, runId: string) {
  return acquire(dir, `run-${runId}`, runId, "this run");
}
