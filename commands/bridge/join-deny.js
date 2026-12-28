import { PendingJoinRequests } from "../../utils/CommandHandler.js";
import { resolveFluxerClient } from "../../utils/FluxerClients.js";
import Config from "../../utils/ConfigHandler.js";

const command = {
  groupNames: ["bridge", "b"],
  name: "join-deny",
  description: "Deny a pending bridge join request",
  requireElevated: true,
  params: "<requestId>",
  slashOptions: [{ name: "request_id", type: "string", required: true }],
  async run(params, message, discordClient) {
    const requestId = params[0]?.trim();
    if (!requestId) {
      await message.reply(`Usage: \`${Config.BotPrefix}bridge join-deny <requestId>\``);
      return;
    }

    const request = PendingJoinRequests.get(requestId);
    if (!request) {
      await message.reply(`Join request \`${requestId}\` was not found or has expired.`);
      return;
    }

    if (message.channelId !== request.ownerChannelId) {
      await message.reply("You can only deny this request from the bridge group's approval channel.");
      return;
    }

    PendingJoinRequests.delete(requestId);

    try {
      const targetClient = request.platform === "fluxer" ? resolveFluxerClient(request.instanceId) : discordClient;
      const targetChannel = await targetClient.channels.fetch(request.channelId);
      await targetChannel.send(`Your join request \`${requestId}\` for bridge group \`${request.joinCode}\` was denied.`);
    } catch {}

    await message.reply(`Denied join request \`${requestId}\` from **${request.guildName}** (#${request.channelName}).`);
  },
};

export default command;
