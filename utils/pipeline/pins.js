import { Op } from "sequelize";
import { Routes as FluxerRoutes } from "@fluxerjs/core";
import { MessageLink } from "../../db/index.js";
import { findEndpoints } from "../Bridging.js";
import { resolveFluxerClient } from "../FluxerClients.js";
import { withFluxerRateLimit } from "../FluxerRateLimit.js";
import { log } from "../Logger.js";
import { collectTargets, linkedThreadFamilyEndpoints } from "./targets.js";

const PIN_PAGE_LIMIT = 100;
const ECHO_TTL_MS = 10_000;
const MUTATION_TTL_MS = 15_000;

const groupLocks = new Map();
const pendingEchoes = new Map();
const recentMutations = new Map();

function channelKey(platform, instanceId, channelId) {
  return platform === "fluxer" ? `fluxer:${instanceId ?? "default"}:${channelId}` : `discord:${channelId}`;
}

function mutationKey(chanKey, messageId) {
  return `${chanKey}:${messageId}`;
}

function recordPendingEcho(chanKey) {
  const now = Date.now();
  const list = pendingEchoes.get(chanKey) ?? [];
  const pruned = list.filter(exp => exp > now);
  pruned.push(now + ECHO_TTL_MS);
  pendingEchoes.set(chanKey, pruned);
}

function consumePendingEcho(chanKey) {
  const list = pendingEchoes.get(chanKey);
  if (!list || list.length === 0) return false;
  const now = Date.now();
  const pruned = list.filter(exp => exp > now);
  if (pruned.length === 0) {
    pendingEchoes.delete(chanKey);
    return false;
  }
  pruned.shift();
  if (pruned.length === 0) {
    pendingEchoes.delete(chanKey);
  } else {
    pendingEchoes.set(chanKey, pruned);
  }
  return true;
}

function recordMutation(chanKey, messageId, pinned) {
  const now = Date.now();
  recentMutations.set(mutationKey(chanKey, messageId), {
    pinned,
    expiresAt: now + MUTATION_TTL_MS,
  });
  if (recentMutations.size > 5000) {
    for (const [key, entry] of recentMutations) {
      if (entry.expiresAt <= now) recentMutations.delete(key);
    }
  }
}

function hasFreshMutation(chanKey, messageId, pinned) {
  const key = mutationKey(chanKey, messageId);
  const entry = recentMutations.get(key);
  if (!entry) return false;
  if (entry.expiresAt <= Date.now()) {
    recentMutations.delete(key);
    return false;
  }
  return entry.pinned === pinned;
}

async function withGroupLocks(groupIds, fn) {
  const sorted = [...new Set(groupIds)].sort((a, b) => a - b);
  if (sorted.length === 0) return fn();

  const releases = [];
  for (const id of sorted) {
    const prev = groupLocks.get(id) ?? Promise.resolve();
    let release;
    const next = new Promise(resolve => {
      release = resolve;
    });
    const tail = prev.then(() => next);
    groupLocks.set(id, tail);
    releases.push({ id, tail, release });
    await prev;
  }

  try {
    return await fn();
  } finally {
    for (const { id, tail, release } of releases) {
      release();
      if (groupLocks.get(id) === tail) {
        groupLocks.delete(id);
      }
    }
  }
}

async function fetchAllDiscordPins(channel) {
  const ids = [];
  let before;
  for (let page = 0; page < PIN_PAGE_LIMIT; page++) {
    const result = await channel.messages.fetchPins(before ? { before } : {});
    ids.push(...result.items.map(x => x.message.id));
    if (!result.hasMore || result.items.length === 0) break;
    before = result.items[result.items.length - 1].pinnedAt;
    if (!before) break;
  }
  return ids;
}

async function fetchAllFluxerPins(channel) {
  const ids = [];
  let before;
  for (let page = 0; page < PIN_PAGE_LIMIT; page++) {
    const result = await channel.fetchPinnedMessagesPage(before ? { before } : {});
    ids.push(...result.messages.map(x => x.id));
    if (!result.hasMore || result.messages.length === 0) break;
    before = result.pinnedAt[result.pinnedAt.length - 1];
    if (!before) break;
  }
  return ids;
}

async function fetchChannelPins(platform, instanceId, channelId, discordClient, existingChannel = null) {
  if (platform === "discord") {
    const channel =
      existingChannel?.messages?.fetchPins ? existingChannel : await discordClient.channels.fetch(channelId).catch(() => null);
    if (!channel?.isTextBased?.()) return null;
    return await fetchAllDiscordPins(channel);
  }

  const fluxerClient = resolveFluxerClient(instanceId ?? "default");
  const channel = await fluxerClient.channels.fetch(channelId).catch(() => null);
  if (!channel?.isTextBased?.()) return null;
  return await withFluxerRateLimit(() => fetchAllFluxerPins(channel), `channel:${channelId}`);
}

async function pinTargetMessage(platform, instanceId, channelId, messageId, discordClient) {
  if (platform === "discord") {
    const discordChannel = await discordClient.channels.fetch(channelId).catch(() => null);
    if (!discordChannel?.isTextBased?.()) return false;
    try {
      let ignored = false;
      await discordChannel.messages.pin(messageId).catch(e => {
        if (e?.code === 10003 || e?.code === 10008) {
          ignored = true;
          return;
        }
        throw e;
      });
      return !ignored;
    } catch (e) {
      log("DEBUG", `Failed to pin Discord message ${messageId} in ${channelId}`, e);
      return false;
    }
  }

  const fluxerClient = resolveFluxerClient(instanceId ?? "default");
  try {
    await withFluxerRateLimit(
      () => fluxerClient.rest.put(FluxerRoutes.channelPinMessage(channelId, messageId)),
      `channel:${channelId}`
    );
    return true;
  } catch (e) {
    log("DEBUG", `Failed to pin Fluxer message ${messageId} in ${channelId}`, e);
    return false;
  }
}

async function unpinTargetMessage(platform, instanceId, channelId, messageId, discordClient) {
  if (platform === "discord") {
    const discordChannel = await discordClient.channels.fetch(channelId).catch(() => null);
    if (!discordChannel?.isTextBased?.()) return false;
    try {
      let ignored = false;
      await discordChannel.messages.unpin(messageId).catch(e => {
        if (e?.code === 10003 || e?.code === 10008) {
          ignored = true;
          return;
        }
        throw e;
      });
      return !ignored;
    } catch (e) {
      log("DEBUG", `Failed to unpin Discord message ${messageId} in ${channelId}`, e);
      return false;
    }
  }

  const fluxerClient = resolveFluxerClient(instanceId ?? "default");
  try {
    await withFluxerRateLimit(
      () => fluxerClient.rest.delete(FluxerRoutes.channelPinMessage(channelId, messageId)),
      `channel:${channelId}`
    );
    return true;
  } catch (e) {
    log("DEBUG", `Failed to unpin Fluxer message ${messageId} in ${channelId}`, e);
    return false;
  }
}

async function filterThreadTargets(targets, threadId) {
  const family = await linkedThreadFamilyEndpoints(threadId);
  if (family.size === 0) return targets;
  return targets
    .map(entry => ({ ...entry, endpoints: entry.endpoints.filter(e => family.has(e.id)) }))
    .filter(entry => entry.endpoints.length > 0);
}

function splitTargetEntriesByChannelKey(entries, sourceEndpointIdSet) {
  const byKey = new Map();
  for (const entry of entries) {
    for (const endpoint of entry.endpoints) {
      if (sourceEndpointIdSet.has(endpoint.id)) continue;
      const instanceId = endpoint.platform === "fluxer" ? (endpoint.instanceId ?? "default") : null;
      const key = channelKey(endpoint.platform, instanceId, endpoint.channelId);
      let bucket = byKey.get(key);
      if (!bucket) {
        bucket = {
          key,
          platform: endpoint.platform,
          instanceId,
          channelId: endpoint.channelId,
          endpoints: [],
        };
        byKey.set(key, bucket);
      }
      bucket.endpoints.push(endpoint);
    }
  }
  return [...byKey.values()];
}

export async function handlePins(platform, payload, options = {}) {
  const discordClient = options.discordClient;
  const sourceChannelId = platform === "discord" ? payload.id : payload.channelId;
  const sourceInstanceId = platform === "fluxer" ? (options.instanceId ?? "default") : null;
  const sourceKey = channelKey(platform, sourceInstanceId, sourceChannelId);

  log(
    "DEBUG",
    `${platform === "discord" ? "Discord" : "Fluxer"}PinsUpdate received channelId=${sourceChannelId}` +
      (platform === "fluxer" ? ` instance=${sourceInstanceId}` : "")
  );

  const allSourceEndpoints = await findEndpoints(platform, sourceChannelId);
  const sourceEndpoints =
    platform === "fluxer"
      ? allSourceEndpoints.filter(e => (e.instanceId ?? "default") === sourceInstanceId)
      : allSourceEndpoints;
  if (sourceEndpoints.length === 0) return;

  const sourceGroupIds = [...new Set(sourceEndpoints.map(e => e.groupId))];
  const sourceKind = sourceEndpoints[0]?.kind ?? "channel";
  const sourceEndpointIds = sourceEndpoints.map(e => e.id);
  const sourceEndpointIdSet = new Set(sourceEndpointIds);

  await withGroupLocks(sourceGroupIds, async () => {
    if (consumePendingEcho(sourceKey)) {
      log("DEBUG", `Ignoring self-echoed pin update on ${sourceKey}`);
      return;
    }

    const sourceTargets = await collectTargets(sourceEndpoints, platform, { kind: sourceKind });
    const filteredTargets =
      sourceKind === "thread" ? await filterThreadTargets(sourceTargets, sourceChannelId) : sourceTargets;
    const targets = splitTargetEntriesByChannelKey(filteredTargets, sourceEndpointIdSet);
    if (targets.length === 0) return;

    const sourcePinnedIds = await fetchChannelPins(
      platform,
      sourceInstanceId,
      sourceChannelId,
      discordClient,
      platform === "discord" ? payload : null
    );
    if (!sourcePinnedIds) return;
    const sourcePinnedSet = new Set(sourcePinnedIds);

    const pinnedRows =
      sourcePinnedIds.length > 0
        ? await MessageLink.findAll({
            where: { messageId: { [Op.in]: sourcePinnedIds }, endpointId: { [Op.in]: sourceEndpointIds } },
          })
        : [];
    const ownPinnedGroups = new Set(pinnedRows.map(r => r.linkGroup));

    const sourceCopiesByGroupForPinned = new Map();
    for (const row of pinnedRows) {
      let arr = sourceCopiesByGroupForPinned.get(row.linkGroup);
      if (!arr) {
        arr = [];
        sourceCopiesByGroupForPinned.set(row.linkGroup, arr);
      }
      arr.push(row);
    }

    for (const target of targets) {
      const targetEndpointIds = target.endpoints.map(e => e.id);
      const targetPinnedIds = await fetchChannelPins(target.platform, target.instanceId, target.channelId, discordClient);
      if (!targetPinnedIds) continue;
      const targetPinnedSet = new Set(targetPinnedIds);

      if (ownPinnedGroups.size > 0) {
        const localRows = await MessageLink.findAll({
          where: { linkGroup: [...ownPinnedGroups], endpointId: { [Op.in]: targetEndpointIds } },
        });

        for (const local of localRows) {
          if (targetPinnedSet.has(local.messageId)) continue;
          const sourceCopies = sourceCopiesByGroupForPinned.get(local.linkGroup) ?? [];
          if (sourceCopies.some(c => hasFreshMutation(sourceKey, c.messageId, false))) continue;

          const ok = await pinTargetMessage(
            target.platform,
            target.instanceId,
            target.channelId,
            local.messageId,
            discordClient
          );
          if (ok) {
            targetPinnedSet.add(local.messageId);
            recordPendingEcho(target.key);
          }
          recordMutation(target.key, local.messageId, true);
        }
      }

      if (targetPinnedIds.length > 0) {
        const targetPinnedRows = await MessageLink.findAll({
          where: { messageId: { [Op.in]: targetPinnedIds }, endpointId: { [Op.in]: targetEndpointIds } },
        });
        const targetLinkGroups = [...new Set(targetPinnedRows.map(r => r.linkGroup))];
        if (targetLinkGroups.length === 0) continue;

        const sourceCopies = await MessageLink.findAll({
          where: { linkGroup: { [Op.in]: targetLinkGroups }, endpointId: { [Op.in]: sourceEndpointIds } },
        });
        const sourceCopiesByGroup = new Map();
        for (const copy of sourceCopies) {
          let arr = sourceCopiesByGroup.get(copy.linkGroup);
          if (!arr) {
            arr = [];
            sourceCopiesByGroup.set(copy.linkGroup, arr);
          }
          arr.push(copy);
        }

        for (const targetRow of targetPinnedRows) {
          const copies = sourceCopiesByGroup.get(targetRow.linkGroup);
          if (!copies || copies.length === 0) continue;
          if (copies.some(c => sourcePinnedSet.has(c.messageId))) continue;
          if (copies.some(c => hasFreshMutation(sourceKey, c.messageId, true))) continue;

          const ok = await unpinTargetMessage(
            target.platform,
            target.instanceId,
            target.channelId,
            targetRow.messageId,
            discordClient
          );
          if (ok) {
            targetPinnedSet.delete(targetRow.messageId);
            recordPendingEcho(target.key);
            recordMutation(target.key, targetRow.messageId, false);
          }
        }
      }
    }
  });
}
