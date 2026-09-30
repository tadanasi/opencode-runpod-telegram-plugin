import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { createPollerLock, isPidAlive } from "../src/telegram/lock.js";

function tempFile() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ocjs-lock-"));
  return path.join(dir, "poller.lock");
}

test("only one holder at a time; release lets the next one in", () => {
  const file = tempFile();
  const a = createPollerLock({ file });
  const b = createPollerLock({ file });
  assert.equal(a.tryAcquire(), true);
  assert.equal(b.tryAcquire(), false);
  assert.equal(a.heartbeat(), true);
  assert.equal(b.heartbeat(), false);
  a.release();
  assert.equal(b.tryAcquire(), true);
  assert.equal(a.heartbeat(), false, "a lost the lock");
});

test("stale locks are taken over (dead pid or old heartbeat)", () => {
  const file = tempFile();
  fs.writeFileSync(file, JSON.stringify({ pid: 2 ** 22 + 12345, token: "old", heartbeat: Date.now() }));
  const lock = createPollerLock({ file });
  // A pid that does not exist is stale.
  if (!isPidAlive(2 ** 22 + 12345)) assert.equal(lock.tryAcquire(), true);

  let now = 1_000_000;
  const file2 = tempFile();
  const holder = createPollerLock({ file: file2, now: () => now, staleMs: 1000 });
  const waiting = createPollerLock({ file: file2, now: () => now, staleMs: 1000 });
  assert.equal(holder.tryAcquire(), true);
  assert.equal(waiting.tryAcquire(), false);
  now += 5000;
  assert.equal(waiting.tryAcquire(), true, "heartbeat too old");
});

test("isPidAlive", () => {
  assert.equal(isPidAlive(process.pid), true);
  assert.equal(isPidAlive(-1), false);
  assert.equal(isPidAlive(0), false);
});
