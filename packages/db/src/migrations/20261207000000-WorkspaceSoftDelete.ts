import type { MigrationInterface, QueryRunner } from "typeorm";

export class WorkspaceSoftDelete20261207000000 implements MigrationInterface {
  name = "WorkspaceSoftDelete20261207000000";

  up = async (queryRunner: QueryRunner): Promise<void> => {
    await queryRunner.query('ALTER TABLE "projects" ADD COLUMN "deleted_at" timestamptz');
    await queryRunner.query('ALTER TABLE "conversations" ADD COLUMN "deleted_at" timestamptz');
    await queryRunner.query('ALTER TABLE "assets" ADD COLUMN "deleted_at" timestamptz');
    await queryRunner.query('ALTER TABLE "knowledge_base" ADD COLUMN "deleted_at" timestamptz');
    await queryRunner.query('CREATE INDEX "IDX_projects_user_active" ON "projects" ("user_id", "updated_at") WHERE "deleted_at" IS NULL');
    await queryRunner.query('CREATE INDEX "IDX_conversations_project_active" ON "conversations" ("project_id", "updated_at") WHERE "deleted_at" IS NULL');
    await queryRunner.query('CREATE INDEX "IDX_assets_project_active" ON "assets" ("project_id", "updated_at") WHERE "deleted_at" IS NULL');
    await queryRunner.query('CREATE INDEX "IDX_knowledge_project_active" ON "knowledge_base" ("project_id", "created_at") WHERE "deleted_at" IS NULL');
  };

  down = async (queryRunner: QueryRunner): Promise<void> => {
    await queryRunner.query('DROP INDEX "IDX_knowledge_project_active"');
    await queryRunner.query('DROP INDEX "IDX_assets_project_active"');
    await queryRunner.query('DROP INDEX "IDX_conversations_project_active"');
    await queryRunner.query('DROP INDEX "IDX_projects_user_active"');
    await queryRunner.query('ALTER TABLE "knowledge_base" DROP COLUMN "deleted_at"');
    await queryRunner.query('ALTER TABLE "assets" DROP COLUMN "deleted_at"');
    await queryRunner.query('ALTER TABLE "conversations" DROP COLUMN "deleted_at"');
    await queryRunner.query('ALTER TABLE "projects" DROP COLUMN "deleted_at"');
  };
}
