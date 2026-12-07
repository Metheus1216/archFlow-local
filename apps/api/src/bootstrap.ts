import { RequestMethod } from "@nestjs/common";
import { NestFactory } from "@nestjs/core";
import type { NestExpressApplication } from "@nestjs/platform-express";
import { AppModule } from "./app.module.js";
import {
  createRequestLogger,
  ObservabilityService,
} from "./observability/observability.service.js";

export type CreateApiApplicationOptions = {
  webOrigin: string;
  enableShutdownHooks?: boolean;
};

export const createApiApplication = async ({
  webOrigin,
  enableShutdownHooks = true,
}: CreateApiApplicationOptions): Promise<NestExpressApplication> => {
  const app = await NestFactory.create<NestExpressApplication>(AppModule, {
    bufferLogs: true,
  });
  const observability = app.get(ObservabilityService);
  app.useLogger(observability);
  app.use(createRequestLogger(observability));
  app.setGlobalPrefix("api/v1", {
    exclude: [
      { path: "health", method: RequestMethod.GET },
      { path: "ready", method: RequestMethod.GET },
    ],
  });
  app.enableCors({
    origin: webOrigin,
    credentials: true,
    exposedHeaders: ["X-Trace-Id", "Retry-After"],
  });
  app.useBodyParser("json", { limit: "1mb" });
  if (enableShutdownHooks) app.enableShutdownHooks();
  return app;
};
