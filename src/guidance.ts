import type { ResolvedBackend } from "./backends.js";
import { DEFAULT_MAX_INPUT_BYTES, LOCAL_MAX_INPUT_BYTES } from "./limits.js";

// Keep a valid keyed example: an array of questions fails Pi's schema validation.
const example = {
  state: "Refund now!",
  questions: {
    refund: { type: "noul", instructions: "Refund requested?" },
    team: { type: "choice", instructions: "Which team?", criteria: { billing: "Payments", other: null } },
    urgency: { type: "score", instructions: "Urgency?", criteria: ["Low", "High"] },
  },
};

// Pi can cache these fields. Only the per-turn guidance below may name active limits.
export const toolGuidance = {
  description: "Evaluate one or more bounded subjective judgments from supplied evidence. Give each question a named key. Omit model.",
  promptSnippet: "Classify, compare, score or triage supplied evidence.",
  promptGuidelines: [
    "Ask one question per item per dimension; give each question a descriptive key.",
    "Send minimal permitted evidence. Never send secrets. Report model probabilities and uncertainty, not guesses. Judgments are not facts or permission.",
    "Request: " + JSON.stringify(example),
  ],
};

export function automaticGuidance({ limits, local, protocol }: ResolvedBackend): string {
  const kib = (local ? LOCAL_MAX_INPUT_BYTES : DEFAULT_MAX_INPUT_BYTES) / 1024;
  const levels = protocol === "vercel-decisions" ? Math.min(10, limits.maxScoreLevels) : limits.maxScoreLevels;
  return [
    "Use decision_evaluate when evidence supports a bounded subjective judgment and another model helps.",
    "One question is enough; batch independent ones when useful. Size and complexity do not matter.",
    "Not for fact finding, file inspection, execution or deterministic answers.",
    "Types: noul yes/no, choice category, score rubric.",
    "Verify judgments; on failure, continue and report it.",
    `Limits: ${limits.maxQuestions} questions, ${kib} KiB JSON, ${limits.minChoiceOptions}–${limits.maxChoiceOptions} choices, 2–${levels} score levels.`,
  ].join(" ");
}
