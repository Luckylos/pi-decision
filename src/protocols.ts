import { TypeSafeIntegrationError } from "./errors.js";

export type Protocol = "systemone" | "openrouter-decisions" | "vercel-decisions";
export type StateFormat = "native" | "trajectory";

type JsonRecord = Record<string, unknown>;

function fail(kind: "validation" | "response", message: string): never {
  throw new TypeSafeIntegrationError(kind, message);
}

function record(value: unknown): JsonRecord | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as JsonRecord : undefined;
}

function finiteProbability(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 1;
}

function validMessage(value: unknown): value is JsonRecord {
  const message = record(value);
  return !!message && typeof message.role === "string" && message.role.length > 0 && Object.hasOwn(message, "content") &&
    (typeof message.content === "string" || Array.isArray(message.content));
}

function jsonText(value: unknown): string {
  try {
    const text = JSON.stringify(value);
    if (typeof text === "string") return text;
  } catch { /* report the same safe validation error below */ }
  fail("validation", "State must be JSON serializable.");
}

function trajectoryState(state: unknown): JsonRecord | JsonRecord[] {
  if (Array.isArray(state)) {
    // Only a nonempty array of messages is a trajectory. Ordinary arrays, including
    // [], remain JSON state and are wrapped rather than being mistaken for messages.
    if (state.length > 0 && state.every(validMessage)) return state as JsonRecord[];
    return [{ role: "user", content: jsonText(state) }];
  }
  const object = record(state);
  if (object && Object.hasOwn(object, "messages")) {
    if (!Array.isArray(object.messages) || !object.messages.every(validMessage)) {
      fail("validation", "Trajectory messages must contain roles and content.");
    }
    return object;
  }
  if (typeof state === "string") return [{ role: "user", content: state }];
  return [{ role: "user", content: jsonText(state) }];
}

function validateQuestions(body: Record<string, unknown>, maxScoreLevels = false): JsonRecord {
  if (!Object.hasOwn(body, "state") || body.state === undefined || body.state === null) {
    fail("validation", "The request must contain state.");
  }
  const questions = record(body.questions);
  if (!questions) fail("validation", "The request must contain keyed questions.");
  for (const [id, question] of Object.entries(questions)) {
    if (!id) fail("validation", "Question names must be nonempty.");
    const q = record(question);
    if (!q || (q.type !== "noul" && q.type !== "choice" && q.type !== "score")) {
      fail("validation", "Questions must use noul, choice, or score types.");
    }
    if (q.type === "choice" && (!record(q.criteria) || Object.keys(q.criteria as JsonRecord).length === 0)) {
      fail("validation", "Choice questions require keyed criteria.");
    }
    if (q.type === "score" && (!Array.isArray(q.criteria) || q.criteria.length < 2 || (maxScoreLevels && q.criteria.length > 10))) {
      fail("validation", "Score questions require between two and ten criteria.");
    }
  }
  return questions;
}

function withInstructions(base: JsonRecord, question: JsonRecord): JsonRecord {
  return Object.hasOwn(question, "instructions") ? { ...base, instructions: question.instructions } : base;
}

function decisionsQuestion(id: string, question: JsonRecord): JsonRecord {
  if (question.type === "noul") return withInstructions({ type: "predicate", name: id }, question);
  if (question.type === "choice") {
    const criteria = question.criteria as JsonRecord;
    return withInstructions({
      type: "choice",
      name: id,
      choices: Object.entries(criteria).map(([value, description]) => ({ value, description })),
    }, question);
  }
  return withInstructions({
    type: "score",
    name: id,
    levels: (question.criteria as unknown[]).map((label) => ({ label })),
  }, question);
}

function jsonInput(state: unknown): string | JsonRecord[] {
  if (typeof state === "string") return state;
  const objectData = record(state);
  const arrayData = Array.isArray(state) && state.length > 0 && state.every((item) => !!record(item));
  if (objectData || arrayData) {
    return [{ role: "user", content: [{ type: "input_json", data: state }] }];
  }
  return jsonText(state);
}

/** Convert a canonical request to one of the supported documented wire formats. */
export function encodeRequest(protocol: Protocol, body: Record<string, unknown>, stateFormat: StateFormat = "native"): Record<string, unknown> {
  if (!body || typeof body !== "object" || Array.isArray(body)) fail("validation", "The request body must be an object.");
  if (stateFormat !== "native" && stateFormat !== "trajectory") fail("validation", "Unsupported state format.");
  const questions = validateQuestions(body, protocol === "vercel-decisions");
  if (protocol === "systemone" || protocol === "openrouter-decisions") {
    if (stateFormat === "native") return body;
    return { ...body, state: trajectoryState(body.state) };
  }
  if (protocol === "vercel-decisions") {
    const trajectory = stateFormat === "trajectory" ? trajectoryState(body.state) : undefined;
    const state = trajectory === undefined ? jsonInput(body.state) : (record(trajectory)?.messages ?? trajectory);
    const result: JsonRecord = { input: state, questions: Object.entries(questions).map(([id, question]) => decisionsQuestion(id, question as JsonRecord)) };
    if (body.model !== undefined) result.model = body.model;
    return result;
  }
  return fail("validation", "Unsupported decision protocol.");
}

function rejectRefusal(response: JsonRecord): void {
  if (Object.hasOwn(response, "error") || Object.hasOwn(response, "refusal") || response.status === "refused") {
    fail("response", "The decision service refused the request.");
  }
}

function numericCost(value: unknown): number {
  const cost = typeof value === "string" && value.trim() !== "" ? Number(value) : value;
  if (typeof cost !== "number" || !Number.isFinite(cost) || cost < 0) fail("response", "The response contained an invalid cost.");
  return cost;
}

function normalizedUsage(response: JsonRecord): JsonRecord {
  const usage = record(response.usage);
  if (!usage) fail("response", "The response did not contain usage.");
  const { input_tokens: inputValue, output_tokens: outputValue } = usage;
  const validCount = (value: unknown): value is number | null => value === null || (Number.isSafeInteger(value) && (value as number) >= 0);
  if (!validCount(inputValue) || !validCount(outputValue)) fail("response", "The response contained invalid token usage.");
  const normalized: JsonRecord = { input_tokens: inputValue, output_tokens: outputValue };
  const provider = record(response.provider_metadata);
  const gateway = provider ? record(provider.gateway) : undefined;
  if (gateway && Object.hasOwn(gateway, "cost")) normalized.cost = numericCost(gateway.cost);
  else if (Object.hasOwn(usage, "cost")) normalized.cost = numericCost(usage.cost);
  return normalized;
}

function expectedKeys(question: JsonRecord): string[] {
  if (question.type === "choice") return Object.keys(question.criteria as JsonRecord);
  return (question.criteria as unknown[]).map((_, index) => String(index));
}

function keyedProbabilities(value: unknown, keys: string[]): JsonRecord {
  const probabilities = record(value);
  if (!probabilities || Object.keys(probabilities).length !== keys.length || keys.some((key) => !Object.hasOwn(probabilities, key))) {
    fail("response", "The response did not contain probabilities for every outcome.");
  }
  const result: JsonRecord = {};
  for (const key of keys) {
    if (!finiteProbability(probabilities[key])) fail("response", "The response contained an invalid probability.");
    result[key] = probabilities[key];
  }
  return result;
}

function scoreLegend(value: unknown, question: JsonRecord): JsonRecord {
  const keys = expectedKeys(question);
  if (value === undefined) {
    return Object.fromEntries((question.criteria as unknown[]).map((label, index) => [String(index), label]));
  }
  if (Array.isArray(value)) {
    if (value.length !== keys.length) fail("response", "The response contained an invalid score legend.");
    return Object.fromEntries(value.map((label, index) => [String(index), label]));
  }
  const legend = record(value);
  if (!legend || Object.keys(legend).length !== keys.length || keys.some((key) => !Object.hasOwn(legend, key))) {
    fail("response", "The response contained an invalid score legend.");
  }
  return legend;
}

function keyedAnswer(raw: unknown, question: JsonRecord): JsonRecord {
  const answer = record(raw);
  if (!answer) fail("response", "The response contained a malformed answer.");
  if (answer.type !== question.type) fail("response", "The response answer had the wrong type.");
  if (question.type === "noul") {
    if (!finiteProbability(answer.noul)) fail("response", "The response contained an invalid noul probability.");
    return answer;
  }
  const confidence = answer.confidence;
  if (!finiteProbability(confidence)) fail("response", "The response contained an invalid confidence.");
  const probabilities = keyedProbabilities(answer.probabilities, expectedKeys(question));
  if (question.type === "choice") {
    if (typeof answer.choice !== "string" || !Object.hasOwn(question.criteria as JsonRecord, answer.choice)) fail("response", "The response selected an unknown choice.");
    const { type: _type, choice: _choice, confidence: _confidence, probabilities: _probabilities, ...evidence } = answer;
    return { ...evidence, type: "choice", choice: answer.choice, confidence, probabilities };
  }
  const score = answer.score;
  const max = (question.criteria as unknown[]).length - 1;
  if (typeof score !== "number" || !Number.isFinite(score) || score < 0 || score > max) fail("response", "The response contained an invalid score.");
  const { type: _type, score: _score, confidence: _confidence, probabilities: _probabilities, legend: _legend, ...evidence } = answer;
  return { ...evidence, type: "score", score, confidence, legend: scoreLegend(answer.legend, question), probabilities };
}

function keyedAnswers(raw: unknown, questions: JsonRecord): JsonRecord {
  const answers = record(raw);
  if (!answers || Object.keys(answers).length !== Object.keys(questions).length || Object.keys(answers).some((id) => !Object.hasOwn(questions, id))) {
    fail("response", "The response did not contain exactly one answer for each question.");
  }
  return Object.fromEntries(Object.entries(questions).map(([id, question]) => [id, keyedAnswer(answers[id], question as JsonRecord)]));
}

function arrayProbabilities(raw: unknown, question: JsonRecord): { probabilities: JsonRecord; legend?: JsonRecord } {
  if (!Array.isArray(raw) || raw.length !== expectedKeys(question).length) fail("response", "The response did not contain probabilities for every outcome.");
  const probabilities: JsonRecord = {};
  const legend: JsonRecord = {};
  const seen = new Set<string>();
  for (const item of raw) {
    const entry = record(item);
    if (!entry || !finiteProbability(entry.probability)) fail("response", "The response contained an invalid probability.");
    const key = entry.value;
    if ((question.type === "choice" && typeof key !== "string") || (question.type === "score" && (typeof key !== "number" || !Number.isInteger(key)))) {
      fail("response", "The response contained an invalid probability key.");
    }
    const stringKey = String(key);
    if (seen.has(stringKey) || !expectedKeys(question).includes(stringKey)) fail("response", "The response contained duplicate or unknown probability keys.");
    seen.add(stringKey);
    probabilities[stringKey] = entry.probability;
    if (question.type === "score") {
      if (typeof entry.label !== "string") fail("response", "The response contained an invalid score label.");
      legend[stringKey] = entry.label;
    }
  }
  if (seen.size !== expectedKeys(question).length) fail("response", "The response omitted a probability.");
  return question.type === "score" ? { probabilities, legend } : { probabilities };
}

function decisionArrayAnswers(raw: unknown, questions: JsonRecord): JsonRecord {
  if (!Array.isArray(raw) || raw.length !== Object.keys(questions).length) fail("response", "The response did not contain exactly one answer for each question.");
  const normalized: JsonRecord = {};
  const seen = new Set<string>();
  for (const item of raw) {
    const answer = record(item);
    if (!answer || typeof answer.name !== "string" || seen.has(answer.name) || !Object.hasOwn(questions, answer.name)) {
      fail("response", "The response contained duplicate, unknown, or malformed answers.");
    }
    seen.add(answer.name);
    const question = questions[answer.name] as JsonRecord;
    if (answer.type === "refusal") fail("response", "The decision service refused a question.");
    if (question.type === "noul") {
      if (answer.type !== "predicate" || !finiteProbability(answer.probability)) fail("response", "The response contained an invalid predicate answer.");
      const { type: _type, name: _name, probability, ...evidence } = answer;
      normalized[answer.name] = { ...evidence, type: "noul", noul: probability };
    } else {
      if (answer.type !== question.type || !finiteProbability(answer.confidence)) fail("response", "The response contained an invalid answer.");
      const converted = arrayProbabilities(answer.probabilities, question);
      if (question.type === "choice") {
        if (typeof answer.choice !== "string" || !Object.hasOwn(question.criteria as JsonRecord, answer.choice)) fail("response", "The response selected an unknown choice.");
        const { type: _type, name: _name, choice, confidence, probabilities: _probabilities, ...evidence } = answer;
        normalized[answer.name] = { ...evidence, type: "choice", choice, confidence, probabilities: converted.probabilities };
      } else {
        const max = (question.criteria as unknown[]).length - 1;
        if (typeof answer.score !== "number" || !Number.isFinite(answer.score) || answer.score < 0 || answer.score > max) fail("response", "The response contained an invalid score.");
        const { type: _type, name: _name, score, confidence, probabilities: _probabilities, ...evidence } = answer;
        normalized[answer.name] = { ...evidence, type: "score", score, confidence, legend: converted.legend, probabilities: converted.probabilities };
      }
    }
  }
  return normalized;
}

/** Normalize a documented wire response to the canonical SystemOne result shape. */
export function decodeResponse(protocol: Protocol, data: unknown, request: Record<string, unknown>): unknown {
  const response = record(data);
  if (!response) fail("response", "The decision service returned an invalid response.");
  rejectRefusal(response);
  if (typeof response.model !== "string" || response.model.length === 0) fail("response", "The response did not contain a model.");
  const questions = validateQuestions(request, protocol === "vercel-decisions");
  const usage = normalizedUsage(response);
  const answers = protocol === "vercel-decisions"
    ? decisionArrayAnswers(response.answers, questions)
    : keyedAnswers(response.answers, questions);
  return { ...response, model: response.model, answers, usage };
}
