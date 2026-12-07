import { AGENT_PROMPT_VERSION } from "@arch-flow/agent";
import { describe, expect, it } from "vitest";
import {
  RunMetadata,
  recordPromptVersion,
} from "../src/modules/run/run-store.js";

describe("run prompt revision metadata", () => {
  it("accepts existing metadata without prompt revision fields", () => {
    expect(
      RunMetadata.parse({
        attachments: [],
        receipts: [],
        streamSequence: 0,
      }),
    ).toMatchObject({
      attachments: [],
      receipts: [],
      streamSequence: 0,
    });
  });

  it("records the initial prompt revision for a new run", () => {
    expect(recordPromptVersion(RunMetadata.parse({}), false)).toMatchObject({
      promptVersion: AGENT_PROMPT_VERSION,
      promptVersions: [AGENT_PROMPT_VERSION],
    });
  });

  it("keeps the first revision and appends a changed resume revision", () => {
    const metadata = RunMetadata.parse({
      promptVersion: "2026-12-06.1",
      promptVersions: ["2026-12-06.1"],
    });

    expect(recordPromptVersion(metadata, true)).toMatchObject({
      promptVersion: "2026-12-06.1",
      promptVersions: ["2026-12-06.1", AGENT_PROMPT_VERSION],
    });
  });

  it("does not claim an unknown historic revision for a legacy resumed run", () => {
    const metadata = recordPromptVersion(RunMetadata.parse({}), true);

    expect(metadata).toMatchObject({
      promptVersions: [AGENT_PROMPT_VERSION],
    });
    expect(Object.hasOwn(metadata, "promptVersion")).toBe(false);
  });

  it("does not duplicate a revision used by multiple execution phases", () => {
    const metadata = RunMetadata.parse({
      promptVersion: AGENT_PROMPT_VERSION,
      promptVersions: [AGENT_PROMPT_VERSION],
    });

    expect(recordPromptVersion(metadata, true).promptVersions).toEqual([
      AGENT_PROMPT_VERSION,
    ]);
  });

  it("rejects malformed prompt revision metadata", () => {
    expect(() =>
      RunMetadata.parse({
        promptVersion: 7,
        promptVersions: ["2026-12-07.1", 8],
      }),
    ).toThrow();
  });
});
