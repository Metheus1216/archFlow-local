import type { MigrationInterface, QueryRunner } from "typeorm";

export class AssetDesignNote20261130000000 implements MigrationInterface {
  name = "AssetDesignNote20261130000000";

  up = async (queryRunner: QueryRunner): Promise<void> => {
    await queryRunner.query("ALTER TABLE assets ADD COLUMN design_note jsonb");
  };

  down = async (queryRunner: QueryRunner): Promise<void> => {
    await queryRunner.query("ALTER TABLE assets DROP COLUMN design_note");
  };
}
