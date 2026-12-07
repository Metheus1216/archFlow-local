import { Module } from "@nestjs/common";
import {
  createAgentEngine,
  createOpenAIAdapter,
  type AgentEmbedding,
} from "@arch-flow/agent";
import { loadEnv } from "../../config/env.js";
import { RateLimitModule } from "../../common/rate-limit/rate-limit.module.js";
import { DatabaseService } from "../../database/database.service.js";
import { ObservabilityModule } from "../../observability/observability.module.js";
import { AuthModule } from "../auth/auth.module.js";
import { KNOWLEDGE_EMBEDDING } from "../knowledge/knowledge-embedding.js";
import { KnowledgeModule } from "../knowledge/knowledge.module.js";
import { AgentRunController } from "./agent-run.controller.js";
import { AgentRunService } from "./agent-run.service.js";
import { createKnowledgeSearch } from "./knowledge-search.js";
import { RunEventsModule } from "./run-events.module.js";
import { RUN_ENGINE, RUN_MODEL } from "./run.tokens.js";

@Module({
  imports: [AuthModule, KnowledgeModule, ObservabilityModule, RateLimitModule, RunEventsModule],
  controllers: [AgentRunController],
  providers: [
    {
      provide: RUN_MODEL,
      useFactory: () => loadEnv().OPENAI_MODEL ?? "unconfigured",
    },
    {
      provide: RUN_ENGINE,
      inject: [DatabaseService, KNOWLEDGE_EMBEDDING],
      useFactory: (
        database: DatabaseService,
        embedding: AgentEmbedding | null,
      ) => {
        const env = loadEnv();
        if (!env.OPENAI_API_KEY || !env.OPENAI_MODEL) return null;

        const { model } = createOpenAIAdapter({
          chat: {
            apiKey: env.OPENAI_API_KEY,
            model: env.OPENAI_MODEL,
            baseURL: env.OPENAI_BASE_URL,
            includeStreamUsage: env.OPENAI_CHAT_STREAM_USAGE,
          },
        });
        const embed = embedding ?? undefined;
        return createAgentEngine({
          model,
          embed,
          searchKnowledge: createKnowledgeSearch(database.dataSource, embed),
        });
      },
    },
    AgentRunService,
  ],
  exports: [AgentRunService],
})
export class AgentRunModule {}
