import { MessageLink } from "../../db/index.js";
import { Op } from "sequelize";
import { sendFluxerBotMessage, sendFluxerWebhook } from "../FluxerWebhookSend.js";
import { getDiscordWebhook, hasFluxerWebhook, invalidateFluxerWebhookCache } from "../Webhooks.js";
import { createWebhookFor } from "../SetupHelper.js";
import { BridgeEndpoint } from "../../db/index.js";
import { resolveDiscordThreadChannel } from "../DiscordThreadResolver.js";
import { maybePublishDiscordMessage, maybePublishFluxerMessage } from "../AnnouncementPublish.js";
import { resolveFluxerClient } from "../FluxerClients.js";
import { withFluxerRateLimit } from "../FluxerRateLimit.js";
import { recordRelay, isDeletedGroup } from "../Bridging.js";
import { deleteDiscordCopy, deleteFluxerCopy } from "../LogicalMessage.js";
import { log } from "../Logger.js";

function isUnknownMessage(error) {
  return error?.code === "UNKNOWN_MESSAGE" || error?.code === "MESSAGE_NOT_FOUND";
}

function isEmojiRejected(error) {
  const text = `${error?.code ?? ""} ${error?.message ?? ""} ${error?.rawBody ? JSON.stringify(error.rawBody) : ""} ${
    error?.errors ? JSON.stringify(error.errors) : ""
  }`;
  return /emoji/i.test(text);
}

function stripDiscordPollEmojis(poll) {
  return {
    ...poll,
    answers: poll.answers.map(answer =>
      typeof answer.emoji === "string" && answer.emoji.includes(":") ? { text: answer.text } : answer
    ),
  };
}

function stripFluxerPollEmojis(poll) {
  return {
    ...poll,
    answers: poll.answers.map(answer =>
      answer.poll_media?.emoji?.id ? { poll_media: { text: answer.poll_media.text } } : answer
    ),
  };
}

function pollAttribution(umsg, render) {
  const author = umsg.author;
  const name = render.username ?? author?.globalName ?? author?.username;
  if (!name) return null;
  const discriminator = author?.discriminator == null ? null : String(author.discriminator);
  const hidden = discriminator === "0" || discriminator === "0000";
  const safeUsername = author?.username ? String(author.username).replace(/@/g, "@\u200b") : null;
  const handle = safeUsername
    ? discriminator && !hidden
      ? ` (@${safeUsername}#${discriminator})`
      : ` (@${safeUsername})`
    : "";
  return `-# Poll by ${String(name).replace(/@/g, "@\u200b")}${handle}`;
}

function pollContent(umsg, render, anonymousNote = false) {
  const lines = [render.content, pollAttribution(umsg, render)];
  if (anonymousNote && umsg.poll?.anonymousVoting) lines.push("-# Anonymous poll");
  return lines.filter(Boolean).join("\n");
}

async function sendDiscordPoll(umsg, targetEndpoint, render, ctx) {
  const channel = await ctx.discordClient.channels.fetch(targetEndpoint.channelId).catch(() => null);
  if (!channel) return null;

  const content = pollContent(umsg, render, true);
  const payload = {
    content,
    embeds: render.embeds,
    allowedMentions: render.allowedMentions,
    flags: render.flags,
    poll: render.poll,
  };

  let sent;
  try {
    sent = await channel.send(payload);
  } catch (e) {
    if (isEmojiRejected(e)) {
      try {
        sent = await channel.send({ ...payload, poll: stripDiscordPollEmojis(payload.poll) });
        log("DISCORD", `Retried bridge ${umsg.platform} poll ${umsg.id} without unsupported poll emoji`);
      } catch (e2) {
        log("DISCORD", `Failed to bridge ${umsg.platform} poll ${umsg.id} into Discord channel ${targetEndpoint.channelId}`, e2);
        throw e2;
      }
    } else {
      log("DISCORD", `Failed to bridge ${umsg.platform} poll ${umsg.id} into Discord channel ${targetEndpoint.channelId}`, e);
      throw e;
    }
  }

  if (render.files?.length) {
    try {
      await channel.send({ files: render.files, allowedMentions: { parse: [] } });
    } catch {}
  }

  try {
    await maybePublishDiscordMessage(ctx.discordClient, targetEndpoint, sent.id);
  } catch {}

  log("DEBUG", `Pipeline bridged poll ${umsg.platform}Id=${umsg.id} discordId=${sent.id} endpoint=${targetEndpoint.id}`);
  return sent;
}

async function sendFluxerPoll(umsg, targetEndpoint, render) {
  const fluxerClient = resolveFluxerClient(targetEndpoint.instanceId);
  const content = pollContent(umsg, render);
  let params = {
    content,
    embeds: render.embeds,
    files: render.files,
    poll: render.poll,
    allowed_mentions: render.allowedMentions,
    flags: render.flags,
    ...(render.messageReferenceOption ? { message_reference: render.messageReferenceOption } : {}),
  };

  let sent;
  let strippedEmoji = false;
  for (let attempt = 0; attempt < 3 && !sent; attempt++) {
    try {
      sent = await sendFluxerBotMessage(fluxerClient, targetEndpoint.channelId, params);
    } catch (e) {
      if (params.message_reference && isUnknownMessage(e)) {
        const { message_reference, ...rest } = params;
        params = rest;
        continue;
      }
      if (params.poll && !strippedEmoji && isEmojiRejected(e)) {
        strippedEmoji = true;
        params = { ...params, poll: stripFluxerPollEmojis(params.poll) };
        log("FLUXER", `Retried bridge ${umsg.platform} poll ${umsg.id} without unsupported poll emoji`);
        continue;
      }
      log("FLUXER", `Failed to bridge ${umsg.platform} poll ${umsg.id} into Fluxer channel ${targetEndpoint.channelId}`, e);
      throw e;
    }
  }

  if (!sent) {
    throw new Error(`Failed to bridge ${umsg.platform} poll ${umsg.id} into Fluxer channel ${targetEndpoint.channelId}`);
  }

  try {
    await maybePublishFluxerMessage(fluxerClient, targetEndpoint, sent.id);
  } catch {}

  log("DEBUG", `Pipeline bridged poll ${umsg.platform}Id=${umsg.id} fluxerId=${sent.id} endpoint=${targetEndpoint.id}`);
  return sent;
}

export async function sendToTarget(umsg, targetEndpoint, render, ctx, relayMeta) {
  if (targetEndpoint.webhookId) {
    recordRelay(targetEndpoint.id, targetEndpoint.webhookId, relayMeta.linkGroup, relayMeta.sourceGroupId ?? null);
  }
  const sent =
    targetEndpoint.platform === "discord"
      ? await sendToDiscordEndpoint(umsg, targetEndpoint, render, ctx, relayMeta)
      : await sendToFluxerEndpoint(umsg, targetEndpoint, render, relayMeta);
  if (sent?.id && isDeletedGroup(relayMeta.linkGroup)) {
    try {
      if (targetEndpoint.platform === "discord") await deleteDiscordCopy(ctx?.discordClient, targetEndpoint, sent.id);
      else await deleteFluxerCopy(targetEndpoint, sent.id);
      log("DEBUG", `Undid copy ${sent.id} on ${targetEndpoint.platform} for deleted group ${relayMeta.linkGroup}`);
    } catch (e) {
      log("BRIDGE", `Failed to undo copy ${sent.id} of deleted group ${relayMeta.linkGroup}`, e);
    }
    await MessageLink.destroy({ where: { linkGroup: relayMeta.linkGroup } }).catch(() => {});
    return null;
  }

  if (sent?.id && relayMeta.endpoints?.length) {
    try {
      await MessageLink.update(
        { messageId: sent.id },
        { where: { linkGroup: relayMeta.linkGroup, endpointId: { [Op.in]: relayMeta.endpoints.map(e => e.id) } } }
      );
    } catch (e) {
      log("DB", `Failed to backfill copy id for endpoint ${targetEndpoint.id}`, e);
    }
    try {
      const rows = await MessageLink.findAll({ where: { linkGroup: relayMeta.linkGroup }, raw: true });
      log(
        "DEBUG",
        `LinkState group=${relayMeta.linkGroup} afterSend endpoint=${targetEndpoint.id} sentId=${sent.id} rows=[${rows
          .map(r => `${r.endpointId}:${r.messageId}`)
          .join(", ")}]`
      );
    } catch {}
  }
  return sent;
}

export async function sendEarlyBridge(umsg, targetEndpoint, earlyRender, ctx) {
  try {
    if (targetEndpoint.platform === "discord") {
      if (!targetEndpoint.webhookId) return null;
      const webhook = await getDiscordWebhook(ctx.discordClient, targetEndpoint);
      if (!webhook) return null;
      let threadId = null;
      if (targetEndpoint.kind === "thread") threadId = targetEndpoint.channelId;
      else
        threadId = (await resolveDiscordThreadChannel(ctx.discordClient, targetEndpoint.channelId).catch(() => null))?.id ?? null;
      const msg = await webhook.send({
        content: earlyRender.content,
        username: earlyRender.username,
        avatarURL: earlyRender.avatarURL,
        allowedMentions: earlyRender.allowedMentions,
        flags: earlyRender.flags,
        ...(threadId ? { threadId } : {}),
      });
      log("DEBUG", `Pipeline early bridge id=${umsg.id} discordId=${msg.id} endpoint=${targetEndpoint.id}`);
      return msg;
    }
    if (!targetEndpoint.webhookId) return null;
    const fluxerClient = resolveFluxerClient(targetEndpoint.instanceId);
    const msg = await sendFluxerWebhook(targetEndpoint.webhookId, targetEndpoint.webhookToken, fluxerClient, {
      content: earlyRender.content,
      username: earlyRender.username,
      avatar_url: earlyRender.avatarURL,
      files: [],
      message_reference: earlyRender.messageReferenceOption,
      allowed_mentions: earlyRender.allowedMentions,
      flags: earlyRender.flags,
      channelId: targetEndpoint.channelId,
      ...(targetEndpoint.kind === "thread" ? { threadId: targetEndpoint.channelId } : {}),
    });
    log("DEBUG", `Pipeline early bridge id=${umsg.id} fluxerId=${msg?.id} endpoint=${targetEndpoint.id}`);
    return msg;
  } catch (e) {
    log("DEBUG", `Early bridge placeholder failed for ${umsg.id} endpoint=${targetEndpoint.id}`, e);
    return null;
  }
}

async function sendToDiscordEndpoint(umsg, targetEndpoint, render, ctx, relayMeta) {
  if (render.poll && !render.editMessageId) return await sendDiscordPoll(umsg, targetEndpoint, render, ctx);
  if (!targetEndpoint.webhookId) {
    log("DEBUG", `Pipeline skip target endpoint=${targetEndpoint.id} reason=noDiscordWebhook`);
    return null;
  }

  const webhook = await getDiscordWebhook(ctx.discordClient, targetEndpoint);
  if (!webhook) return null;

  let threadId = null;
  if (targetEndpoint.kind === "thread") {
    threadId = targetEndpoint.channelId;
  } else {
    const discordThread = await resolveDiscordThreadChannel(ctx.discordClient, targetEndpoint.channelId).catch(() => null);
    if (discordThread?.archived && !discordThread.locked) {
      try {
        await discordThread.setArchived(false);
      } catch (e) {
        log("DISCORD", `Failed to unarchive bridged Discord thread ${discordThread.id}`, e);
      }
    }
    threadId = discordThread?.id ?? null;
  }

  const cloudFiles = render.attachmentUploads?.length ? render.attachmentUploads : null;

  const sendPayload = extra => ({
    content: render.content,
    embeds: render.embeds,
    username: render.username,
    avatarURL: render.avatarURL,
    files: cloudFiles ? [] : render.files,
    allowedMentions: render.allowedMentions,
    flags: render.flags,
    ...(threadId ? { threadId } : {}),
    ...(cloudFiles ? { attachments: cloudFiles } : {}),
    ...extra,
  });

  let sent;
  try {
    if (render.editMessageId) {
      try {
        sent = await webhook.editMessage(render.editMessageId, {
          content: render.content,
          embeds: render.embeds,
          files: cloudFiles ? [] : render.files,
          flags: render.flags,
          ...(cloudFiles ? { attachments: cloudFiles } : {}),
          ...(threadId ? { threadId } : {}),
        });
      } catch (e) {
        log("DISCORD", `Failed to edit early bridged Discord message ${render.editMessageId}`, e);
        try {
          await webhook.deleteMessage(render.editMessageId, threadId ?? undefined);
        } catch {}
        sent = await webhook.send(sendPayload());
      }
    } else {
      sent = await webhook.send(sendPayload());
    }
  } catch (e) {
    log("DISCORD", `Failed to bridge ${umsg.platform} message ${umsg.id} into Discord channel ${targetEndpoint.channelId}`, e);
    return null;
  }

  recordRelay(targetEndpoint.id, targetEndpoint.webhookId, relayMeta.linkGroup, relayMeta.sourceGroupId ?? null);

  try {
    await maybePublishDiscordMessage(ctx.discordClient, targetEndpoint, sent.id);
  } catch {}

  log("DEBUG", `Pipeline bridged ${umsg.platform}Id=${umsg.id} discordId=${sent.id} endpoint=${targetEndpoint.id}`);
  return sent;
}

async function ensureFluxerWebhook(targetEndpoint, fluxerClient) {
  try {
    const parent =
      targetEndpoint.kind === "thread" && targetEndpoint.parentEndpointId
        ? await BridgeEndpoint.findByPk(targetEndpoint.parentEndpointId)
        : null;
    const webhookChannelId = parent?.channelId ?? targetEndpoint.channelId;
    const channel = await fluxerClient.channels.fetch(webhookChannelId);
    const webhook = await createWebhookFor(
      channel,
      "fluxer",
      `Fluxcord Bridge (${webhookChannelId} F ${targetEndpoint.guildId})`
    );
    if (!webhook) return false;
    targetEndpoint.webhookId = webhook.id;
    targetEndpoint.webhookToken = webhook.token;
    await BridgeEndpoint.update(
      { webhookId: webhook.id, webhookToken: webhook.token },
      { where: { id: targetEndpoint.id } }
    );
    if (parent) {
      parent.webhookId = webhook.id;
      parent.webhookToken = webhook.token;
      await BridgeEndpoint.update(
        { webhookId: webhook.id, webhookToken: webhook.token },
        { where: { id: parent.id } }
      );
    }
    log("DEBUG", `Pipeline lazily created fluxer webhook endpoint=${targetEndpoint.id} webhook=${webhook.id}`);
    return true;
  } catch (e) {
    log("FLUXER", `Failed to lazily create webhook for endpoint ${targetEndpoint.id}`, e);
    return false;
  }
}

async function sendToFluxerEndpoint(umsg, targetEndpoint, render, relayMeta) {
  if (render.poll && !render.editMessageId) return await sendFluxerPoll(umsg, targetEndpoint, render);
  const fluxerClient = resolveFluxerClient(targetEndpoint.instanceId);

  if (!targetEndpoint.webhookId) {
    const made = await ensureFluxerWebhook(targetEndpoint, fluxerClient);
    if (!made) {
      log("DEBUG", `Pipeline skip target endpoint=${targetEndpoint.id} reason=noFluxerWebhook`);
      return null;
    }
  }

  if (!render.editMessageId) {
    const webhookExists = await hasFluxerWebhook(fluxerClient, targetEndpoint.channelId, targetEndpoint.webhookId);
    if (!webhookExists) {
      invalidateFluxerWebhookCache(targetEndpoint.channelId);
      const made = await ensureFluxerWebhook(targetEndpoint, fluxerClient);
      if (!made) {
        log("DEBUG", `Pipeline skip target endpoint=${targetEndpoint.id} reason=missingFluxerWebhook`);
        try {
          await MessageLink.destroy({ where: { linkGroup: relayMeta.linkGroup, endpointId: targetEndpoint.id } });
        } catch (e) {
          log("DB", `Failed to clean link rows for missing webhook endpoint ${targetEndpoint.id}`, e);
        }
        return null;
      }
    }
  }

  let sent;
  try {
    if (render.editMessageId) {
      const threadSuffix = targetEndpoint.kind === "thread" ? `?thread_id=${targetEndpoint.channelId}` : "";
      try {
        await withFluxerRateLimit(
          () =>
            fluxerClient.rest.patch(
              `/webhooks/${targetEndpoint.webhookId}/${targetEndpoint.webhookToken}/messages/${render.editMessageId}${threadSuffix}`,
              {
                body: {
                  content: render.content,
                  embeds: render.embeds,
                  allowed_mentions: render.allowedMentions,
                  flags: render.flags,
                },
                auth: false,
              }
            ),
          `webhook-patch:${targetEndpoint.webhookId}`
        );
      } catch (e) {
        log("FLUXER", `Failed to edit early bridged Fluxer message ${render.editMessageId}`, e);
      }
      sent = { id: render.editMessageId };
    } else {
      let params = {
        content: render.content,
        username: render.username,
        avatar_url: render.avatarURL,
        embeds: render.embeds,
        files: render.files,
        message_reference: render.messageReferenceOption,
        allowed_mentions: render.allowedMentions,
        flags: render.flags,
        channelId: targetEndpoint.channelId,
        ...(targetEndpoint.kind === "thread" ? { threadId: targetEndpoint.channelId } : {}),
      };
      for (let attempt = 0; attempt < 3 && !sent; attempt++) {
        try {
          sent = await sendFluxerWebhook(targetEndpoint.webhookId, targetEndpoint.webhookToken, fluxerClient, params);
        } catch (e) {
          if (params.message_reference && (e?.code === "UNKNOWN_MESSAGE" || e?.code === "MESSAGE_NOT_FOUND")) {
            log("DEBUG", `Pipeline retry without message_reference ${umsg.platform} message ${umsg.id} endpoint=${targetEndpoint.id}`);
            const { message_reference, ...rest } = params;
            params = rest;
            continue;
          }
          log("FLUXER", `Failed to bridge ${umsg.platform} message ${umsg.id} into Fluxer channel ${targetEndpoint.channelId}`, e);
          return null;
        }
      }
      if (!sent) return null;
    }
  } catch (e) {
    log("FLUXER", `Failed to bridge ${umsg.platform} message ${umsg.id} into Fluxer channel ${targetEndpoint.channelId}`, e);
    return null;
  }

  recordRelay(targetEndpoint.id, targetEndpoint.webhookId, relayMeta.linkGroup, relayMeta.sourceGroupId ?? null);

  try {
    await maybePublishFluxerMessage(fluxerClient, targetEndpoint, sent?.id);
  } catch {}

  log(
    "DEBUG",
    `Pipeline bridged ${umsg.platform}Id=${umsg.id} fluxerId=${sent?.id} instance=${targetEndpoint.instanceId} endpoint=${targetEndpoint.id}`
  );
  return sent;
}
