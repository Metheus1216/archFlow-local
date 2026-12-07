import { Module } from "@nestjs/common";
import { DatabaseModule } from "../../database/database.module.js";
import { InfraModule } from "../../infra/infra.module.js";
import { RateLimitService } from "./rate-limit.service.js";
import { AuthenticatedRateLimitGuard } from "./authenticated-rate-limit.guard.js";

@Module({
  imports: [DatabaseModule, InfraModule],
  providers: [RateLimitService, AuthenticatedRateLimitGuard],
  exports: [RateLimitService, AuthenticatedRateLimitGuard],
})
export class RateLimitModule {}
