import { describe, expect, it } from "vitest";
import type { Model } from "../src/api.js";
import { recommendModel } from "../src/model-advisor.js";

const efforts = (values: string[]) => [{ reasoningEffort: "default", description: "Claude chooses" }, ...values.map(reasoningEffort => ({ reasoningEffort, description: "" }))];
const models: Model[] = [
  { id: "default", model: "default", resolvedModel: "claude-opus-5-5", displayName: "Default (recommended)", description: "Opus 5.5", supportedReasoningEfforts: efforts(["low", "medium", "high", "xhigh", "max"]), defaultReasoningEffort: "default", isDefault: true },
  { id: "haiku", model: "haiku", resolvedModel: "claude-haiku-5-5", displayName: "Haiku 5.5", description: "Fastest", supportedReasoningEfforts: efforts(["low", "medium", "high"]), defaultReasoningEffort: "default", isDefault: false },
  { id: "claude-sonnet-5", model: "claude-sonnet-5", resolvedModel: "claude-sonnet-5", displayName: "Sonnet 5", description: "Pinned", supportedReasoningEfforts: efforts(["medium", "high"]), defaultReasoningEffort: "default", isDefault: false },
  { id: "sonnet", model: "sonnet", resolvedModel: "claude-sonnet-5-5", displayName: "Sonnet 5.5", description: "Efficient", supportedReasoningEfforts: efforts(["medium", "high"]), defaultReasoningEffort: "default", isDefault: false },
];

describe("model advisor", () => {
  it("suggests Haiku for a focused task running on the Opus default", () => {
    expect(recommendModel("Rename the button label to Save", "default", "default", models)).toMatchObject({ model: "haiku", effort: "medium" });
  });

  it("suggests a stronger model for architecture work running on Haiku and prefers family aliases", () => {
    expect(recommendModel("Design a secure database schema migration and investigate the production race condition", "haiku", "medium", models)).toMatchObject({ model: "sonnet", effort: "high" });
  });

  it("uses only discovered models and makes no suggestion when a target tier is unavailable", () => {
    expect(recommendModel("Rename the button", "default", "high", [models[0]!])).toBeNull();
  });
});
