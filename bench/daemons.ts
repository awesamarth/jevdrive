// Which Cua daemon the harness uses for a sample (reset, fixture browser, grading): the arm's own, so
// each arm acts on a fixture its own daemon opened, as when every arm shared one daemon. jevdrive runs on
// jevdrive's Cua build (CuaDriverLocal); the other arms on upstream Cua.
import { homedir } from "node:os";
import { join } from "node:path";
import * as cua from "../src/driver/cua";

export const FORK_SOCKET = join(homedir(), "Library/Caches/cua-driver-local/cua-driver-local.sock");
export const UPSTREAM_SOCKET = join(homedir(), "Library/Caches/cua-driver/cua-driver.sock");

export async function useDaemonFor(arm: string) {
  await cua.shutdown(); // the next call connects again, to this socket
  process.env.JEVDRIVE_CUA_SOCKET = arm === "jevdrive" ? FORK_SOCKET : UPSTREAM_SOCKET;
}
