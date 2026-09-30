import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";

/**
 * File lock that elects a single Telegram poller across opencode processes.
 *
 * Telegram allows one getUpdates consumer per bot; two pollers kick each other off
 * (409 Conflict) and split updates randomly. With opencode v2 there is normally one
 * service process, but `opencode --standalone` or another channel can add more.
 *
 * The lock file holds { pid, token, heartbeat }. It is considered stale when its
 * heartbeat is old or its process is gone; the token distinguishes two hubs living
 * in the same process during a plugin hot reload.
 */
export function createPollerLock({ file, pid = process.pid, staleMs = 90_000, now = Date.now, log }) {
  const token = randomUUID();

  const read = () => {
    try {
      return JSON.parse(fs.readFileSync(file, "utf8"));
    } catch {
      return null;
    }
  };
  const write = (flag) => fs.writeFileSync(file, JSON.stringify({ pid, token, heartbeat: now() }), { flag });
  const isStale = (info) => {
    if (!info || typeof info.pid !== "number") return true;
    if (now() - (Number(info.heartbeat) || 0) > staleMs) return true;
    return info.pid !== pid && !isPidAlive(info.pid);
  };

  return {
    token,
    tryAcquire() {
      try {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        write("wx");
        return true;
      } catch (error) {
        if (error?.code !== "EEXIST") {
          log?.warn("cannot create poller lock", { error: error?.message });
          return false;
        }
      }
      const info = read();
      if (info?.token === token) return this.heartbeat();
      if (!isStale(info)) return false;
      log?.info("taking over stale poller lock", { previousPid: info?.pid });
      try {
        fs.rmSync(file, { force: true });
        write("wx");
        return true;
      } catch {
        return false;
      }
    },
    /** Refreshes the heartbeat; false means another hub took the lock and we must stop polling. */
    heartbeat() {
      const info = read();
      if (info?.token !== token) return false;
      try {
        write("w");
        return true;
      } catch {
        return false;
      }
    },
    release() {
      if (read()?.token !== token) return;
      try {
        fs.rmSync(file, { force: true });
      } catch {
        // Stale lock files are taken over after `staleMs`.
      }
    },
    holder: read,
  };
}

/**
 * Signal 0 only checks for existence. Anything other than ESRCH ("no such process")
 * is treated as alive so an unexpected runtime error can never make two pollers run;
 * the heartbeat timeout covers the rest.
 */
export function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  if (pid === process.pid) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code !== "ESRCH";
  }
}
