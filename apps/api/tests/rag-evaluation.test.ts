import "reflect-metadata";
import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import {
  DocumentChunkEntity,
  KnowledgeFileEntity,
  ProjectEntity,
  UserEntity,
  createDataSource,
} from "@arch-flow/db";
import type { AgentEmbedding } from "@arch-flow/agent";
import { KNOWLEDGE_EMBEDDING_DIMENSIONS } from "@arch-flow/shared";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { resetEnvCache } from "../src/config/env.js";
import { createConfiguredEmbedding } from "../src/modules/knowledge/knowledge-embedding.js";
import { createKnowledgeSearch } from "../src/modules/run/knowledge-search.js";
import {
  RAG_EVALUATION_FIXTURES,
  RAG_NEGATIVE_CASES,
  RAG_POSITIVE_CASES,
  parseRagEvaluationDatabaseName,
  validateLocalRagEmbeddingUrl,
} from "./rag-evaluation-fixtures.js";

const ENABLED = process.env.ARCHFLOW_RAG_EVAL === "1";
const DATABASE_URL =
  process.env.ARCHFLOW_RAG_EVAL_DATABASE_URL ??
  "postgres://archflow:archflow@localhost:5432/archflow_rag_eval";
const EMBEDDING_MODEL =
  process.env.ARCHFLOW_RAG_EVAL_MODEL ?? "qwen3-embedding:4b";
const EMBEDDING_BASE_URL =
  process.env.ARCHFLOW_RAG_EVAL_BASE_URL ?? "http://127.0.0.1:11434/v1";
const REPORT_FILE = process.env.ARCHFLOW_RAG_EVAL_REPORT;
const TOP_K = 5;
const MIN_SIMILARITY = 0.25;
const RECALL_AT_1_THRESHOLD = 0.75;
const RECALL_AT_5_THRESHOLD = 1;
const MRR_THRESHOLD = 0.875;
const CANDIDATE_MODEL_THRESHOLDS = [0.52, 0.53, 0.54, 0.55] as const;

type MetricResult = {
  id: string;
  query: string;
  expectedFileId: string;
  retrievedFileIds: string[];
  firstRelevantRank: number | null;
  expectedTopScore: number;
  recallAt1: number;
  recallAt5: number;
  reciprocalRank: number;
};

const searchInput = (projectId: string, query: string) => ({
  projectId,
  attachments: [],
  query,
});

describe.runIf(ENABLED)("P1-06 isolated vector RAG evaluation", () => {
  let dataSource: ReturnType<typeof createDataSource>;
  let embedding: AgentEmbedding;
  let owner: UserEntity;
  let project: ProjectEntity;
  let otherProject: ProjectEntity;
  let search: ReturnType<typeof createKnowledgeSearch>;
  const savedEnvironment: Record<string, string | undefined> = {};

  beforeAll(async () => {
    if (parseRagEvaluationDatabaseName(DATABASE_URL) !== "archflow_rag_eval") {
      throw new Error(
        "ARCHFLOW_RAG_EVAL_DATABASE_URL 必须指向独立数据库 archflow_rag_eval",
      );
    }
    validateLocalRagEmbeddingUrl(EMBEDDING_BASE_URL);

    for (const key of [
      "OPENAI_EMBEDDING_API_KEY",
      "OPENAI_EMBEDDING_BASE_URL",
      "OPENAI_EMBEDDING_MODEL",
      "OPENAI_EMBEDDING_REQUEST_DIMENSIONS",
      "OPENAI_EMBEDDING_TIMEOUT_MS",
    ]) {
      savedEnvironment[key] = process.env[key];
    }
    process.env.OPENAI_EMBEDDING_API_KEY = "ollama";
    process.env.OPENAI_EMBEDDING_BASE_URL = EMBEDDING_BASE_URL;
    process.env.OPENAI_EMBEDDING_MODEL = EMBEDDING_MODEL;
    process.env.OPENAI_EMBEDDING_REQUEST_DIMENSIONS = "true";
    process.env.OPENAI_EMBEDDING_TIMEOUT_MS = "120000";
    resetEnvCache();

    const configuredEmbedding = createConfiguredEmbedding();
    if (!configuredEmbedding) {
      throw new Error("无法创建本机 Ollama Embedding 适配器");
    }
    embedding = configuredEmbedding;

    dataSource = await createDataSource(DATABASE_URL).initialize();
    await dataSource.runMigrations();
    owner = await dataSource.getRepository(UserEntity).save({
      username: `rag-${randomUUID().slice(0, 8)}`,
      email: `${randomUUID()}@rag-eval.test`,
      passwordHash: "fixture",
    });
    project = await dataSource.getRepository(ProjectEntity).save({
      userId: owner.id,
      projectName: "RAG 评测项目",
    });
    otherProject = await dataSource.getRepository(ProjectEntity).save({
      userId: owner.id,
      projectName: "RAG 边界项目",
    });
    search = createKnowledgeSearch(dataSource, embedding);
  }, 120_000);

  afterAll(async () => {
    if (dataSource?.isInitialized) {
      if (owner) {
        await dataSource.getRepository(UserEntity).delete(owner.id);
      }
      await dataSource.destroy();
    }
    for (const [key, value] of Object.entries(savedEnvironment)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    resetEnvCache();
  });

  it("meets explicit Recall@k and MRR thresholds on Chinese synthetic fixtures", async () => {
    const otherFixture = {
      id: "other-project-order-flow",
      fileName: "其他项目订单流程.md",
      content:
        "订单服务接收客户端请求，查询库存服务确认库存，再写入订单数据库并返回订单号。",
      fileType: "text" as const,
    };
    const allFixtures = [
      ...RAG_EVALUATION_FIXTURES.map((fixture) => ({
        fixture,
        targetProject: project,
      })),
      { fixture: otherFixture, targetProject: otherProject },
    ];
    const fileRows = await Promise.all(
      allFixtures.map(({ fixture, targetProject }) =>
        dataSource.getRepository(KnowledgeFileEntity).save({
          projectId: targetProject.id,
          fileName: fixture.fileName,
          fileType: fixture.fileType ?? "text",
          mimeType:
            fixture.fileType === "image" ? "image/png" : "text/markdown",
          fileSize: Buffer.byteLength(fixture.content),
          fileUrl: `${targetProject.uuid}/${fixture.fileName}`,
          status: "ready",
        }),
      ),
    );
    const vectors = await embedding(
      allFixtures.map(({ fixture }) => fixture.content),
    );
    await dataSource.getRepository(DocumentChunkEntity).save(
      allFixtures.map(({ targetProject }, index) => ({
        projectId: targetProject.id,
        knowledgeId: fileRows[index]!.id,
        content: allFixtures[index]!.fixture.content,
        embedding: JSON.stringify(vectors[index]!),
      })),
    );

    const projectFiles = fileRows.slice(0, RAG_EVALUATION_FIXTURES.length);
    const projectFilesByFixtureId = new Map(
      RAG_EVALUATION_FIXTURES.map((fixture, index) => [
        fixture.id,
        projectFiles[index]!,
      ]),
    );
    const metrics: MetricResult[] = [];
    for (const sample of RAG_POSITIVE_CASES) {
      const expectedFileId = projectFilesByFixtureId.get(sample.fixtureId)!.uuid;
      const citations = await search(searchInput(project.uuid, sample.query));
      const retrievedFileIds = citations.map(({ fileId }) => fileId);
      const firstRelevantIndex = retrievedFileIds.indexOf(expectedFileId);
      const firstRelevantRank =
        firstRelevantIndex === -1 ? null : firstRelevantIndex + 1;
      metrics.push({
        id: sample.id,
        query: sample.query,
        expectedFileId,
        retrievedFileIds,
        firstRelevantRank,
        expectedTopScore:
          citations.find(({ fileId }) => fileId === expectedFileId)?.score ?? 0,
        recallAt1: retrievedFileIds[0] === expectedFileId ? 1 : 0,
        recallAt5: retrievedFileIds
          .slice(0, TOP_K)
          .includes(expectedFileId)
          ? 1
          : 0,
        reciprocalRank: firstRelevantRank ? 1 / firstRelevantRank : 0,
      });
    }

    const negativeResults = [];
    for (const sample of RAG_NEGATIVE_CASES) {
      const citations = await search(searchInput(project.uuid, sample.query));
      negativeResults.push({
        ...sample,
        returned: citations.map(({ fileName, score }) => ({ fileName, score })),
        topScore: citations[0]?.score ?? 0,
        passed: citations.length === 0,
      });
    }
    const boundary = await search(
      searchInput(project.uuid, "订单服务如何查询库存并写入数据库"),
    );
    const recallAt1 =
      metrics.reduce((total, result) => total + result.recallAt1, 0) /
      metrics.length;
    const recallAt5 =
      metrics.reduce((total, result) => total + result.recallAt5, 0) /
      metrics.length;
    const mrr =
      metrics.reduce((total, result) => total + result.reciprocalRank, 0) /
      metrics.length;
    const minimumRelevantTopScore = Math.min(
      ...metrics.map(({ expectedTopScore }) => expectedTopScore),
    );
    const maximumNegativeTopScore = Math.max(
      ...negativeResults.map(({ topScore }) => topScore),
    );
    const scoreMargin = minimumRelevantTopScore - maximumNegativeTopScore;
    const thresholdCandidates = CANDIDATE_MODEL_THRESHOLDS.map((candidate) => ({
      candidate,
      positiveCasesRetained: metrics.filter(
        ({ expectedTopScore }) => expectedTopScore >= candidate,
      ).length,
      positiveCaseCount: metrics.length,
      negativeCasesRejected: negativeResults.filter(
        ({ topScore }) => topScore < candidate,
      ).length,
      negativeCaseCount: negativeResults.length,
    }));
    const report = {
      model: EMBEDDING_MODEL,
      baseUrl: EMBEDDING_BASE_URL,
      dimensions: KNOWLEDGE_EMBEDDING_DIMENSIONS,
      ranking: "vector cosine distance only",
      threshold: MIN_SIMILARITY,
      topK: TOP_K,
      isolationDatabase: parseRagEvaluationDatabaseName(DATABASE_URL),
      projectBoundary: {
        returnedFileCount: boundary.length,
        returnedOnlyProjectFiles: boundary.every(({ fileId }) =>
          projectFiles.some(({ uuid }) => uuid === fileId),
        ),
        returnedOtherProjectFile: boundary.some(
          ({ fileId }) => fileId === fileRows.at(-1)?.uuid,
        ),
      },
      noSource: {
        expected: "zero citations",
        cases: negativeResults,
        passed: negativeResults.every(({ passed }) => passed),
      },
      scoreSeparation: {
        minimumRelevantTopScore,
        maximumNegativeTopScore,
        margin: scoreMargin,
      },
      thresholdCalibration: {
        model: EMBEDDING_MODEL,
        candidates: thresholdCandidates,
        selected: null,
        singleThresholdSafe: thresholdCandidates.some(
          ({
            positiveCasesRetained,
            positiveCaseCount,
            negativeCasesRejected,
            negativeCaseCount,
          }) =>
            positiveCasesRetained === positiveCaseCount &&
            negativeCasesRejected === negativeCaseCount,
        ),
        requiresNonThresholdStrategy: true,
      },
      metrics: { recallAt1, recallAt5, mrr },
      cases: metrics,
      thresholds: {
        recallAt1: RECALL_AT_1_THRESHOLD,
        recallAt5: RECALL_AT_5_THRESHOLD,
        mrr: MRR_THRESHOLD,
      },
      acceptance: {
        positiveRetrieval:
          recallAt1 >= RECALL_AT_1_THRESHOLD &&
          recallAt5 >= RECALL_AT_5_THRESHOLD &&
          mrr >= MRR_THRESHOLD,
        noSourceRejected: negativeResults.every(({ passed }) => passed),
        projectIsolation:
          boundary.length > 0 &&
          boundary.every(({ fileId }) =>
            projectFiles.some(({ uuid }) => uuid === fileId),
          ),
      },
    };
    if (REPORT_FILE) {
      await writeFile(REPORT_FILE, `${JSON.stringify(report)}\n`, "utf8");
    }
    console.info("[rag-eval]", JSON.stringify(report));

    expect(recallAt1).toBeGreaterThanOrEqual(RECALL_AT_1_THRESHOLD);
    expect(recallAt5).toBeGreaterThanOrEqual(RECALL_AT_5_THRESHOLD);
    expect(mrr).toBeGreaterThanOrEqual(MRR_THRESHOLD);
    expect(report.projectBoundary.returnedFileCount).toBeGreaterThan(0);
    expect(report.projectBoundary.returnedOnlyProjectFiles).toBe(true);
    expect(report.projectBoundary.returnedOtherProjectFile).toBe(false);
  }, 300_000);
});
