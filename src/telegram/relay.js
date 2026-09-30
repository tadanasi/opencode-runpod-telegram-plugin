import { describeError } from "../shared/log.js";
import { KEYS } from "./store.js";

const MAX_AGE_MS = 5 * 60_000;

/**
 * Hands inbound Telegram actions to the opencode process that runs the session.
 *
 * Only one process polls Telegram (see lock.js), but permissions, question answers,
 * prompts and interrupts must be applied by the process running the session. The
 * poller writes a message to opencode's shared plugin storage under
 * `tg:inbox:<pid>:...`; the owning process picks it up within a couple of seconds.
 *
 * With opencode v2's default single service process this path is never used.
 */
export class Relay {
  constructor(hub) {
    this.hub = hub;
    this.sequence = 0;
    this.polling = false;
  }

  async forward(pid, message) {
    const hub = this.hub;
    const key = `${KEYS.inbox}${pid}:${hub.now().toString(36)}-${(this.sequence++).toString(36)}-${hub.randomToken()}`;
    await hub.store.put(key, { ...message, at: hub.now(), from: hub.pid });
    hub.log.info("relayed Telegram action to the process running the session", { pid, kind: message.kind });
  }

  async poll() {
    if (this.polling) return;
    this.polling = true;
    const hub = this.hub;
    try {
      const entries = await hub.store.scan(`${KEYS.inbox}${hub.pid}:`, 50);
      for (const { key, value } of entries) {
        await hub.store.del(key);
        if (!value || hub.now() - (Number(value.at) || 0) > MAX_AGE_MS) continue;
        // The poller already checked the sender; check again so this process enforces its own allowlist.
        if (!hub.allowed.has(String(value.inbound?.userId))) {
          hub.log.warn("dropped a relayed action from a user not in allowed_user_ids", { userId: value.inbound?.userId });
          continue;
        }
        try {
          if (value.kind === "inbound") await hub.handleInbound(value.inbound, { relayed: true });
          else if (value.kind === "button") await hub.handleButton(value.inbound);
        } catch (error) {
          hub.log.error("relayed action failed", { kind: value.kind, error: describeError(error) });
        }
      }
    } catch (error) {
      hub.log.debug("relay poll failed", { error: describeError(error) });
    } finally {
      this.polling = false;
    }
  }

  /** Drops messages addressed to processes that never picked them up. */
  async sweep() {
    const hub = this.hub;
    try {
      const entries = await hub.store.scan(KEYS.inbox, 500);
      for (const { key, value } of entries) {
        if (hub.now() - (Number(value?.at) || 0) > 2 * MAX_AGE_MS) await hub.store.del(key);
      }
    } catch (error) {
      hub.log.debug("relay sweep failed", { error: describeError(error) });
    }
  }
}
