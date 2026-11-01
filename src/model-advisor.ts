import type { Model } from "./api";

export type ModelRecommendation = {
  model: string;
  displayName: string;
  effort: string;
  reason: string;
};

type Tier = "fast" | "balanced" | "capable" | "unknown";

export function recommendModel(prompt: string, selectedModel: string, selectedEffort: string, models: Model[]): ModelRecommendation | null {
  const text = prompt.trim();
  if (text.length < 4) return null;
  const selected = models.find(model => model.model === selectedModel);
  if (!selected) return null;
  const complexity = promptComplexity(text);
  const selectedTier = tier(selected);

  if (complexity === "basic" && selectedTier === "capable") {
    const target = findTier(models, "fast") ?? findTier(models, "balanced");
    if (target && target.model !== selected.model) return recommendation(target, ["medium", "low", target.defaultReasoningEffort], "This looks like a focused task; a faster model should handle it well and use fewer tokens.");
  }
  if (complexity === "standard" && selectedTier === "capable") {
    const target = findTier(models, "balanced");
    if (target && target.model !== selected.model) return recommendation(target, ["high", "medium", target.defaultReasoningEffort], "This task appears moderate; the balanced model should be sufficient and more token-efficient.");
  }
  if (complexity === "complex" && selectedTier === "fast") {
    const target = findTier(models, "balanced") ?? findTier(models, "capable");
    if (target && target.model !== selected.model) return recommendation(target, ["high", "xhigh", "medium", target.defaultReasoningEffort], "This task has architectural or high-risk signals; a stronger model is likely to be more reliable.");
  }
  if (complexity === "basic" && selectedTier === "balanced" && effortRank(selectedEffort) > effortRank("high")) {
    const effort = chooseEffort(selected, ["medium", "low", selected.defaultReasoningEffort]);
    if (effort !== selectedEffort) return { model: selected.model, displayName: selected.displayName, effort, reason: "This looks like a focused task; lower reasoning should complete it with fewer tokens." };
  }
  return null;
}

function promptComplexity(text: string): "basic" | "standard" | "complex" {
  const complex = /\b(?:architect(?:ure)?|migration|security|authentication|authorization|database schema|race condition|concurren|performance|production incident|refactor (?:the )?(?:entire|whole)|multi[- ]service|end[- ]to[- ]end|root cause|vulnerabilit|deploy(?:ment)? pipeline|breaking change)\b/i.test(text)
    || text.length > 1_200
    || (text.match(/\n/g)?.length ?? 0) > 12;
  if (complex) return "complex";
  const basic = text.length <= 280
    && !/\b(?:design|investigate|diagnose|refactor|optimi[sz]e|implement (?:a )?(?:system|feature|workflow)|multiple|across|integrat)\b/i.test(text)
    && (text.match(/\b(?:and|then|also)\b/gi)?.length ?? 0) < 3;
  return basic ? "basic" : "standard";
}

/** Tiers come from Claude model family names; the "default" alias is classified by the model it resolves to. */
function tier(model: Model): Tier {
  const value = `${model.model} ${model.resolvedModel ?? ""} ${model.displayName}`.toLowerCase();
  if (/\bhaiku\b/.test(value)) return "fast";
  if (/\bsonnet\b/.test(value)) return "balanced";
  if (/\b(?:opus|fable)\b/.test(value)) return "capable";
  return "unknown";
}

// Prefer the short family aliases (for example "sonnet") over pinned historical model IDs.
function findTier(models: Model[], wanted: Tier): Model | undefined {
  const matches = models.filter(model => tier(model) === wanted && model.model !== "default");
  return matches.find(model => !model.model.startsWith("claude-")) ?? matches[0];
}

function recommendation(model: Model, efforts: string[], reason: string): ModelRecommendation {
  return { model: model.model, displayName: model.displayName, effort: chooseEffort(model, efforts), reason };
}

function chooseEffort(model: Model, preferences: string[]): string {
  const supported = new Set(model.supportedReasoningEfforts.map(item => item.reasoningEffort));
  return preferences.find(effort => supported.has(effort)) ?? model.defaultReasoningEffort;
}

function effortRank(effort: string): number {
  return ["minimal", "low", "medium", "high", "xhigh", "max"].indexOf(effort);
}
