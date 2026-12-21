import assert from "node:assert/strict";
import { test } from "node:test";
import { decodeResponse, encodeRequest } from "../src/protocols.js";
import { TypeSafeIntegrationError } from "../src/errors.js";

const request = {
  model: "decision-model",
  state: { facts: ["a"] },
  questions: {
    ready: { type: "noul", instructions: "Is it ready?" },
    route: { type: "choice", instructions: "Which route?", criteria: { left: "Go left", right: "Go right" } },
    quality: { type: "score", instructions: "How good is it?", criteria: ["poor", "good"] },
  },
};

test("systemone and OpenRouter pass the canonical request through without wrappers", () => {
  for (const protocol of ["systemone", "openrouter-decisions"] as const) {
    assert.equal(encodeRequest(protocol, request), request);
  }
});

test("trajectory state is an ordinary validated message array", () => {
  const messages = [
    { role: "user", content: "hello" },
    { role: "assistant", content: [{ type: "text", text: "world" }] },
  ];
  assert.equal(encodeRequest("systemone", { ...request, state: messages }, "trajectory").state, messages);
  const wrapped = { messages };
  assert.equal(encodeRequest("systemone", { ...request, state: wrapped }, "trajectory").state, wrapped);
  assert.deepEqual(encodeRequest("systemone", { ...request, state: [] }, "trajectory").state, [{ role: "user", content: "[]" }]);
  assert.deepEqual(encodeRequest("systemone", { ...request, state: ["ordinary", 1] }, "trajectory").state, [{ role: "user", content: "[\"ordinary\",1]" }]);
  assert.throws(
    () => encodeRequest("systemone", { ...request, state: { messages: [{ role: "user" }] } }, "trajectory"),
    TypeSafeIntegrationError,
  );
});

test("Vercel Decisions uses documented input_json data and named questions", () => {
  const encoded = encodeRequest("vercel-decisions", request);
  assert.deepEqual(encoded, {
    model: "decision-model",
    input: [{ role: "user", content: [{ type: "input_json", data: request.state }] }],
    questions: [
      { type: "predicate", name: "ready", instructions: "Is it ready?" },
      {
        type: "choice",
        name: "route",
        instructions: "Which route?",
        choices: [{ value: "left", description: "Go left" }, { value: "right", description: "Go right" }],
      },
      {
        type: "score",
        name: "quality",
        instructions: "How good is it?",
        levels: [{ label: "poor" }, { label: "good" }],
      },
    ],
  });
  assert.deepEqual(encodeRequest("vercel-decisions", { ...request, state: ["a", 1] }), {
    model: "decision-model",
    input: "[\"a\",1]",
    questions: encoded.questions,
  });
  assert.deepEqual(encodeRequest("vercel-decisions", { ...request, state: [{ role: "user", content: "hello" }] }, "trajectory").input, [{ role: "user", content: "hello" }]);
});

test("Vercel Decisions decodes the documented response and preserves evidence", () => {
  const response = {
    model: "decision-model",
    answers: [
      { type: "predicate", name: "ready", probability: 0.95, evidence: "ready signal" },
      { type: "choice", name: "route", choice: "left", confidence: 1, probabilities: [{ value: "left", probability: 1 }, { value: "right", probability: 0 }] },
      { type: "score", name: "quality", score: 0.3, confidence: 0.7, probabilities: [{ value: 0, label: "poor", probability: 0.7 }, { value: 1, label: "good", probability: 0.3 }] },
    ],
    usage: { input_tokens: 96, output_tokens: 0 },
    provider_metadata: { gateway: { cost: "0.0000096" } },
  };
  assert.deepEqual(decodeResponse("vercel-decisions", response, request), {
    model: "decision-model",
    answers: {
      ready: { type: "noul", noul: 0.95, evidence: "ready signal" },
      route: { type: "choice", choice: "left", confidence: 1, probabilities: { left: 1, right: 0 } },
      quality: { type: "score", score: 0.3, confidence: 0.7, legend: { "0": "poor", "1": "good" }, probabilities: { "0": 0.7, "1": 0.3 } },
    },
    usage: { input_tokens: 96, output_tokens: 0, cost: 0.0000096 },
    provider_metadata: { gateway: { cost: "0.0000096" } },
  });
});

test("OpenRouter derives only a missing score legend and preserves a supplied one", () => {
  const data = {
    model: "decision-model",
    answers: {
      ready: { type: "noul", noul: 1 },
      route: { type: "choice", choice: "left", confidence: 1, probabilities: { left: 1, right: 0 } },
      quality: { type: "score", score: 1, confidence: 1, probabilities: { "0": 0, "1": 1 } },
    },
    usage: { input_tokens: 1, output_tokens: 0 },
  };
  const decoded = decodeResponse("openrouter-decisions", data, request) as Record<string, any>;
  assert.deepEqual(decoded.answers.quality.legend, { "0": "poor", "1": "good" });
  const supplied = { ...data, answers: { ...data.answers, quality: { ...data.answers.quality, legend: { "0": "kept", "1": "legend" } } } };
  assert.deepEqual((decodeResponse("openrouter-decisions", supplied, request) as Record<string, any>).answers.quality.legend, { "0": "kept", "1": "legend" });
});

test("decoders reject refusal, duplicates, malformed probabilities, and noncanonical answer types", () => {
  assert.throws(() => decodeResponse("vercel-decisions", { model: "m", refusal: "no" }, request), TypeSafeIntegrationError);
  assert.throws(() => decodeResponse("vercel-decisions", {
    model: "m",
    answers: [
      { type: "predicate", name: "ready", probability: 0.5 },
      { type: "predicate", name: "ready", probability: 0.5 },
    ],
    usage: { input_tokens: 1, output_tokens: 0 },
  }, request), TypeSafeIntegrationError);
  assert.throws(() => decodeResponse("openrouter-decisions", {
    model: "m",
    answers: {
      ready: { type: "boolean", probability: 0.8 },
      route: { type: "choice", choice: "left", confidence: 1, probabilities: { left: 1, right: 0 } },
      quality: { type: "score", score: 1, confidence: 1, probabilities: { "0": 0, "1": 1 }, legend: { "0": "poor", "1": "good" } },
    },
    usage: { input_tokens: 1, output_tokens: 0 },
  }, request), TypeSafeIntegrationError);
});
