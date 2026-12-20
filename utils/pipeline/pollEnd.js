import { MessageLink } from "../../db/index.js";
import { resolveFluxerClient } from "../FluxerClients.js";
import { withFluxerRateLimit } from "../FluxerRateLimit.js";
import { sendFluxerBotMessage } from "../FluxerWebhookSend.js";
import { log } from "../Logger.js";

const ENDED_POLL_TTL_MS = 10 * 60 * 1000;
const endedPollGroups = new Map();

function markEndedPollGroup(linkGroup) {
  if (!linkGroup) return;
  endedPollGroups.set(linkGroup, Date.now());
  if (endedPollGroups.size > 2000) {
    const now = Date.now();
    for (const [key, at] of endedPollGroups) {
      if (now - at > ENDED_POLL_TTL_MS) endedPollGroups.delete(key);
    }
  }
}

function isEndedPollGroup(linkGroup) {
  if (!linkGroup) return false;
  const at = endedPollGroups.get(linkGroup);
  if (!at) return false;
  if (Date.now() - at > ENDED_POLL_TTL_MS) {
    endedPollGroups.delete(linkGroup);
    return false;
  }
  return true;
}

function isSelfAuthored(umsg) {
  const selfIds = [umsg.client?.user?.id, umsg.ctx?.discordClient?.user?.id, umsg.ctx?.defaultFluxerClient?.user?.id].filter(
    Boolean
  );
  return Boolean(umsg.author?.id && selfIds.includes(umsg.author.id));
}

export function isPollResult(umsg) {
  return umsg.type === 46;
}

function extractDiscordPollResults(poll) {
  if (!poll) return null;
  const answers = [...poll.answers.values()].map(answer => ({ text: answer.text ?? "", count: answer.voteCount ?? 0 }));
  return {
    question: poll.question?.text ?? "",
    answers,
    total: answers.reduce((sum, answer) => sum + answer.count, 0),
    anonymous: false,
  };
}

function extractFluxerPollResults(poll) {
  if (!poll) return null;
  const counts = new Map((poll.results?.answer_counts ?? []).map(count => [count.id, count.count]));
  const answers = (poll.answers ?? []).map(answer => ({
    text: answer.poll_media?.text ?? "",
    count: counts.get(answer.answer_id) ?? 0,
  }));
  return {
    question: poll.question?.text ?? "",
    answers,
    total: answers.reduce((sum, answer) => sum + answer.count, 0),
    anonymous: Boolean(poll.anonymous_voting),
  };
}

async function fetchPollResults(umsg, refMessageId) {
  if (umsg.platform === "discord") {
    const channel = await umsg.ctx.discordClient.channels.fetch(umsg.channelId);
    const message = await channel.messages.fetch(refMessageId);
    return extractDiscordPollResults(message.poll);
  }

  const client = umsg.client ?? resolveFluxerClient(umsg.instanceId);
  const raw = await client.rest.get(`/channels/${umsg.channelId}/messages/${refMessageId}`);
  return extractFluxerPollResults(raw?.poll);
}

async function fetchEndpointPollResults(umsg, endpoint, messageId) {
  if (endpoint.platform === "discord") {
    const channel = await umsg.ctx.discordClient.channels.fetch(endpoint.channelId);
    const message = await channel.messages.fetch(messageId);
    return extractDiscordPollResults(message.poll);
  }

  const client = resolveFluxerClient(endpoint.instanceId);
  const raw = await client.rest.get(`/channels/${endpoint.channelId}/messages/${messageId}`);
  return extractFluxerPollResults(raw?.poll);
}

function resultsFromEmbed(umsg) {
  const fields = Object.fromEntries((umsg.embeds?.[0]?.fields ?? []).map(field => [field.name, field.value]));
  if (!fields.poll_question_text) return null;
  const count = Number(fields.victor_answer_votes) || 0;
  return {
    question: fields.poll_question_text,
    answers: fields.victor_answer_text ? [{ text: fields.victor_answer_text, count }] : [],
    total: Number(fields.total_votes) || 0,
    anonymous: false,
  };
}

function mergePollResults(results) {
  const answers = new Map();
  let question = "";
  let total = 0;
  let anonymous = false;
  for (const poll of results) {
    if (!poll) continue;
    if (!question && poll.question) question = poll.question;
    total += Number(poll.total) || 0;
    anonymous = anonymous || Boolean(poll.anonymous);
    for (const answer of poll.answers ?? []) {
      const text = answer.text || "?";
      const merged = answers.get(text) ?? { text, count: 0 };
      merged.count += Number(answer.count) || 0;
      answers.set(text, merged);
    }
  }
  return { question, answers: [...answers.values()], total, anonymous };
}

function channelKey(endpoint) {
  return `${endpoint.platform}:${endpoint.instanceId ?? "default"}:${endpoint.channelId}`;
}

function instanceLabel(platform, instanceId) {
  if (platform === "fluxer") return `Fluxer (${instanceId ?? "default"})`;
  if (platform === "discord") return "Discord";
  return "bridged polls";
}

function formatResults(poll, sourceLabel) {
  const lines = [`**Poll results: ${poll.question || "Poll"}**`];
  const total = Number(poll.total) || 0;
  const totalLabel = `${total} total ${total === 1 ? "vote" : "votes"}`;

  if (total === 0) {
    lines.push("-# No votes were cast.");
  } else if (poll.answers.length === 0) {
    lines.push(`-# ${totalLabel} · no answer breakdown available`);
  } else {
    const max = Math.max(...poll.answers.map(answer => answer.count), 1);
    const barBlocks = 50;
    for (const answer of poll.answers) {
      const percent = Math.round((answer.count / total) * 100);
      const filled = answer.count > 0 ? Math.max(1, Math.round((answer.count / max) * barBlocks)) : 0;
      const bar = `\`${"█".repeat(filled)}${"░".repeat(barBlocks - filled)}\``;
      lines.push(`${answer.text || "?"} - ${answer.count} ${answer.count === 1 ? "vote" : "votes"} (${percent}%)\n${bar}`);
    }
    lines.push(`-# ${totalLabel}`);
  }

  lines.push(`-# ${poll.anonymous ? "Anonymous poll · " : ""}Results from ${sourceLabel || "bridged polls"}`);
  return lines.join("\n");
}

async function sendSummary(umsg, endpoint, content, replyToMessageId = null) {
  if (endpoint.platform === "discord") {
    const channel = await umsg.ctx.discordClient.channels.fetch(endpoint.channelId);
    await channel.send({
      content,
      allowedMentions: { parse: [], repliedUser: false },
      ...(replyToMessageId ? { reply: { messageReference: replyToMessageId, failIfNotExists: false } } : {}),
    });
    return;
  }
  const client = resolveFluxerClient(endpoint.instanceId);
  const payload = {
    content,
    allowed_mentions: { parse: [], replied_user: false },
    ...(replyToMessageId ? { message_reference: { message_id: replyToMessageId } } : {}),
  };
  try {
    await sendFluxerBotMessage(client, endpoint.channelId, payload);
  } catch (e) {
    if (replyToMessageId && (e?.code === "UNKNOWN_MESSAGE" || e?.code === "MESSAGE_NOT_FOUND")) {
      const { message_reference, ...rest } = payload;
      await sendFluxerBotMessage(client, endpoint.channelId, rest);
      return;
    }
    throw e;
  }
}

export async function endLinkedPolls(umsg) {
  if (isSelfAuthored(umsg)) {
    log("DEBUG", `Poll end skip ${umsg.platform} id=${umsg.id} reason=selfBotPollResult`);
    return;
  }
  const refMessageId = umsg.reference?.messageId;
  if (!refMessageId) return;

  const pollResults = (await fetchPollResults(umsg, refMessageId).catch(() => null)) ?? resultsFromEmbed(umsg);

  const rows = await MessageLink.findAll({ where: { messageId: refMessageId }, include: ["endpoint"] });
  const sourceRows = rows.filter(row => row.endpoint?.platform === umsg.platform && row.endpoint?.channelId === umsg.channelId);

  const resultsByChannel = new Map();
  const recordResults = (endpoint, results, replyToMessageId) => {
    if (!endpoint || !results) return;
    const key = channelKey(endpoint);
    if (resultsByChannel.has(key)) return;
    resultsByChannel.set(key, {
      endpoint,
      results,
      replyToMessageId,
      label: instanceLabel(endpoint.platform, endpoint.instanceId),
    });
  };

  recordResults(sourceRows[0]?.endpoint, pollResults, refMessageId);

  for (const sourceRow of sourceRows) {
    if (isEndedPollGroup(sourceRow.linkGroup)) continue;
    markEndedPollGroup(sourceRow.linkGroup);
    const siblings = await MessageLink.findAll({ where: { linkGroup: sourceRow.linkGroup }, include: ["endpoint"] });
    for (const sibling of siblings) {
      const endpoint = sibling.endpoint;
      if (!endpoint || !sibling.messageId) continue;
      if (endpoint.platform === umsg.platform && endpoint.channelId === umsg.channelId) continue;
      let siblingResults = null;
      try {
        if (endpoint.platform === "fluxer") {
          const client = resolveFluxerClient(endpoint.instanceId);
          const expired = await withFluxerRateLimit(
            () => client.rest.post(`/channels/${endpoint.channelId}/polls/${sibling.messageId}/expire`),
            `channel:${endpoint.channelId}`
          );
          siblingResults = extractFluxerPollResults(expired?.poll);
        } else {
          const channel = await umsg.ctx.discordClient.channels.fetch(endpoint.channelId);
          const message = await channel.messages.fetch(sibling.messageId);
          if (message.poll) {
            const ended = await message.poll.end();
            siblingResults = extractDiscordPollResults(ended?.poll ?? message.poll);
          }
        }
        log("DEBUG", `Poll end relayed source=${umsg.id} endpoint=${endpoint.id} message=${sibling.messageId}`);
      } catch (e) {
        log("DEBUG", `Poll end relay skipped source=${umsg.id} endpoint=${endpoint.id} message=${sibling.messageId}`, e);
      }

      if (!siblingResults) {
        siblingResults = await fetchEndpointPollResults(umsg, endpoint, sibling.messageId).catch(() => null);
      }

      recordResults(endpoint, siblingResults, sibling.messageId);
    }
  }

  const entries = [...resultsByChannel.values()];
  if (entries.length === 0) return;

  const merged = mergePollResults(entries.map(entry => entry.results));
  const labels = [...new Set(entries.map(entry => entry.label))].join(", ");
  const content = formatResults(merged, labels);

  for (const entry of entries) {
    try {
      await sendSummary(umsg, entry.endpoint, content, entry.replyToMessageId);
      log("DEBUG", `Poll results relayed source=${umsg.id} endpoint=${entry.endpoint.id}`);
    } catch (e) {
      log("DEBUG", `Poll results relay skipped source=${umsg.id} endpoint=${entry.endpoint.id}`, e);
    }
  }
}
