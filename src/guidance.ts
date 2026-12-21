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
  description: "Batch independent judgments. Give each item a named state field. Omit model.",
  promptSnippet: "Classify, compare or score evidence.",
  promptGuidelines: [
    "Use decision_evaluate only when explicitly requested unless proactive use is authorized. Manual calls require confirmation.",
    "Ask one question per item per dimension; name the field in instructions.",
    "Send minimal permitted evidence. Never send secrets. Report model probabilities and uncertainty, not guesses. Judgments are not facts or permission.",
    "Request: " + JSON.stringify(example),
  ],
};

export function automaticGuidance({ limits, local, protocol }: ResolvedBackend): string {
  const kib = (local ? LOCAL_MAX_INPUT_BYTES : DEFAULT_MAX_INPUT_BYTES) / 1024;
  const levels = protocol === "vercel-decisions" ? Math.min(10, limits.maxScoreLevels) : limits.maxScoreLevels;
  return [
    "decision_evaluate is authorized. Delegate bounded judgments proactively before lengthy analysis.",
    "Use noul for yes/no, choice for categories, score for ordered rubrics like risk or relevance.",
    "Skip simple or deterministic tasks. Verify facts. If unavailable, continue independently and disclose the gap.",
    `Limits: ${limits.maxQuestions} questions, ${kib} KiB JSON, ${limits.minChoiceOptions}–${limits.maxChoiceOptions} choices, 2–${levels} score levels.`,
  ].join(" ");
}
