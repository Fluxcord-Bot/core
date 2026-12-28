import { Message as FluxerMessage } from "@fluxerjs/core";
import { BridgeEndpoint, BridgeGroup } from "../../db/index.js";
import { PendingJoinRequests } from "../../utils/CommandHandler.js";
import RandomString from "../../utils/RandomString.js";
import { checkBotPermissions } from "../../utils/CheckBotPerms.js";
import { isVoiceChannel } from "../../utils/AnnouncementPublish.js";
import { resolveChannelNsfw } from "../../utils/ChannelNsfw.js";
import { attachChannelToGroup } from "../../utils/SetupHelper.js";
import { mirrorTopicFromEndpoint } from "../../utils/TopicMirror.js";
import { instanceIdOfClient, resolveFluxerClient } from "../../utils/FluxerClients.js";
import { resolveNameIndicator, indicatorPrefix } from "../../utils/NameIndicator.js";
import changeBotBio from "../../utils/ChangeBotBio.js";
import Config from "../../utils/ConfigHandler.js";

const command = {
  groupNames: ["bridge", "b"],
  name: "join",
  topLevelAliases: ["join"],
  description: "Join an existing bridge group using a join code",
  requireElevated: true,
  params: "<code>",
  slashOptions: [{ name: "code", type: "string", required: true }],
  async run(params, message, discordClient, fluxerClient) {
    const code = params[0]?.trim();
    if (!code) {
      await message.reply(`Usage: \`${Config.BotPrefix}join <code>\``);
      return;
    }

    const isFluxer = message instanceof FluxerMessage;
    const platform = isFluxer ? "fluxer" : "discord";
    const instanceId = isFluxer ? (instanceIdOfClient(fluxerClient) ?? "default") : "default";

    const botPerms = checkBotPermissions(message.guild.members.me, message.channel);
    if (!botPerms.hasAllCritical) {
      await message.reply(
        `Fluxcord doesn't have these critical permissions on this server or channel: ${[...botPerms.missingCritical, ...botPerms.missingGuildCritical].join(", ")}\nPlease add those permissions to the bot first before using this command.`
      );
      return;
    }

    const group = await BridgeGroup.findOne({ where: { joinCode: code } });
    if (!group) {
      await message.reply(`No bridge group found with join code \`${code}\`.`);
      return;
    }

    const existing = await BridgeEndpoint.findOne({
      where: {
        groupId: group.id,
        platform,
        channelId: message.channelId,
      },
    });
    if (existing) {
      await message.reply("This channel is already in that bridge group.");
      return;
    }

    const currentChannel = await message.client.channels.fetch(message.channelId);
    const referenceEndpoint = await BridgeEndpoint.findOne({
      where: {
        groupId: group.id,
        kind: "channel",
      },
    });

    if (referenceEndpoint) {
      const refClient =
        referenceEndpoint.platform === "fluxer" ? resolveFluxerClient(referenceEndpoint.instanceId ?? "default") : discordClient;
      try {
        const refChannel = await refClient.channels.fetch(referenceEndpoint.channelId);
        if (isVoiceChannel(currentChannel) !== isVoiceChannel(refChannel)) {
          await message.reply("You can only join with a matching channel type (voice to voice, text to text).");
          return;
        }
        const [currentNsfw, refNsfw] = await Promise.all([
          resolveChannelNsfw(isFluxer ? fluxerClient : discordClient, currentChannel),
          resolveChannelNsfw(refClient, refChannel),
        ]);
        if (currentNsfw !== refNsfw) {
          await message.reply("Both channels need to match NSFW status to bridge them.");
          return;
        }
      } catch {}
    }

    if (group.joinMode === "automatic") {
      const endpoint = await attachChannelToGroup(group.id, {
        platform,
        instanceId,
        channel: currentChannel,
      });
      if (!endpoint) {
        await message.reply("Failed to attach this channel to the bridge group.");
        return;
      }
      try {
        await mirrorTopicFromEndpoint(endpoint, currentChannel.topic ?? null, discordClient);
      } catch {}
      if (message.guild) await changeBotBio(message.guild);

      const otherEndpoints = await BridgeEndpoint.findAll({
        where: { groupId: group.id, kind: "channel" },
      });
      for (const other of otherEndpoints) {
        if (other.id === endpoint.id) continue;
        try {
          const indicator = await resolveNameIndicator(other.guildId, message.guildId);
          const prefix = indicatorPrefix(platform, indicator);
          const joinNotice = `*${prefix}${message.guild?.name ?? message.guildId} #**${currentChannel.name ?? message.channelId}** joined this bridge group*`;
          const otherClient = other.platform === "fluxer" ? resolveFluxerClient(other.instanceId ?? "default") : discordClient;
          const otherChannel = await otherClient.channels.fetch(other.channelId);
          await otherChannel.send(joinNotice);
        } catch {}
      }

      await message.reply(`🎉 Joined bridge group ${code}!`);
      return;
    }

    const ownerChannelId = group.joinOwnerChannelId || referenceEndpoint?.channelId;
    const ownerPlatform = group.joinOwnerPlatform || referenceEndpoint?.platform;
    const ownerInstanceId = group.joinOwnerInstanceId || referenceEndpoint?.instanceId || "default";

    if (!ownerChannelId || !ownerPlatform) {
      await message.reply("This bridge group does not have an approval channel configured.");
      return;
    }

    const requestId = RandomString(6);
    PendingJoinRequests.set(requestId, {
      groupId: group.id,
      joinCode: code,
      platform,
      instanceId,
      guildId: message.guildId,
      guildName: message.guild?.name ?? message.guildId,
      channelId: message.channelId,
      channelName: currentChannel.name ?? message.channelId,
      requesterId: message.author.id,
      ownerChannelId,
      ownerPlatform,
      ownerInstanceId,
    });

    try {
      const ownerClient = ownerPlatform === "fluxer" ? resolveFluxerClient(ownerInstanceId) : discordClient;
      const ownerChannel = await ownerClient.channels.fetch(ownerChannelId);
      await ownerChannel.send(
        `**#${currentChannel.name}** on ${message.guild?.name ?? message.guildId} (${platform}) is trying to join. Approve/deny using \`${Config.BotPrefix}bridge join-[approve|deny] ${requestId}\`.`
      );
    } catch {
      PendingJoinRequests.delete(requestId);
      await message.reply("Failed to send the join request to the bridge group's approval channel.");
      return;
    }

    await message.reply(`Join request \`${requestId}\` sent for approval.`);
  },
};

export default command;
