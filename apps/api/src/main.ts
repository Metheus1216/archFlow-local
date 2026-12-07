import "reflect-metadata";
import * as tls from "node:tls";
import pino from "pino";
import { createApiApplication } from "./bootstrap.js";
import { loadEnv } from "./config/env.js";

const logger = pino({
  level: process.env.NODE_ENV === "test" ? "silent" : "info",
  base: undefined,
});

const bootstrap = async (): Promise<void> => {
  const env = loadEnv();
  // Node has already read its startup flags when loadEnv loads the local file.
  if (process.env.NODE_USE_SYSTEM_CA === "1") {
    if (typeof tls.getCACertificates === "function" && typeof tls.setDefaultCACertificates === "function") {
      tls.setDefaultCACertificates([...new Set([
        ...tls.getCACertificates("default"),
        ...tls.getCACertificates("system"),
      ])]);
    } else {
      logger.warn({ event: "api.tls.system_ca_unavailable" });
    }
  }
  const app = await createApiApplication({ webOrigin: env.WEB_ORIGIN });
  await app.listen(env.PORT, env.HOST);
};

void bootstrap().catch(() => {
  logger.error({ event: "api.bootstrap.failed" });
  process.exit(1);
});
