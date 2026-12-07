import { DataSource } from "typeorm";
import { entities } from "./entities/index.js";
import { InitialSchema20261111000000 } from "./migrations/20261111000000-InitialSchema.js";
import { RunMetadataAndAgentStateVersion20261112000000 } from "./migrations/20261112000000-RunMetadataAndAgentStateVersion.js";
import { SingleActiveRun20261122000000 } from "./migrations/20261122000000-SingleActiveRun.js";
import { OfficialWorkspace20261125000000 } from "./migrations/20261125000000-OfficialWorkspace.js";
import { MessageDraftContext20261125000001 } from "./migrations/20261125000001-MessageDraftContext.js";
import { AssetDesignNote20261130000000 } from "./migrations/20261130000000-AssetDesignNote.js";
import { WorkspaceSoftDelete20261207000000 } from "./migrations/20261207000000-WorkspaceSoftDelete.js";

/**
 * 唯一的 DataSource 构造入口：API 与迁移脚本共用，避免两处配置漂移。
 * `synchronize` 永远为 false，schema 变更只能走迁移。
 */
export const createDataSource = (url: string): DataSource =>
  new DataSource({
    type: "postgres",
    url,
    entities,
    migrations: [
      InitialSchema20261111000000,
      RunMetadataAndAgentStateVersion20261112000000,
      SingleActiveRun20261122000000,
      OfficialWorkspace20261125000000,
      MessageDraftContext20261125000001,
      AssetDesignNote20261130000000,
      WorkspaceSoftDelete20261207000000,
    ],
    migrationsTableName: "migrations",
    synchronize: false,
    migrationsRun: false,
    logging: false,
  });
