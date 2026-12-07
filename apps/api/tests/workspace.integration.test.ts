import "reflect-metadata";
import { randomUUID } from "node:crypto";
import {
  AssetEntity,
  ConversationEntity,
  KnowledgeFileEntity,
  MessageEntity,
  ProjectEntity,
  RunEntity,
  UserEntity,
  createDataSource,
} from "@arch-flow/db";
import { ConstraintCard, Interrupt, SSE_DONE, type Graph } from "@arch-flow/shared";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { RESULT_FRAME_LIMIT, RunEvents } from "../src/modules/run/run-events.js";
import { snapshotRun } from "../src/modules/run/run-store.js";
import { WorkspaceCanvasService } from "../src/modules/workspace/workspace-canvas.service.js";
import { WorkspaceService } from "../src/modules/workspace/workspace.service.js";

const testUrl = process.env.ARCHFLOW_TEST_DATABASE_URL;
const dataSource = createDataSource(testUrl ?? "postgres://localhost/archflow_unused");
const events = new RunEvents();
const workspace = new WorkspaceService({ dataSource }, events);
const canvas = new WorkspaceCanvasService({ dataSource });

it("treats an opaque project ID that is not stored as a UUID as missing", async () => {
  await expect(workspace.getProject("1", "prj_missing")).rejects.toMatchObject({
    status: 404,
    response: { code: "PROJECT_NOT_FOUND" },
  });
});

describe.runIf(Boolean(testUrl))("Workspace with PostgreSQL", () => {
  beforeAll(async () => {
    await dataSource.initialize();
    await dataSource.runMigrations();
  }, 20_000);

  afterAll(async () => {
    if (dataSource.isInitialized) await dataSource.destroy();
  });

  const createOwner = () =>
    dataSource.getRepository(UserEntity).save({
      username: "workspace-user",
      email: `${randomUUID()}@archflow.test`,
      passwordHash: "fixture",
    });

  const createOptions = () => ({ key: randomUUID(), traceId: randomUUID() });

  it("replays a committed project response and scopes creation keys by operation", async () => {
    const owner = await createOwner();
    const options = createOptions();
    const project = await workspace.createProject(owner.id, { name: "订单" }, options);
    await workspace.updateProject(owner.id, project.data.id, { name: "订单新版" });
    await expect(
      workspace.createProject(owner.id, { name: "订单" }, { ...options, traceId: randomUUID() }),
    ).resolves.toEqual(project);
    await expect(
      workspace.createProject(owner.id, { name: "不同订单" }, options),
    ).rejects.toMatchObject({ response: { code: "IDEMPOTENCY_KEY_REUSED" }, status: 422 });

    const conversation = await workspace.createConversation(owner.id, project.data.id, {}, options);
    await expect(
      workspace.createConversation(owner.id, project.data.id, {}, { ...options, traceId: randomUUID() }),
    ).resolves.toEqual(conversation);

    const tree = await workspace.listProjects(owner.id, { limit: 20 });
    expect(tree.items).toEqual([
      expect.objectContaining({
        id: project.data.id,
        name: "订单新版",
        lastActiveConversationId: conversation.data.id,
        conversations: [expect.objectContaining({ id: conversation.data.id })],
      }),
    ]);
  });

  it("hides another account's project, conversations and messages", async () => {
    const owner = await createOwner();
    const visitor = await createOwner();
    const { data: project } = await workspace.createProject(owner.id, { name: "私有项目" }, createOptions());
    const { data: conversation } = await workspace.createConversation(owner.id, project.id, {}, createOptions());

    await expect(workspace.listProjects(visitor.id, { limit: 20 })).resolves.toMatchObject({ items: [] });
    await expect(workspace.getProject(visitor.id, project.id)).rejects.toMatchObject({ status: 404 });
    await expect(workspace.listConversations(visitor.id, project.id, { limit: 20 })).rejects.toMatchObject({ status: 404 });
    await expect(workspace.listMessages(visitor.id, conversation.id, { limit: 20, direction: "backward" })).rejects.toMatchObject({ status: 404 });
  });

  it("soft-deletes workspace resources, hides descendants, and permits deleted file names to be reused", async () => {
    const owner = await createOwner();
    const { data: project } = await workspace.createProject(owner.id, { name: "待删除项目" }, createOptions());
    const projectRow = await dataSource.getRepository(ProjectEntity).findOneByOrFail({ uuid: project.id });
    const { data: conversation } = await workspace.createConversation(owner.id, project.id, {}, createOptions());
    const conversationRow = await dataSource.getRepository(ConversationEntity).findOneByOrFail({ uuid: conversation.id });
    const asset = await dataSource.getRepository(AssetEntity).save({
      projectId: projectRow.id,
      name: "待删除资产",
      graphData: { nodes: [], edges: [] },
    });
    const file = await dataSource.getRepository(KnowledgeFileEntity).save({
      projectId: projectRow.id,
      fileName: "需求.txt",
      fileType: "text",
      mimeType: "text/plain",
      fileSize: 1,
      fileUrl: `${project.id}/fixture`,
      status: "stored",
    });

    await workspace.deleteConversation(owner.id, conversation.id);
    await expect(workspace.getConversation(owner.id, conversation.id)).rejects.toMatchObject({ status: 404 });
    expect((await dataSource.getRepository(ConversationEntity).findOne({
      where: { id: conversationRow.id }, withDeleted: true,
    }))?.deletedAt).toBeInstanceOf(Date);

    await canvas.deleteAsset(owner.id, project.id, asset.uuid);
    await expect(canvas.getAsset(owner.id, project.id, asset.uuid, true)).rejects.toMatchObject({ status: 404 });
    expect((await dataSource.getRepository(AssetEntity).findOne({ where: { id: asset.id }, withDeleted: true }))?.deletedAt)
      .toBeInstanceOf(Date);

    await workspace.deleteFile(owner.id, project.id, file.uuid);
    expect((await dataSource.getRepository(KnowledgeFileEntity).findOne({ where: { id: file.id }, withDeleted: true }))?.deletedAt)
      .toBeInstanceOf(Date);
    await expect(workspace.deleteFile(owner.id, project.id, file.uuid)).resolves.toBeUndefined();

    const replacement = await dataSource.getRepository(KnowledgeFileEntity).save({
      projectId: projectRow.id,
      fileName: file.fileName,
      fileType: "text",
      mimeType: "text/plain",
      fileSize: 1,
      fileUrl: `${project.id}/replacement`,
      status: "stored",
    });
    expect(replacement.id).not.toBe(file.id);

    const { data: liveConversation } = await workspace.createConversation(owner.id, project.id, {}, createOptions());
    const liveConversationRow = await dataSource.getRepository(ConversationEntity)
      .findOneByOrFail({ uuid: liveConversation.id });
    const liveAsset = await dataSource.getRepository(AssetEntity).save({
      projectId: projectRow.id,
      name: "随项目隐藏的资产",
      graphData: { nodes: [], edges: [] },
    });

    await workspace.deleteProject(owner.id, project.id);
    await expect(workspace.getProject(owner.id, project.id)).rejects.toMatchObject({ status: 404 });
    await expect(workspace.getConversation(owner.id, liveConversation.id)).rejects.toMatchObject({ status: 404 });
    await expect(canvas.getAsset(owner.id, project.id, liveAsset.uuid, true)).rejects.toMatchObject({ status: 404 });
    await expect(workspace.deleteFile(owner.id, project.id, replacement.uuid)).rejects.toMatchObject({ status: 404 });
    await expect(workspace.listProjects(owner.id, { limit: 20 })).resolves.toMatchObject({ items: [] });
    expect((await dataSource.getRepository(ProjectEntity).findOne({ where: { id: projectRow.id }, withDeleted: true }))?.deletedAt)
      .toBeInstanceOf(Date);
    expect((await dataSource.getRepository(ConversationEntity).findOne({
      where: { id: liveConversationRow.id }, withDeleted: true,
    }))?.deletedAt).toBeNull();
    expect((await dataSource.getRepository(AssetEntity).findOne({
      where: { id: liveAsset.id }, withDeleted: true,
    }))?.deletedAt).toBeNull();
    expect((await dataSource.getRepository(KnowledgeFileEntity).findOne({
      where: { id: replacement.id }, withDeleted: true,
    }))?.deletedAt).toBeNull();
  });

  it("rejects project and conversation deletion while an owned run is active", async () => {
    const owner = await createOwner();
    const { data: project } = await workspace.createProject(owner.id, { name: "运行中项目" }, createOptions());
    const { data: conversation } = await workspace.createConversation(owner.id, project.id, {}, createOptions());
    const conversationRow = await dataSource.getRepository(ConversationEntity).findOneByOrFail({ uuid: conversation.id });
    const messages = await dataSource.getRepository(MessageEntity).save([
      { conversationId: conversationRow.id, role: "user", content: "执行" },
      { conversationId: conversationRow.id, role: "assistant", content: "" },
    ]);
    await dataSource.getRepository(RunEntity).save({
      conversationId: conversationRow.id,
      userMessageId: messages[0]!.id,
      assistantMessageId: messages[1]!.id,
      status: "running",
      metadata: { lease: { token: randomUUID(), expiresAt: new Date(Date.now() + 60_000).toISOString() } },
    });

    await expect(workspace.deleteConversation(owner.id, conversation.id)).rejects.toMatchObject({
      status: 409,
      response: { code: "CONVERSATION_BUSY" },
    });
    await expect(workspace.deleteProject(owner.id, project.id)).rejects.toMatchObject({
      status: 409,
      response: { code: "CONVERSATION_BUSY" },
    });
  });

  it.each([
    { target: "project", withJournal: true },
    { target: "conversation", withJournal: false },
  ])("expires a waiting run in the $target deletion transaction", async ({ target, withJournal }) => {
    const owner = await createOwner();
    const { data: project } = await workspace.createProject(owner.id, { name: "待澄清项目" }, createOptions());
    const { data: conversation } = await workspace.createConversation(owner.id, project.id, {}, createOptions());
    const conversationRow = await dataSource.getRepository(ConversationEntity).findOneByOrFail({ uuid: conversation.id });
    const messages = dataSource.getRepository(MessageEntity);
    const user = await messages.save({ conversationId: conversationRow.id, role: "user", content: "设计系统" });
    const assistantUuid = randomUUID();
    const interrupt = Interrupt.parse({
      interruptId: randomUUID(),
      kind: "clarification",
      node: "resolve_intent",
      payload: { question: "需要解决什么问题？" },
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    });
    const card = ConstraintCard.parse({
      id: interrupt.interruptId,
      messageId: assistantUuid,
      kind: "text",
      title: interrupt.payload.question,
      options: [],
      status: "pending",
      answer: null,
      createdAt: new Date().toISOString(),
      answeredAt: null,
    });
    const assistant = await messages.save({
      uuid: assistantUuid,
      conversationId: conversationRow.id,
      role: "assistant",
      content: card.title,
      metadata: { card },
    });
    const runs = dataSource.getRepository(RunEntity);
    const metadata = { streamSequence: 32, receipts: [{ key: randomUUID(), hash: "fixture" }], interrupt };
    const run = await runs.save({
      conversationId: conversationRow.id,
      userMessageId: user.id,
      assistantMessageId: assistant.id,
      status: "waiting_input",
      metadata,
    });
    const received: ReturnType<RunEvents["subscribe"]>["backlog"] = [];
    const subscription = withJournal ? await dataSource.transaction(async (manager) => {
      const snapshot = await snapshotRun(manager, run, conversationRow);
      const traceId = randomUUID();
      events.begin(snapshot, traceId);
      return events.subscribe(snapshot, traceId, undefined, (frame) => received.push(frame));
    }) : undefined;
    const eventSequence = events.sequence(run.uuid);
    const remove = () => target === "project"
      ? workspace.deleteProject(owner.id, project.id)
      : workspace.deleteConversation(owner.id, conversation.id);

    await expect(remove()).rejects.toMatchObject({ status: 409, response: { code: "CONVERSATION_BUSY" } });
    await expect(runs.findOneByOrFail({ id: run.id })).resolves.toMatchObject({ status: "waiting_input" });
    await expect(messages.findOneByOrFail({ id: assistant.id })).resolves.toMatchObject({ metadata: { card: { status: "pending" } } });

    await runs.update(run.id, { metadata: { ...metadata, interrupt: { ...interrupt, expiresAt: new Date(0).toISOString() } } });
    await expect(remove()).resolves.toBeUndefined();
    await expect(workspace.getConversation(owner.id, conversation.id)).rejects.toMatchObject({ status: 404 });

    const expired = await runs.findOneByOrFail({ id: run.id });
    expect(expired).toMatchObject({
      status: "canceled",
      finishReason: "canceled",
      finishedAt: expect.any(Date),
      metadata: {
        streamSequence: Math.max(metadata.streamSequence, eventSequence + RESULT_FRAME_LIMIT),
        receipts: metadata.receipts,
      },
    });
    expect(expired.metadata).not.toHaveProperty("interrupt");
    await expect(messages.findOneByOrFail({ id: assistant.id })).resolves.toMatchObject({ metadata: { card: { status: "expired" } } });
    if (subscription) {
      subscription.unsubscribe();
      expect(received[0]?.id).toBeGreaterThan(eventSequence);
      expect(received.map(({ frame }) => frame)).toEqual([
        expect.objectContaining({ type: "text-delta" }),
        expect.objectContaining({ type: "constraint-card", card: expect.objectContaining({ status: "expired" }) }),
        expect.objectContaining({ type: "done", finishReason: "canceled" }),
        SSE_DONE,
      ]);
    }
  });

  it("pages tied message timestamps in order and excludes system messages", async () => {
    const owner = await createOwner();
    const { data: project } = await workspace.createProject(owner.id, { name: "消息分页" }, createOptions());
    const { data: conversation } = await workspace.createConversation(owner.id, project.id, {}, createOptions());
    const row = await dataSource.getRepository(ConversationEntity).findOneByOrFail({ uuid: conversation.id });
    const createdAt = new Date("2026-11-25T00:00:00Z");
    await dataSource.getRepository(MessageEntity).save([
      { conversationId: row.id, role: "user", content: "第一条", createdAt },
      { conversationId: row.id, role: "system", content: "内部消息", createdAt },
      { conversationId: row.id, role: "assistant", content: "部分回答", createdAt },
      { conversationId: row.id, role: "user", content: "第三条", createdAt },
    ]);

    const latest = await workspace.listMessages(owner.id, conversation.id, { limit: 2, direction: "backward" });
    expect(latest.items.map(({ content }) => content)).toEqual(["部分回答", "第三条"]);
    expect(latest.hasMore).toBe(true);
    const earlier = await workspace.listMessages(owner.id, conversation.id, {
      limit: 2, direction: "backward", cursor: latest.nextCursor ?? undefined,
    });
    expect(earlier.items.map(({ content }) => content)).toEqual(["第一条"]);
    expect(earlier.hasMore).toBe(false);
    await expect(workspace.getConversation(owner.id, conversation.id)).resolves.toMatchObject({
      messageCount: 3,
      lastMessage: { contentPreview: "第三条" },
    });
  });

  const graph: Graph = { nodes: [{ id: "web", label: "应用", type: "client" }], edges: [] };
  const layout = [{ nodeId: "web", x: 80, y: 120 }];

  it("saves one layout when two clients edit the same draft version", async () => {
    const owner = await createOwner();
    const { data: project } = await workspace.createProject(owner.id, { name: "画布" }, createOptions());
    const { data: conversation } = await workspace.createConversation(owner.id, project.id, {}, createOptions());
    const alternativeLayout = [{ nodeId: "web", x: 300, y: 400 }];
    const results = await Promise.allSettled([layout, alternativeLayout].map((positions) =>
      canvas.saveDraft(owner.id, conversation.id, { graph, layout: positions, baseVersion: 0 }),
    ));

    const winner = results.findIndex(({ status }) => status === "fulfilled");
    expect(winner).toBeGreaterThanOrEqual(0);
    const rejected = results.find(({ status }) => status === "rejected");
    expect(rejected).toMatchObject({ reason: { status: 409, response: { code: "DRAFT_VERSION_CONFLICT" } } });
    await expect(workspace.getConversation(owner.id, conversation.id)).resolves.toMatchObject({
      draftGraph: graph, draftLayout: [layout, alternativeLayout][winner], draftVersion: 1,
    });
    await canvas.saveDraft(owner.id, conversation.id, { graph, baseVersion: 1 });
    expect((await workspace.getConversation(owner.id, conversation.id)).draftLayout).toBeUndefined();
  });

  it("keeps a saved asset snapshot after the editable draft changes", async () => {
    const owner = await createOwner();
    const { data: project } = await workspace.createProject(owner.id, { name: "资产" }, createOptions());
    const { data: conversation } = await workspace.createConversation(owner.id, project.id, {}, createOptions());
    const options = createOptions();
    const snapshot = {
      name: "固定画布",
      graph,
      layout,
      designNote: { reason: "先采用单体降低部署成本。", source: "订单服务技术评审" },
    };
    const saved = await canvas.saveAsset(owner.id, project.id, snapshot, options);
    await expect(canvas.saveAsset(owner.id, project.id, snapshot, { ...options, traceId: randomUUID() })).resolves.toEqual(saved);
    await expect(canvas.saveAsset(owner.id, project.id, {
      ...snapshot, designNote: { ...snapshot.designNote, source: "另一份评审记录" },
    }, options)).rejects.toMatchObject({ status: 422, response: { code: "IDEMPOTENCY_KEY_REUSED" } });
    await canvas.saveDraft(owner.id, conversation.id, { graph: { nodes: [], edges: [] }, baseVersion: 0 });

    await expect(canvas.getAsset(owner.id, project.id, saved.data.id, true)).resolves.toMatchObject(snapshot);
    await expect(canvas.getAsset(owner.id, project.id, saved.data.id, false)).resolves.toEqual(saved.data);
    await expect(workspace.listProjects(owner.id, { limit: 20 })).resolves.toMatchObject({
      items: [{ assets: [{ id: saved.data.id, name: "固定画布" }] }],
    });
    await expect(workspace.createConversation(owner.id, project.id, { initialAssetId: saved.data.id }, createOptions())).resolves.toMatchObject({
      data: { draftGraph: graph, draftLayout: layout },
    });
  });

  it("forks the selected history with an independent draft and new card IDs", async () => {
    const owner = await createOwner();
    const { data: project } = await workspace.createProject(owner.id, { name: "历史" }, createOptions());
    const { data: source } = await workspace.createConversation(owner.id, project.id, {}, createOptions());
    const row = await dataSource.getRepository(ConversationEntity).findOneByOrFail({ uuid: source.id });
    const cardMessageId = randomUUID();
    const cardId = randomUUID();
    const lastSourceId = randomUUID();
    const createdAt = new Date("2026-11-25T00:00:00Z");
    const emptyGraph = { nodes: [], edges: [] };
    await dataSource.getRepository(MessageEntity).save([
      { conversationId: row.id, role: "assistant", content: "旧图", graphSnapshot: graph, createdAt },
      { conversationId: row.id, uuid: cardMessageId, role: "assistant", content: "请选择", createdAt, metadata: { card: {
        id: cardId, messageId: cardMessageId, kind: "text", title: "请选择", options: [], status: "pending",
        answer: null, createdAt: createdAt.toISOString(), answeredAt: null,
      } } },
      { conversationId: row.id, uuid: lastSourceId, role: "user", content: "此时画布已清空", createdAt, draftGraphContext: { graph: emptyGraph } },
      { conversationId: row.id, role: "assistant", content: "稍后的图", graphSnapshot: graph, createdAt },
    ]);
    await canvas.saveDraft(owner.id, source.id, { graph, layout, baseVersion: 0 });
    const options = createOptions();
    const forked = await canvas.forkConversation(owner.id, source.id, { sourceMessageId: lastSourceId }, options);
    expect(forked.data).toMatchObject({
      draftGraph: emptyGraph, draftVersion: 0, messageCount: 3,
      forkedFrom: { conversationId: source.id, sourceMessageId: lastSourceId },
    });
    await expect(canvas.forkConversation(owner.id, source.id, { sourceMessageId: lastSourceId }, { ...options, traceId: randomUUID() })).resolves.toEqual(forked);
    const copied = await workspace.listMessages(owner.id, forked.data.id, { limit: 20, direction: "backward" });
    expect(copied.items.map(({ content }) => content)).toEqual(["旧图", "请选择", "此时画布已清空"]);
    const copiedCard = copied.items[1]?.metadata?.card;
    expect(copiedCard).toMatchObject({ status: "expired", messageId: copied.items[1]?.id });
    expect(copiedCard?.id).not.toBe(cardId);
    await canvas.saveDraft(owner.id, forked.data.id, { graph: emptyGraph, baseVersion: 0 });
    await expect(workspace.getConversation(owner.id, source.id)).resolves.toMatchObject({
      draftGraph: graph, draftLayout: layout, draftVersion: 1,
    });
  });
});
