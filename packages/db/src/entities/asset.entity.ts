import { Column, DeleteDateColumn, Entity } from "typeorm";
import { UuidEntity } from "./base.entity.js";

/** 架构资产：保存固化的画布。 */
@Entity({ name: "assets" })
export class AssetEntity extends UuidEntity {
  @DeleteDateColumn({ name: "deleted_at", type: "timestamptz", nullable: true })
  deletedAt!: Date | null;
  @Column({ name: "project_id", type: "bigint" })
  projectId!: string;

  @Column({ type: "varchar", length: 50 })
  name!: string;

  @Column({ name: "graph_data", type: "jsonb" })
  graphData!: Record<string, unknown>;

  @Column({ name: "graph_layout", type: "jsonb", nullable: true })
  graphLayout!: unknown[] | null;

  @Column({ name: "design_note", type: "jsonb", nullable: true })
  designNote!: Record<string, unknown> | null;
}
