// TOOOOOODO: Remove this once Fluxer has native atuomod

import { AutoModerationActionType, AutoModerationRuleTriggerType, PermissionFlagsBits } from "discord.js";
import { checkAutoModBypassPerms } from "./CheckManageServerPerms.js";
import DefaultConfig from "./ConfigHandler.js";
import { log } from "./Logger.js";

const CACHE_TTL_MS = 5 * 60 * 1000;
const NO_PERM_TTL_MS = 30 * 1000;
const ruleCache = new Map();

export function invalidateGuildAutoModCache(guildId) {
  if (!guildId) return;
  ruleCache.delete(guildId);
}

async function getBlockingAutoModRules(discordClient, guildId) {
  const cached = ruleCache.get(guildId);
  if (cached && Date.now() - cached.fetchedAt < (cached.noPerm ? NO_PERM_TTL_MS : CACHE_TTL_MS)) {
    return cached.noPerm ? [] : cached.rules;
  }

  const guild = discordClient.guilds.cache.get(guildId) ?? (await discordClient.guilds.fetch(guildId).catch(() => null));
  if (!guild) return [];

  let fetched;
  try {
    fetched = await guild.autoModerationRules.fetch();
  } catch (e) {
    log("DEBUG", `AutoMod fetch failed for guild ${guildId} (code=${e?.code ?? "unknown"}: ${e?.message ?? e})`);
    ruleCache.set(guildId, { rules: [], fetchedAt: Date.now(), noPerm: true });
    return [];
  }

  const rules = [...fetched.values()].filter(
    rule => rule.enabled === true && rule.actions?.some(a => a.type === AutoModerationActionType.BlockMessage)
  );
  log("DEBUG", `AutoMod cached ${rules.length} blocking rule(s) for Discord guild ${guildId}`);
  ruleCache.set(guildId, { rules, fetchedAt: Date.now(), noPerm: false });
  return rules;
}

async function getExemptChannelIds(discordClient, targetEndpoint) {
  const ids = new Set();
  if (!targetEndpoint?.channelId) return ids;
  ids.add(targetEndpoint.channelId);

  const channel =
    discordClient.channels.cache.get(targetEndpoint.channelId) ??
    (await discordClient.channels.fetch(targetEndpoint.channelId).catch(() => null));
  if (!channel) return ids;

  if (channel.parentId) {
    ids.add(channel.parentId);
    if (channel.isThread?.()) {
      const parent =
        discordClient.channels.cache.get(channel.parentId) ??
        (await discordClient.channels.fetch(channel.parentId).catch(() => null));
      if (parent?.parentId) ids.add(parent.parentId);
    }
  }
  return ids;
}

function escapeRegex(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function compileKeywordPattern(raw, flags = "iu") {
  const trimmed = String(raw ?? "").trim();
  if (!trimmed) return null;

  const startsWild = trimmed.startsWith("*");
  const endsWild = trimmed.endsWith("*") && trimmed.length > 1;
  const inner = trimmed.slice(startsWild ? 1 : 0, endsWild ? trimmed.length - 1 : undefined);
  if (!inner) return null;

  const core = escapeRegex(inner);
  let source;
  if (startsWild && endsWild) {
    source = core;
  } else if (startsWild) {
    source = `${core}(?=$|[\\s\\p{P}\\p{S}])`;
  } else if (endsWild) {
    source = `(?<=^|[\\s\\p{P}\\p{S}])${core}`;
  } else {
    source = `(?<=^|[\\s\\p{P}\\p{S}])${core}(?=$|[\\s\\p{P}\\p{S}])`;
  }

  try {
    return new RegExp(source, flags);
  } catch (e) {
    log("DEBUG", `Failed to compile AutoMod keyword pattern "${raw}"`, e);
    return null;
  }
}

function maskAllowList(text, allowList) {
  let result = text;
  for (const raw of allowList) {
    const regex = compileKeywordPattern(raw, "giu");
    if (!regex) continue;
    result = result.replace(regex, match => " ".repeat(match.length));
  }
  return result;
}

function compileRustRegex(pattern) {
  let source = String(pattern ?? "");
  if (!source) return null;

  let flags = "";
  const inlineMatch = source.match(/^\(\?([ims]+)\)/);
  if (inlineMatch) {
    flags = [...new Set(inlineMatch[1])].join("");
    source = source.slice(inlineMatch[0].length);
  }

  try {
    return new RegExp(source, `${flags}u`);
  } catch {
    try {
      return new RegExp(source, flags);
    } catch (e) {
      log("DEBUG", `Skipping unsupported AutoMod regex pattern "${pattern}"`, e);
      return null;
    }
  }
}

export function evaluateAutoModRule(rule, texts) {
  if (!rule || !Array.isArray(texts) || texts.length === 0) return { matched: false };

  const metadata = rule.triggerMetadata ?? {};

  if (rule.triggerType === AutoModerationRuleTriggerType.Keyword) {
    const allowList = metadata.allowList ?? [];
    const keywordFilter = metadata.keywordFilter ?? [];
    const regexPatterns = metadata.regexPatterns ?? [];

    for (const text of texts) {
      const masked = allowList.length > 0 ? maskAllowList(text, allowList) : text;

      for (const kw of keywordFilter) {
        const regex = compileKeywordPattern(kw);
        if (regex && regex.test(masked)) {
          return { matched: true, reason: "keyword" };
        }
      }

      for (const pat of regexPatterns) {
        const regex = compileRustRegex(pat);
        if (regex && regex.test(masked)) {
          return { matched: true, reason: "keyword" };
        }
      }
    }
    return { matched: false };
  }

  if (rule.triggerType === AutoModerationRuleTriggerType.MentionSpam) {
    const limit = metadata.mentionTotalLimit;
    if (typeof limit === "number" && limit > 0) {
      const uniqueIds = new Set();
      const mentionRegex = /<@(?:!?|&)(\d{17,20})>/g;
      for (const text of texts) {
        for (const match of text.matchAll(mentionRegex)) {
          uniqueIds.add(match[1]);
        }
      }
      if (uniqueIds.size > limit) {
        return { matched: true, reason: "mention_spam" };
      }
    }
    return { matched: false };
  }

  return { matched: false };
}

function collectRenderTexts(render) {
  return [
    render?.content,
    render?.poll?.question?.text,
    ...(render?.poll?.answers?.map(a => a?.text) ?? []),
    ...(render?.embeds?.flatMap(e => {
      const d = e?.data ?? e;
      return [
        d?.title,
        d?.description,
        d?.author?.name,
        d?.footer?.text,
        ...(d?.fields?.flatMap(f => [f?.name, f?.value]) ?? []),
      ];
    }) ?? []),
  ].filter(t => typeof t === "string" && t.length > 0);
}

export async function checkDiscordAutoMod(umsg, targetEndpoint, render, discordClient) {
  try {
    if (!targetEndpoint || targetEndpoint.platform !== "discord" || !discordClient) {
      return { blocked: false };
    }

    const blockingRules = await getBlockingAutoModRules(discordClient, targetEndpoint.guildId);
    if (blockingRules.length === 0) return { blocked: false };

    const exemptChannelIds = await getExemptChannelIds(discordClient, targetEndpoint);
    const applicableRules = blockingRules.filter(rule => {
      if (!rule.exemptChannels) return true;
      for (const id of exemptChannelIds) {
        if (rule.exemptChannels.has(id)) return false;
      }
      return true;
    });
    if (applicableRules.length === 0) return { blocked: false };

    let targetMember = null;
    if (!umsg?.webhookId && umsg?.author?.id) {
      if (umsg.platform === "fluxer") {
        const bypassed = await checkAutoModBypassPerms(umsg.guildId, umsg.author.id, umsg.client);
        if (bypassed) {
          log("DEBUG", `AutoMod bypass ${umsg.platform} user=${umsg.author.id} guild=${targetEndpoint.guildId}`);
          return { blocked: false };
        }
      } else if (umsg.platform === "discord") {
        if (DefaultConfig.AdminAccountIds.includes(umsg.author.id)) {
          log("DEBUG", `AutoMod bypass ${umsg.platform} user=${umsg.author.id} guild=${targetEndpoint.guildId}`);
          return { blocked: false };
        }
        const targetGuild =
          discordClient.guilds.cache.get(targetEndpoint.guildId) ??
          (await discordClient.guilds.fetch(targetEndpoint.guildId).catch(() => null));
        targetMember = targetGuild ? await targetGuild.members.fetch(umsg.author.id).catch(() => null) : null;
        if (
          targetMember?.permissions?.has(PermissionFlagsBits.Administrator) ||
          targetMember?.permissions?.has(PermissionFlagsBits.ManageGuild)
        ) {
          log("DEBUG", `AutoMod bypass ${umsg.platform} user=${umsg.author.id} guild=${targetEndpoint.guildId}`);
          return { blocked: false };
        }
      }
    }

    const texts = collectRenderTexts(render);
    if (texts.length === 0) return { blocked: false };

    for (const rule of applicableRules) {
      if (targetMember && rule.exemptRoles?.some((_, roleId) => targetMember.roles.cache.has(roleId))) {
        continue;
      }
      const res = evaluateAutoModRule(rule, texts);
      if (res.matched) {
        return { blocked: true, ruleName: rule.name, reason: res.reason };
      }
    }

    return { blocked: false };
  } catch (e) {
    log("DEBUG", `Discord AutoMod check failed for endpoint ${targetEndpoint?.id ?? "unknown"}`, e);
    return { blocked: false };
  }
}
