// Which Cua daemon the harness uses for a sample (reset, fixture browser, grading): the arm's own, so
// each arm acts on a fixture its own daemon opened, as when every arm shared one daemon. jevdrive runs on
// its driver (Poltergeist, else the earlier CuaDriverLocal build); the other arms on upstream Cua.
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import * as cua from "../src/driver/cua";

export const FORK_SOCKET = (cua.DRIVERS.find((d) => d.open !== "CuaDriver" && existsSync(d.path)) ?? cua.DRIVERS[0]!).socket!;
export const UPSTREAM_SOCKET = join(homedir(), "Library/Caches/cua-driver/cua-driver.sock");

export async function useDaemonFor(arm: string) {
  await cua.shutdown(); // the next call connects again, to this socket
  process.env.JEVDRIVE_CUA_SOCKET = arm === "jevdrive" ? FORK_SOCKET : UPSTREAM_SOCKET;
}
