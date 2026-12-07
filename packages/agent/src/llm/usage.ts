import { AsyncLocalStorage } from "node:async_hooks";
import type { Usage } from "@arch-flow/shared";

export const chatUsageScope = new AsyncLocalStorage<((usage: Usage) => void) | undefined>();
