import { Message as FluxerMessage } from "@fluxerjs/core";
import { BridgeEndpoint, BridgeGroup } from "../../db/index.js";
import RandomString from "../../utils/RandomString.js";
import { instanceIdOfClient } from "../../utils/FluxerClients.js";
import Config from "../../utils/ConfigHandler.js";

const command = {
  groupNames: ["bridge", "b"],
  name: "setjoin",
  description: "Configure an join code for this channel's bridge group",
  requireElevated: true,
  params: "[code|off] [approval|automatic=approval]",
  slashOptions: [
    { name: "code", type: "string" },
    {
      name: "mode",
      type: "string",
      choices: [
        { name: "approval", value: "approval" },
        { name: "automatic", value: "automatic" },
      ],
    },
  ],
  async run(params, message, discordClient, fluxerClient) {
    const isFluxer = message instanceof FluxerMessage;
    const platform = isFluxer ? "fluxer" : "discord";
    const instanceId = isFluxer ? (instanceIdOfClient(fluxerClient) ?? "default") : "default";

    const endpoint = await BridgeEndpoint.findOne({
      where: {
        platform,
        channelId: message.channelId,
        kind: "channel",
      },
    });

    if (!endpoint) {
      await message.reply("This channel is not part of a bridge group yet.");
      return;
    }

    const group = await BridgeGroup.findByPk(endpoint.groupId);
    if (!group) {
      await message.reply("Bridge group not found for this channel.");
      return;
    }

    const firstArg = params[0]?.trim();
    const secondArg = params[1]?.trim()?.toLowerCase();

    if (firstArg?.toLowerCase() === "off" || firstArg?.toLowerCase() === "clear") {
      await group.update({
        joinCode: null,
        joinMode: "approval",
        joinOwnerChannelId: null,
        joinOwnerPlatform: null,
        joinOwnerInstanceId: "default",
      });
      await message.reply("Join by code has been disabled for this bridge group.");
      return;
    }

    let code = firstArg;
    let modeArg = secondArg;

    if (firstArg && (firstArg.toLowerCase() === "approval" || firstArg.toLowerCase() === "automatic")) {
      modeArg = firstArg.toLowerCase();
      code = null;
    }

    if (!code) {
      code = RandomString(6);
    }

    const mode = modeArg === "automatic" ? "automatic" : "approval";

    if (!/^[a-zA-Z0-9_-]{3,32}$/.test(code)) {
      await message.reply("Join code must be 3-32 characters using only letters, numbers, underscores, or hyphens.");
      return;
    }

    const existing = await BridgeGroup.findOne({ where: { joinCode: code } });
    if (existing && existing.id !== group.id) {
      await message.reply(`The join code \`${code}\` is already in use by another bridge group.`);
      return;
    }

    await group.update({
      joinCode: code,
      joinMode: mode,
      joinOwnerChannelId: message.channelId,
      joinOwnerPlatform: platform,
      joinOwnerInstanceId: instanceId,
    });

    await message.reply(
      `Join by code configured for this bridge group. Others can join with \`${Config.BotPrefix}join ${code}\`. ${joinMode === "approval" ? "You need to approve join requests when they try to join." : "Other channels can join automatically without approval."}`
    );
  },
};

export default command;
