import DefaultConfig, { getFluxerInstanceConfig } from "./ConfigHandler.js";
import { log } from "./Logger.js";

const WELLKNOWN_CACHE = new Map();

export const DEFAULT_FLUXER_MAX_ATTACHMENT_SIZE = 26214400;
export const DEFAULT_FLUXER_MAX_BOT_ATTACHMENT_SIZE = 52428800;

/**
 * @param {string} [instanceId]
 * @param {number} [attempt]
 */
export async function getWellknownFluxer(instanceId = "default", attempt = 0) {
  const key = instanceId || "default";
  const cached = WELLKNOWN_CACHE.get(key);
  if (cached && "api_code_version" in cached) return cached;

  const apiBase = getFluxerInstanceConfig(key).FluxerAPIBaseURL;
  try {
    const res = await fetch(`${apiBase}/.well-known/fluxer`);
    if (res.status > 399) throw new Error("Fetch returned non-2xx or 3xx code");
    const json = await res.json();
    WELLKNOWN_CACHE.set(key, json);
    return json;
  } catch (e) {
    if (attempt >= 5) {
      return {
        endpoints: {
          webapp: "https://fluxer.com",
        },
      };
    }
    log("FLUXER", `[${key}] Can't fetch Fluxer well-known (attempt ${attempt + 1}/5): ${e}`);
    return getWellknownFluxer(key, attempt + 1);
  }
}

/**
 * @param {string} [instanceId]
 */
export async function getFluxerUrls(instanceId = "default") {
  const json = await getWellknownFluxer(instanceId);
  return json.endpoints;
}

/**
 * @param {string} [instanceId]
 */
export async function getFluxerWebappUrl(instanceId = "default") {
  const endpoints = await getFluxerUrls(instanceId);
  return endpoints.webapp;
}

/**
 * @param {string} [instanceId]
 */
export async function getFluxerApiUrl(instanceId = "default") {
  const endpoints = await getFluxerUrls(instanceId);
  return endpoints.api;
}

/**
 * @param {string} [instanceId]
 */
export async function getFluxerMediaBaseUrl(instanceId = "default") {
  const endpoints = await getFluxerUrls(instanceId);
  return endpoints.media;
}

/**
 * @param {string} [instanceId]
 */
export async function getFluxerInviteBaseUrl(instanceId = "default") {
  const endpoints = await getFluxerUrls(instanceId);
  return endpoints.invite;
}

/**
 * @param {string} [instanceId]
 */
export async function getFluxerInstanceName(instanceId = "default") {
  const json = await getWellknownFluxer(instanceId);
  return json?.app_public?.branding?.product_name ?? "Fluxer";
}

/**
 * @param {any} wellknown
 * @returns {number}
 */
export function resolveFluxerMaxAttachmentSize(wellknown) {
  const rules = wellknown?.limits?.rules;
  if (!Array.isArray(rules)) return DEFAULT_FLUXER_MAX_BOT_ATTACHMENT_SIZE;

  const premiumRules = [];
  const defaultRules = [];
  for (const rule of rules) {
    if (rule?.filters?.guildFeatures?.length > 0) continue;
    const traits = rule?.filters?.traits;
    if (!traits?.length) {
      defaultRules.push(rule);
    } else if (traits.every(t => t === "premium")) {
      premiumRules.push(rule);
    }
  }

  const ordered = [...premiumRules, ...defaultRules];
  const pickLimit = (key, fallback) => {
    for (const rule of ordered) {
      const v = rule?.overrides?.[key];
      if (typeof v === "number" && Number.isFinite(v) && v > 0) return v;
    }
    return fallback;
  };

  const maxAttachment = pickLimit("max_attachment_file_size", DEFAULT_FLUXER_MAX_ATTACHMENT_SIZE);
  const maxBotAttachment = pickLimit("max_bot_attachment_file_size", DEFAULT_FLUXER_MAX_BOT_ATTACHMENT_SIZE);
  return Math.min(maxAttachment, maxBotAttachment);
}

/**
 * @param {string} [instanceId]
 */
export async function getFluxerMaxAttachmentSize(instanceId = "default") {
  const json = await getWellknownFluxer(instanceId || "default").catch(() => null);
  return resolveFluxerMaxAttachmentSize(json);
}

void DefaultConfig;
