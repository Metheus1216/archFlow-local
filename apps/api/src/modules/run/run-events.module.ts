import { Module } from "@nestjs/common";
import { RunEvents } from "./run-events.js";

@Module({ providers: [RunEvents], exports: [RunEvents] })
export class RunEventsModule {}
