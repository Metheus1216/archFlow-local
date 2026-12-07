import { Global, Module } from "@nestjs/common";
import pino from "pino";
import { ObservabilityService } from "./observability.service.js";
import { OBSERVABILITY_LOGGER } from "./observability.tokens.js";

@Global()
@Module({
  providers: [
    {
      provide: OBSERVABILITY_LOGGER,
      useFactory: () =>
        pino({
          level: process.env.NODE_ENV === "test" ? "silent" : "info",
          base: undefined,
          redact: {
            paths: ["req.headers", "req.body", "err", "error", "stack"],
            remove: true,
          },
        }),
    },
    ObservabilityService,
  ],
  exports: [ObservabilityService],
})
export class ObservabilityModule {}
