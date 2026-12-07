import "reflect-metadata";
import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import {
  AGENT_PROMPT_VERSION,
  createAgentEngine,
  createOpenAIAdapter,
  type AgentEmbedding,
} from "@arch-flow/agent";
import {
  ConversationEntity,
  DocumentChunkEntity,
  KnowledgeFileEntity,
  ProjectEntity,
  RunEntity,
  UserEntity,
  createDataSource,
} from "@arch-flow/db";
import type { AgentKnowledgeQuery, Citation } from "@arch-flow/shared";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadEnv, resetEnvCache } from "../src/config/env.js";
import { createConfiguredEmbedding } from "../src/modules/knowledge/knowledge-embedding.js";
import { AgentRunService } from "../src/modules/run/agent-run.service.js";
import { createKnowledgeSearch } from "../src/modules/run/knowledge-search.js";
import { RunMetadata } from "../src/modules/run/run-store.js";
import {
  RAG_EVALUATION_FIXTURES,
  RAG_NEGATIVE_CASES,
  RAG_NO_EVIDENCE_ANSWER,
  RAG_POSITIVE_CASES,
  createRagAnswerInput,
  parseRagEvaluationDatabaseName,
  validateLocalRagEmbeddingUrl,
} from "./rag-evaluation-fixtures.js";

const ENABLED = process.env.ARCHFLOW_RAG_ANSWER_EVAL === "1";
const DATABASE_URL =
  process.env.ARCHFLOW_RAG_EVAL_DATABASE_URL ??
  "postgres://archflow:archflow@localhost:5432/archflow_rag_eval";
const EMBEDDING_MODEL =
  process.env.ARCHFLOW_RAG_EVAL_MODEL ?? "qwen3-embedding:4b";
const EMBEDDING_BASE_URL =
  process.env.ARCHFLOW_RAG_EVAL_BASE_URL ?? "http://127.0.0.1:11434/v1";
const REPORT_FILE = process.env.ARCHFLOW_RAG_ANSWER_EVAL_REPORT;
const EXPECTED_PROMPT_VERSION = "2026-12-07.3";
const MINIMUM_LIVE_CASE_TIMEOUT_MS = 120_000;
const MINIMUM_LIVE_SUITE_TIMEOUT_MS =
  (RAG_POSITIVE_CASES.length + RAG_NEGATIVE_CASES.length) *
  MINIMUM_LIVE_CASE_TIMEOUT_MS;
const LIVE_SUITE_TIMEOUT_MS = Math.max(
  2_400_000,
  MINIMUM_LIVE_SUITE_TIMEOUT_MS,
);

const reportCitations = (citations: Citation[]) =>
  citations.map(({ fileId, fileName, score }, index) => ({
    rank: index + 1,
    fileId,
    fileName,
    score,
  }));

const reportSearchScope = (input: AgentKnowledgeQuery) => ({
  projectId: input.projectId,
  attachments: input.attachments,
  fileNames: input.fileNames ?? [],
  query: input.query,
});

describe.runIf(ENABLED)("P1-06 grounded answer acceptance", () => {
  let dataSource: ReturnType<typeof createDataSource>;
  let embedding: AgentEmbedding;
  let owner: UserEntity;
  let project: ProjectEntity;
  let service: AgentRunService;
  let rawSearch: ReturnType<typeof createKnowledgeSearch>;
  let modelName: string;
  let projectFiles: KnowledgeFileEntity[];
  let currentSearches: Array<{
    scope: ReturnType<typeof reportSearchScope>;
    citations: ReturnType<typeof reportCitations>;
  }> = [];
  let currentExecutionError: {
    name: string;
    code?: string;
    message: string;
  } | null = null;
  const savedEnvironment: Record<string, string | undefined> = {};

  beforeAll(async () => {
    if (AGENT_PROMPT_VERSION !== EXPECTED_PROMPT_VERSION) {
      throw new Error(
        `P1-06 固定 Prompt 版本应为 ${EXPECTED_PROMPT_VERSION}，实际为 ${AGENT_PROMPT_VERSION}`,
      );
    }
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

    const env = loadEnv();
    modelName = env.OPENAI_MODEL ?? "";
    if (!env.OPENAI_API_KEY || !modelName) {
      throw new Error("真实回答评测需要配置 OPENAI_API_KEY 和 OPENAI_MODEL");
    }
    const configuredEmbedding = createConfiguredEmbedding();
    if (!configuredEmbedding) {
      throw new Error("无法创建本机 Ollama Embedding 适配器");
    }
    embedding = configuredEmbedding;

    const { model } = createOpenAIAdapter({
      chat: {
        apiKey: env.OPENAI_API_KEY,
        model: modelName,
        baseURL: env.OPENAI_BASE_URL,
        includeStreamUsage: env.OPENAI_CHAT_STREAM_USAGE,
      },
    });
    dataSource = await createDataSource(DATABASE_URL).initialize();
    await dataSource.runMigrations();
    owner = await dataSource.getRepository(UserEntity).save({
      username: `rag-${randomUUID().slice(0, 8)}`,
      email: `${randomUUID()}@rag-answer-eval.test`,
      passwordHash: "fixture",
    });
    project = await dataSource.getRepository(ProjectEntity).save({
      userId: owner.id,
      projectName: "RAG 回答评测项目",
    });
    projectFiles = await Promise.all(
      RAG_EVALUATION_FIXTURES.map((fixture) =>
        dataSource.getRepository(KnowledgeFileEntity).save({
          projectId: project.id,
          fileName: fixture.fileName,
          fileType: fixture.fileType ?? "text",
          mimeType:
            fixture.fileType === "image" ? "image/png" : "text/markdown",
          fileSize: Buffer.byteLength(fixture.content),
          fileUrl: `${project.uuid}/${fixture.fileName}`,
          status: "ready",
        }),
      ),
    );
    const vectors = await embedding(
      RAG_EVALUATION_FIXTURES.map(({ content }) => content),
    );
    await dataSource.getRepository(DocumentChunkEntity).save(
      RAG_EVALUATION_FIXTURES.map((fixture, index) => ({
        projectId: project.id,
        knowledgeId: projectFiles[index]!.id,
        content: fixture.content,
        embedding: JSON.stringify(vectors[index]!),
      })),
    );

    rawSearch = createKnowledgeSearch(dataSource, embedding);
    const searchKnowledge: typeof rawSearch = async (input, signal) => {
      const citations = await rawSearch(input, signal);
      currentSearches.push({
        scope: reportSearchScope(input),
        citations: reportCitations(citations),
      });
      return citations;
    };
    const engine = createAgentEngine({
      model,
      embed: embedding,
      searchKnowledge,
    });
    service = new AgentRunService(
      { dataSource },
      {
        execute: async (...args) => {
          try {
            return await engine.execute(...args);
          } catch (error) {
            const code =
              typeof error === "object" &&
              error !== null &&
              "code" in error &&
              typeof error.code === "string"
                ? error.code
                : undefined;
            currentExecutionError = {
              name: error instanceof Error ? error.name : "UnknownError",
              ...(code ? { code } : {}),
              message:
                error instanceof Error ? error.message : "未知执行错误",
            };
            throw error;
          }
        },
        generateExtras: async () => ({
          title: null,
          suggestedQuestions: [],
        }),
      },
    );
  }, 180_000);

  afterAll(async () => {
    if (dataSource?.isInitialized) {
      try {
        if (owner) {
          await dataSource.getRepository(UserEntity).delete(owner.id);
        }
      } finally {
        await dataSource.destroy();
      }
    }
    for (const [key, value] of Object.entries(savedEnvironment)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    resetEnvCache();
  });

  it("accepts grounded positives and rejects unsupported negative answers", async () => {
    const projectFilesByFixtureId = new Map(
      RAG_EVALUATION_FIXTURES.map((fixture, index) => [
        fixture.id,
        projectFiles[index]!,
      ]),
    );
    const cases = [
      ...RAG_POSITIVE_CASES.map((sample) => ({
        ...sample,
        expected: "grounded" as const,
      })),
      ...RAG_NEGATIVE_CASES.map((sample) => ({
        ...sample,
        expected: "no_source" as const,
      })),
    ];
    const results = [];

    for (const sample of cases) {
      const rawSearchScope: AgentKnowledgeQuery = {
        projectId: project.uuid,
        attachments: [],
        query: sample.query,
      };
      const rawCitations = await rawSearch(rawSearchScope);
      const conversation = await dataSource
        .getRepository(ConversationEntity)
        .save({
          projectId: project.id,
          title: sample.id,
        });
      currentSearches = [];
      currentExecutionError = null;
      const startedAt = performance.now();
      const requestedInput = {
        content: createRagAnswerInput(sample.query),
      };
      const accepted = await service.accept(
        owner.uuid,
        conversation.uuid,
        requestedInput,
        randomUUID(),
      );
      await service.execute(owner.uuid, accepted.id);
      const elapsedMs = Math.round(performance.now() - startedAt);
      const snapshot = await service.snapshot(owner.uuid, accepted.id);
      const finalCitations = snapshot.message.metadata?.citations ?? [];
      const evaluatedRun = await dataSource
        .getRepository(RunEntity)
        .findOneByOrFail({ uuid: accepted.id });
      const runMetadata = RunMetadata.parse(evaluatedRun.metadata);
      const problems: string[] = [];

      if (snapshot.run.status !== "succeeded") {
        problems.push(
          `运行状态为 ${snapshot.run.status}，错误码 ${snapshot.run.error?.code ?? "空"}`,
        );
      }
      if (runMetadata.promptVersion !== EXPECTED_PROMPT_VERSION) {
        problems.push(
          `初始 Prompt 版本应为 ${EXPECTED_PROMPT_VERSION}，实际为 ${runMetadata.promptVersion ?? "空"}`,
        );
      }
      if (
        runMetadata.promptVersions?.length !== 1 ||
        runMetadata.promptVersions[0] !== EXPECTED_PROMPT_VERSION
      ) {
        problems.push(
          `执行 Prompt 版本应仅为 ${EXPECTED_PROMPT_VERSION}，实际为 ${(runMetadata.promptVersions ?? []).join(", ") || "空"}`,
        );
      }
      if (sample.expected === "grounded") {
        const expectedFile = projectFilesByFixtureId.get(sample.fixtureId)!;
        const finalFileIds = finalCitations.map(({ fileId }) => fileId);
        if (
          finalFileIds.length !== 1 ||
          finalFileIds[0] !== expectedFile.uuid
        ) {
          problems.push(`最终引用应仅包含 ${expectedFile.uuid}`);
        }
        for (const alternatives of sample.factGroups) {
          if (
            !alternatives.some((fact) =>
              snapshot.message.content.includes(fact),
            )
          ) {
            problems.push(`回答缺少事实 ${alternatives.join(" / ")}`);
          }
        }
      } else {
        if (finalCitations.length !== 0) {
          problems.push("无资料负例返回了引用");
        }
        if (snapshot.message.content !== RAG_NO_EVIDENCE_ANSWER) {
          problems.push("无资料负例生成了资料外回答");
        }
      }

      results.push({
        id: sample.id,
        expected: sample.expected,
        ...(sample.expected === "no_source"
          ? { domain: sample.domain }
          : {
              expectedFileId: projectFilesByFixtureId.get(sample.fixtureId)!.uuid,
              expectedFileName:
                projectFilesByFixtureId.get(sample.fixtureId)!.fileName,
            }),
        input: requestedInput,
        requestedScope: reportSearchScope(rawSearchScope),
        model: modelName,
        runId: accepted.id,
        executionError: currentExecutionError,
        elapsedMs,
        rawVectorRetrieval: reportCitations(rawCitations),
        agentKnowledgeQueries: currentSearches,
        persisted: {
          run: {
            status: snapshot.run.status,
            error: snapshot.run.error,
            promptVersion: runMetadata.promptVersion ?? null,
            promptVersions: runMetadata.promptVersions ?? [],
          },
          answer: snapshot.message.content,
          citations: reportCitations(finalCitations),
        },
        problems,
      });
    }

    const report = {
      model: modelName,
      promptVersion: EXPECTED_PROMPT_VERSION,
      embeddingModel: EMBEDDING_MODEL,
      isolationDatabase: parseRagEvaluationDatabaseName(DATABASE_URL),
      scope: {
        projectId: project.uuid,
        files: projectFiles.map(({ uuid, fileName }) => ({
          fileId: uuid,
          fileName,
        })),
      },
      positive: {
        passed: results.filter(
          ({ expected, problems }) =>
            expected === "grounded" && problems.length === 0,
        ).length,
        total: RAG_POSITIVE_CASES.length,
      },
      negative: {
        passed: results.filter(
          ({ expected, problems }) =>
            expected === "no_source" && problems.length === 0,
        ).length,
        total: RAG_NEGATIVE_CASES.length,
      },
      cases: results,
    };
    if (REPORT_FILE) {
      await writeFile(REPORT_FILE, `${JSON.stringify(report, null, 2)}\n`, "utf8");
    } else {
      console.info("[rag-answer-eval]", JSON.stringify(report));
    }

    expect(
      results.flatMap(({ id, runId, problems }) =>
        problems.map((problem) => `${id} (${runId}): ${problem}`),
      ),
    ).toEqual([]);
  }, LIVE_SUITE_TIMEOUT_MS);
});
