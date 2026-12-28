import { DataTypes, QueryInterface } from "sequelize";

export async function up({ context: queryInterface }: { context: QueryInterface }) {
  const table = await queryInterface.describeTable("BridgeGroups");

  if (!table.joinCode) {
    await queryInterface.addColumn("BridgeGroups", "joinCode", {
      type: DataTypes.STRING,
      allowNull: true,
    });
    await queryInterface.addIndex("BridgeGroups", ["joinCode"], {
      unique: true,
      name: "BridgeGroups_joinCode_unique",
    });
  }
  if (!table.joinMode) {
    await queryInterface.addColumn("BridgeGroups", "joinMode", {
      type: DataTypes.ENUM("approval", "automatic"),
      allowNull: false,
      defaultValue: "approval",
    });
  }
  if (!table.joinOwnerChannelId) {
    await queryInterface.addColumn("BridgeGroups", "joinOwnerChannelId", {
      type: DataTypes.STRING,
      allowNull: true,
    });
  }
  if (!table.joinOwnerPlatform) {
    await queryInterface.addColumn("BridgeGroups", "joinOwnerPlatform", {
      type: DataTypes.ENUM("discord", "fluxer"),
      allowNull: true,
    });
  }
  if (!table.joinOwnerInstanceId) {
    await queryInterface.addColumn("BridgeGroups", "joinOwnerInstanceId", {
      type: DataTypes.STRING,
      allowNull: false,
      defaultValue: "default",
    });
  }
}

export async function down({ context: queryInterface }: { context: QueryInterface }) {
  await queryInterface.removeColumn("BridgeGroups", "joinOwnerInstanceId");
  await queryInterface.removeColumn("BridgeGroups", "joinOwnerPlatform");
  await queryInterface.removeColumn("BridgeGroups", "joinOwnerChannelId");
  await queryInterface.removeColumn("BridgeGroups", "joinMode");
  await queryInterface.removeIndex("BridgeGroups", "BridgeGroups_joinCode_unique");
  await queryInterface.removeColumn("BridgeGroups", "joinCode");
}
