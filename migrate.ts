//@ts-check
import { Umzug, SequelizeStorage } from "umzug";
import { sequelize } from "./db/index.js";

const umzug = new Umzug({
  migrations: { glob: "migrations/*.ts" },
  context: sequelize.getQueryInterface(),
  storage: new SequelizeStorage({ sequelize }),
  logger: console,
});

try {
  await umzug.up();
} finally {
  await sequelize.close();
}
