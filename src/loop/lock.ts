// One run per target app at a time: two runs clicking in the same app would clobber each other.
// Lock files live next to the runs, keyed by the app's pid, so CLI and MCP processes see each other.
import { mkdir, unlink } from "node:fs/promises";
import { join } from "node:path";

interface LockInfo {
  run_id: string;
  owner_pid: number;
}

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

export async function acquireAppLock(locksDir: string, appPid: number, runId: string): Promise<() => Promise<void>> {
  await mkdir(locksDir, { recursive: true });
  const path = join(locksDir, `app-${appPid}.json`);
  const file = Bun.file(path);
  if (await file.exists()) {
    const held: LockInfo = await file.json().catch(() => ({ run_id: "?", owner_pid: 0 }));
    if (held.run_id !== runId && alive(held.owner_pid)) {
      throw new Error(`this app is busy with run ${held.run_id}; wait for it, or call stop on it first`);
    }
  }
  await Bun.write(path, JSON.stringify({ run_id: runId, owner_pid: process.pid } satisfies LockInfo));
  return async () => {
    const now: LockInfo | undefined = await Bun.file(path).json().catch(() => undefined);
    if (now?.run_id === runId) await unlink(path).catch(() => {});
  };
}
