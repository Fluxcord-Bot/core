import { PermissionFlagsBits } from "discord.js";
import { Client, PermissionFlags } from "@fluxerjs/core";
import DefaultConfig from "./ConfigHandler.js";
import { instanceIdOfClient } from "./FluxerClients.js";

/**
 * @param {string} guildId
 * @param {string} userId
 * @param {import('@fluxerjs/core').Client | import('discord.js').Client} client
 */
export async function checkManageServerPerms(guildId, userId, client) {
  let guild;
  try {
    guild = await client.guilds.fetch(guildId);
  } catch {
    return false;
  }
  if (!guild) return false;

  if (DefaultConfig.AdminAccountIds.includes(userId)) return true;

  let member;
  try {
    member = client instanceof Client ? await guild.fetchMember(userId) : await guild.members.fetch(userId);
  } catch {
    return false;
  }

  if (!member) return false;

  return member.permissions.has(client instanceof Client ? PermissionFlags.ManageGuild : PermissionFlagsBits.ManageGuild);
}

/**
 * @param {string} guildId
 * @param {string} userId
 * @param {import('@fluxerjs/core').Client | import('discord.js').Client} client
 */
export async function checkPingPerms(guildId, userId, client) {
  if (!userId) return;

  let guild;
  try {
    guild = await client.guilds.fetch(guildId);
  } catch {
    return false;
  }
  if (!guild) return false;

  let member;
  try {
    member = client instanceof Client ? await guild.fetchMember(userId) : await guild.members.fetch(userId);
  } catch {
    return false;
  }

  if (!member) return false;

  return member.permissions.has(client instanceof Client ? PermissionFlags.MentionEveryone : PermissionFlagsBits.MentionEveryone);
}

// TOOOOOODO: Remove this once Fluxer has native atuomod
const AUTOMOD_BYPASS_CACHE_TTL_MS = 60 * 1000;
const AUTOMOD_BYPASS_CACHE_MAX = 2000;
const autoModBypassCache = new Map();
const clientIds = new WeakMap();
let nextClientId = 1;

function getClientCacheId(client) {
  const registered = instanceIdOfClient(client);
  if (registered) return registered;
  let id = clientIds.get(client);
  if (!id) {
    id = `anon-${nextClientId++}`;
    clientIds.set(client, id);
  }
  return id;
}

/**
 * @param {string} guildId
 * @param {string} userId
 * @param {import('@fluxerjs/core').Client | import('discord.js').Client} client
 */
export async function checkAutoModBypassPerms(guildId, userId, client) {
  if (!guildId || !userId || !client) return false;
  if (DefaultConfig.AdminAccountIds.includes(userId)) return true;

  const isFluxer = client instanceof Client;
  const cacheKey = isFluxer
    ? `fluxer:${getClientCacheId(client)}:${guildId}:${userId}`
    : `discord:${guildId}:${userId}`;
  const cached = autoModBypassCache.get(cacheKey);
  if (cached && Date.now() - cached.fetchedAt < AUTOMOD_BYPASS_CACHE_TTL_MS) {
    return cached.value;
  }

  let guild;
  try {
    guild = await client.guilds.fetch(guildId);
  } catch {
    return false;
  }
  if (!guild) return false;

  let member;
  try {
    member = isFluxer ? await guild.fetchMember(userId) : await guild.members.fetch(userId);
  } catch {
    return false;
  }
  if (!member) return false;

  const value = isFluxer
    ? member.permissions.has(PermissionFlags.Administrator) || member.permissions.has(PermissionFlags.ManageGuild)
    : member.permissions.has(PermissionFlagsBits.Administrator) || member.permissions.has(PermissionFlagsBits.ManageGuild);

  if (autoModBypassCache.size >= AUTOMOD_BYPASS_CACHE_MAX && !autoModBypassCache.has(cacheKey)) {
    autoModBypassCache.delete(autoModBypassCache.keys().next().value);
  }
  autoModBypassCache.set(cacheKey, { value, fetchedAt: Date.now() });
  return value;
}

/**
 * @param {string} guildId
 * @param {string} channelId
 * @param {string} userId
 * @param {import('@fluxerjs/core').Client | import('discord.js').Client} client
 */
export async function checkEmbedPerms(guildId, channelId, userId, client) {
  if (!userId) return;

  if (client instanceof Client) {
    let member;
    let channel;
    try {
      const guild = await client.guilds.fetch(guildId);
      member = await guild.fetchMember(userId);
      channel = await client.channels.fetch(channelId);
    } catch {
      return false;
    }

    try {
      if (channel?.isThread()) channel = await client.channels.fetch(channel.parentId ?? channelId);
      return Boolean(
        member?.permissionsIn(/** @type {import("@fluxerjs/core").GuildChannel} */ (channel)).has(PermissionFlags.EmbedLinks)
      );
    } catch {
      return false;
    }
  }

  let member;
  let channel;
  try {
    const guild = await client.guilds.fetch(guildId);
    member = await guild.members.fetch(userId);
    channel = await client.channels.fetch(channelId);
  } catch {
    return false;
  }

  try {
    return Boolean(
      member
        ?.permissionsIn(/** @type {import("discord.js").GuildChannelResolvable} */ (channel))
        .has(PermissionFlagsBits.EmbedLinks)
    );
  } catch {
    return false;
  }
}
