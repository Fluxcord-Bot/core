import { PendingJoinRequests } from "../../utils/CommandHandler.js";
import { BridgeEndpoint } from "../../db/index.js";
import { attachChannelToGroup } from "../../utils/SetupHelper.js";
import { mirrorTopicFromEndpoint } from "../../utils/TopicMirror.js";
import { resolveFluxerClient } from "../../utils/FluxerClients.js";
import { resolveNameIndicator, indicatorPrefix } from "../../utils/NameIndicator.js";
import changeBotBio from "../../utils/ChangeBotBio.js";
import Config from "../../utils/ConfigHandler.js";

const command = {
  groupNames: ["bridge", "b"],
  name: "join-approve",
  description: "Approve a pending bridge join request",
  requireElevated: true,
  params: "<requestId>",
  slashOptions: [{ name: "request_id", type: "string", required: true }],
  async run(params, message, discordClient) {
    const requestId = params[0]?.trim();
    if (!requestId) {
      await message.reply(`Usage: \`${Config.BotPrefix}bridge join-approve <requestId>\``);
      return;
    }

    const request = PendingJoinRequests.get(requestId);
    if (!request) {
      await message.reply(`Join request \`${requestId}\` was not found or has expired.`);
      return;
    }

    if (message.channelId !== request.ownerChannelId) {
      await message.reply("You can only approve this request from the bridge group's approval channel.");
      return;
    }

    const targetClient = request.platform === "fluxer" ? resolveFluxerClient(request.instanceId) : discordClient;
    let targetChannel;
    try {
      targetChannel = await targetClient.channels.fetch(request.channelId);
    } catch {
      PendingJoinRequests.delete(requestId);
      await message.reply("The requesting channel could not be found.");
      return;
    }

    const endpoint = await attachChannelToGroup(request.groupId, {
      platform: request.platform,
      instanceId: request.instanceId,
      channel: targetChannel,
    });

    PendingJoinRequests.delete(requestId);

    if (!endpoint) {
      await message.reply("Failed to attach the channel to the bridge group.");
      return;
    }

    try {
      await mirrorTopicFromEndpoint(endpoint, targetChannel.topic ?? null, discordClient);
    } catch {}
    if (targetChannel.guild) await changeBotBio(targetChannel.guild);

    const otherEndpoints = await BridgeEndpoint.findAll({
      where: { groupId: request.groupId, kind: "channel" },
    });
    for (const other of otherEndpoints) {
      if (other.id === endpoint.id) continue;
      try {
        const indicator = await resolveNameIndicator(other.guildId, request.guildId);
        const prefix = indicatorPrefix(request.platform, indicator);
        const joinNotice = `*${prefix}${request.guildName} #**${request.channelName}** joined this bridge group*`;
        const otherClient = other.platform === "fluxer" ? resolveFluxerClient(other.instanceId ?? "default") : discordClient;
        const otherChannel = await otherClient.channels.fetch(other.channelId);
        await otherChannel.send(joinNotice);
      } catch {}
    }

    try {
      await targetChannel.send(`🎉 Joined bridge group ${request.joinCode}!`);
    } catch {}

    await message.reply(`Approved join request \`${requestId}\`.`);
  },
};

export default command;
