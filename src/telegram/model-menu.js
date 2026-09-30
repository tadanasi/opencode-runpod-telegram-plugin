import { describeError } from "../shared/log.js";
import { escapeHtml, truncate } from "./format.js";

const PAGE_SIZE = 10;
const MENU_TTL_MS = 15 * 60_000;

/** /model: show the provider/model picker, or `/model provider/model` to switch directly. */
export async function modelCommand(hub, c) {
  const instance = await hub.instanceForSession(c.sessionID);
  if (!instance) return c.reply("opencode is not available right now.");
  const models = await listModels(instance);
  if (c.args) {
    const ref = parseModelRef(c.args);
    const model = ref && models.find((m) => m.providerID === ref.providerID && m.id === ref.id);
    if (!model) return c.reply(`Unknown model <code>${escapeHtml(c.args)}</code>. Send /model to pick from the list.`);
    return c.reply(await switchModel(hub, instance, c.sessionID, model));
  }
  const view = await providersView(hub, instance, c.sessionID, models);
  return c.reply(view.html, { buttons: view.buttons });
}

/** Inline button press inside a model menu. Returns the toast text. */
export async function onModelButton(hub, entry, inbound) {
  const { sessionID, view, providerID, page, modelID } = entry.payload;
  const instance = await hub.instanceForSession(sessionID);
  if (!instance) return "opencode is not available right now.";
  const models = await listModels(instance);
  if (view === "select") {
    const model = models.find((m) => m.providerID === providerID && m.id === modelID);
    if (!model) return "That model is no longer available.";
    await hub.editMessage(inbound.messageId, await switchModel(hub, instance, sessionID, model));
    return "Model changed";
  }
  const rendered =
    view === "models"
      ? await modelsView(hub, instance, sessionID, models, providerID, page)
      : await providersView(hub, instance, sessionID, models);
  await hub.editMessage(inbound.messageId, rendered.html, rendered.buttons);
  return "";
}

async function listModels(instance) {
  try {
    const result = await instance.ctx.model.list();
    const data = Array.isArray(result) ? result : result?.data;
    if (!Array.isArray(data)) return [];
    return data
      .filter((m) => m && m.enabled !== false && typeof m.id === "string" && typeof m.providerID === "string")
      .map((m) => ({ id: m.id, providerID: m.providerID, name: typeof m.name === "string" && m.name ? m.name : m.id }));
  } catch {
    return [];
  }
}

async function currentModel(instance, sessionID) {
  try {
    const session = await instance.ctx.session.get({ sessionID });
    const model = session?.model;
    return model?.providerID && model?.id ? `${model.providerID}/${model.id}` : null;
  } catch {
    return null;
  }
}

async function providersView(hub, instance, sessionID, models) {
  const current = await currentModel(instance, sessionID);
  const counts = new Map();
  for (const model of models) counts.set(model.providerID, (counts.get(model.providerID) ?? 0) + 1);
  const providers = [...counts.keys()].sort((a, b) => a.localeCompare(b));
  const heading = `🧠 <b>Model</b>: ${current ? `<code>${escapeHtml(current)}</code>` : "<i>agent default</i>"}`;
  if (providers.length === 0) return { html: `${heading}\n\nNo models are available.`, buttons: undefined };
  const buttons = pairs(
    providers.map((providerID) => ({
      text: truncate(`${providerID} (${counts.get(providerID)})`, 40),
      callback_data: hub.button("m", { sessionID, view: "models", providerID, page: 0 }, MENU_TTL_MS),
    })),
  );
  return { html: `${heading}\n\nPick a provider:`, buttons };
}

async function modelsView(hub, instance, sessionID, models, providerID, page) {
  const current = await currentModel(instance, sessionID);
  const list = models.filter((m) => m.providerID === providerID).sort((a, b) => a.name.localeCompare(b.name));
  const pages = Math.max(1, Math.ceil(list.length / PAGE_SIZE));
  const index = Math.min(Math.max(Number(page) || 0, 0), pages - 1);
  const rows = list.slice(index * PAGE_SIZE, (index + 1) * PAGE_SIZE).map((model) => [
    {
      text: truncate(`${current === `${model.providerID}/${model.id}` ? "● " : ""}${model.name}`, 60),
      callback_data: hub.button("m", { sessionID, view: "select", providerID, modelID: model.id }, MENU_TTL_MS),
    },
  ]);
  const nav = [];
  if (index > 0) nav.push({ text: "◀ Prev", callback_data: hub.button("m", { sessionID, view: "models", providerID, page: index - 1 }, MENU_TTL_MS) });
  if (index < pages - 1) nav.push({ text: "Next ▶", callback_data: hub.button("m", { sessionID, view: "models", providerID, page: index + 1 }, MENU_TTL_MS) });
  if (nav.length > 0) rows.push(nav);
  rows.push([{ text: "← Providers", callback_data: hub.button("m", { sessionID, view: "providers" }, MENU_TTL_MS) }]);
  const heading = `🧠 <b>Model</b>: ${current ? `<code>${escapeHtml(current)}</code>` : "<i>agent default</i>"}`;
  return { html: `${heading}\n\n<b>${escapeHtml(providerID)}</b> · page ${index + 1}/${pages}`, buttons: rows };
}

async function switchModel(hub, instance, sessionID, model) {
  try {
    await instance.ctx.session.switchModel({ sessionID, model: { providerID: model.providerID, id: model.id } });
    hub.log.info("model switched from Telegram", { sessionID, model: `${model.providerID}/${model.id}` });
    return `✅ Model set to <code>${escapeHtml(model.providerID)}/${escapeHtml(model.id)}</code> (applies from the next turn).`;
  } catch (error) {
    return `❌ Could not switch the model: ${escapeHtml(describeError(error))}`;
  }
}

/** "provider/model-id"; model ids may themselves contain slashes. */
export function parseModelRef(text) {
  const value = String(text).trim();
  const slash = value.indexOf("/");
  if (slash <= 0 || slash === value.length - 1) return null;
  return { providerID: value.slice(0, slash), id: value.slice(slash + 1) };
}

function pairs(items) {
  const rows = [];
  for (let i = 0; i < items.length; i += 2) rows.push(items.slice(i, i + 2));
  return rows;
}
