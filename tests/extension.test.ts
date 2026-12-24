import assert from "node:assert/strict";
import { saveMode } from "../src/mode.js";
import { existsSync, readFileSync, statSync } from "node:fs";
import { writeFile, cp, mkdir, mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, before, test } from "node:test";
import { createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import type { Extension, RegisteredCommand, RegisteredTool } from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";
import { authState, authStatePath, clearAuthState, clearStoredApiKey, parseEvaluationRequest, storeApiKey } from "../src/index.js";
import type { AuthState, SpendReport } from "../src/index.js";
import {
  deriveSessionReadiness,
  resolveSessionRoute,
  transitionCallout,
} from "../src/extension.js";
import type { CalloutEvent, CalloutState } from "../src/extension.js";

let temporary: string;
let extension: Extension;
let tool: RegisteredTool;
let command: RegisteredCommand;
const savedKey = process.env.TYPESAFE_API_KEY;
const savedEnabled = process.env.PI_DECISION_ENABLED;
const savedBackend = process.env.PI_DECISION_BACKEND;
const savedModel = process.env.PI_DECISION_MODEL;
const savedOpenRouterKey = process.env.OPENROUTER_API_KEY;
const savedAgentDir = process.env.PI_CODING_AGENT_DIR;
const originalFetch = globalThis.fetch;
const notices: string[] = [];
const confirmTexts: string[] = [];
let confirmResult = true;
let confirmations = 0;
let editorText: string | undefined;
let networkCalls = 0;
let modelListCalls = 0;
let customResult: string | undefined;
const ui = {
  notify: (text: string) => { notices.push(text); },
  confirm: async (title: string, text?: string) => { confirmations++; confirmTexts.push(text === undefined ? title : `${title} ${text}`); return confirmResult; },
  editor: async () => editorText,
  custom: async () => customResult,
  input: async () => { throw new Error("plain input must not be used when custom UI exists"); },
};
const ctx = { hasUI: true, ui };
const runCommand = (args: string, context = ctx) => Reflect.apply(command.handler, command, [args, context]);
const runTool = (signal?: AbortSignal) => Reflect.apply(tool.definition.execute, tool.definition, [
  "test-call", { state: "synthetic", questions: { yes: { type: "noul", instructions: "Is this synthetic?" } } }, signal, undefined, ctx,
]);

before(async () => {
  temporary = await mkdtemp(join(tmpdir(), "pi-decision-test-"));
  delete process.env.PI_DECISION_ENABLED;
  process.env.PI_CODING_AGENT_DIR = temporary;
  process.env.TYPESAFE_API_KEY = "offline-test-key";
  globalThis.fetch = async (input) => {
    if (String(input).endsWith("/v1/models")) {
      modelListCalls++;
      return Response.json({ models: [{ name: "jev-latest", description: "", release_date: "2026-01-01" }] });
    }
    networkCalls++;
    return Response.json({ model: "jev-test", answers: { yes: { type: "noul", noul: 0.9 } }, usage: { input_tokens: 12, output_tokens: 0 } });
  };
  const loader = new DefaultResourceLoader({
    cwd: temporary,
    agentDir: temporary,
    settingsManager: SettingsManager.inMemory(),
    noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
    additionalExtensionPaths: [resolve("src/extension.ts")],
  });
  await loader.reload();
  const result = loader.getExtensions();
  assert.deepEqual(result.errors, [], "native Pi loader must accept the extension");
  const loaded = result.extensions[0];
  assert.ok(loaded);
  extension = loaded;
  const registeredTool = extension.tools.get("decision_evaluate");
  const registeredCommand = extension.commands.get("decision");
  assert.ok(registeredTool);
  assert.ok(registeredCommand);
  tool = registeredTool;
  command = registeredCommand;
  await runCommand("manual");
});

after(async () => {
  globalThis.fetch = originalFetch;
  if (savedKey === undefined) delete process.env.TYPESAFE_API_KEY; else process.env.TYPESAFE_API_KEY = savedKey;
  if (savedEnabled === undefined) delete process.env.PI_DECISION_ENABLED; else process.env.PI_DECISION_ENABLED = savedEnabled;
  if (savedBackend === undefined) delete process.env.PI_DECISION_BACKEND; else process.env.PI_DECISION_BACKEND = savedBackend;
  if (savedModel === undefined) delete process.env.PI_DECISION_MODEL; else process.env.PI_DECISION_MODEL = savedModel;
  if (savedOpenRouterKey === undefined) delete process.env.OPENROUTER_API_KEY; else process.env.OPENROUTER_API_KEY = savedOpenRouterKey;
  if (savedAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = savedAgentDir;
  if (temporary) await rm(temporary, { recursive: true, force: true });
});

test("Pi loads a tool, a slash command, and a result renderer without network calls", async () => {
  assert.equal(networkCalls, 0);
  assert.equal(tool.definition.name, "decision_evaluate");
  assert.equal(tool.definition.exposure, "model-only");
  assert.doesNotMatch(JSON.stringify(tool.definition.parameters), /Jev|jev-latest/);
  assert.doesNotMatch(tool.definition.description + tool.definition.promptSnippet, /opt-in|TypeSafe|Jev/);
  const { description, promptSnippet, promptGuidelines } = tool.definition;
  const guidance = [description, promptSnippet, ...promptGuidelines ?? []].join("");
  assert.ok(guidance.length <= 850, 'Static guidance length: ' + guidance.length);
  assert.doesNotMatch(guidance, /explicitly requested|proactively use|manual calls require/i);
  assert.match(guidance, /never send secrets/i);
  assert.match(guidance, /probabilities/);
  assert.match(guidance, /not .*permission/i);
  const completions = await command.getArgumentCompletions?.("pla");
  assert.ok(completions?.some(item => item.value === "playground"));
  assert.ok(tool.definition.promptGuidelines?.some(text => /one question per item per dimension/.test(text)));
  // Models that never saw a payload author questions as an array; the guidelines must show one that actually validates.
  const example = tool.definition.promptGuidelines?.find(text => /"state":/.test(text));
  assert.ok(example, "one guideline shows a request payload");
  assert.doesNotMatch(example, /\n/, "the example stays on one line");
  assert.ok(example.length < 1024, "the example is paid for on every tool listing, so it stays short");
  const payload = parseEvaluationRequest(JSON.parse(example.slice(example.indexOf("{"))));
  assert.deepEqual(Object.values(payload.questions).map(question => question.type).sort(), ["choice", "noul", "score"]);
  assert.ok(/named key/.test(tool.definition.description));
});

test("manual requires a fresh decision and rejects headless calls even with the old environment switch", async () => {
  process.env.PI_DECISION_ENABLED = "1";
  confirmResult = false;
  await assert.rejects(runTool(), /declined/);
  assert.match(confirmTexts.at(-1)!, /jev-latest.*1 question.*KiB.*synthetic/s);
  const before = confirmations;
  await assert.rejects(runScopedTool(tool, { ...ctx, hasUI: false }), /interactive/);
  assert.equal(confirmations, before);
  assert.equal(networkCalls, 0);
  confirmResult = true;
  for (const old of ["enable", "disable", "mode", "mode auto"]) {
    await runCommand(old);
    assert.match(notices.at(-1)!, /Usage/);
  }
  await runCommand("");
  assert.match(notices.at(-1)!, /Mode: manual.*Per request.*Unknown/s);
});

test("status and help never display the API key", async () => {
  await runCommand("help");
  await runCommand("status");
  assert.ok(notices.some(text => text.includes("TypeSafe key: TYPESAFE_API_KEY")));
  assert.equal(notices.some(text => text.includes("offline-test-key")), false);
});

test("status names the model the configured backend actually sends", async () => {
  await runCommand("status");
  assert.ok(notices.at(-1)?.includes("Model: jev-latest."));
});

test("login refuses to shadow an environment key", async () => {
  await runCommand("login");
  assert.ok(notices.at(-1)?.includes("takes precedence"));
  assert.equal(modelListCalls, 0);
});

test("declining automatic access leaves manual confirmation in place", async () => {
  confirmResult = false;
  await runCommand("on");
  await assert.rejects(runTool(), /declined/);
  assert.equal(networkCalls, 0);
});

test("explicit consent enables the real registered tool and returns structured results", async () => {
  confirmResult = true;
  await runCommand("on");
  const result = await runTool();
  assert.equal(result.details.answers.yes.noul, 0.9);
  assert.equal(networkCalls, 1);
  assert.ok(confirmations >= 2);
  const renderer = tool.definition.renderResult;
  assert.ok(renderer);
  const component = Reflect.apply(renderer, tool.definition, [result, { expanded: true, isPartial: false }, {}]);
  for (const width of [40, 80, 120]) {
    const lines: string[] = component.render(width);
    assert.ok(lines.every(line => visibleWidth(line) <= width));
    assert.ok(lines.join("\n").includes("P(yes)"));
  }
});

test("off stops future calls without resetting usage", async () => {
  await runCommand("off");
  await assert.rejects(runTool(), /disabled/);
  await runCommand("status");
  assert.ok(notices.at(-1)?.includes("1/20 attempts"));
  await runCommand("manual");
});

test("invalid playground JSON and cancellation do not submit data", async () => {
  editorText = '{"broken":';
  await runCommand("playground");
  assert.ok(notices.at(-1)?.includes("Invalid JSON"));
  editorText = undefined;
  await runCommand("playground");
  assert.equal(networkCalls, 1);
});

test("playground validates questions before requesting consent", async () => {
  editorText = JSON.stringify({ state: "example", questions: {} });
  const prior = confirmations;
  await runCommand("playground");
  assert.equal(confirmations, prior);
  assert.equal(networkCalls, 1);
  assert.ok(notices.at(-1)?.includes("Invalid evaluation request"));
});

test("test command requires confirmation and does not enable agent calls", async () => {
  confirmResult = false;
  await runCommand("test");
  assert.equal(networkCalls, 1);
  await assert.rejects(runTool(), /declined/);
});

test("login verifies, stores with owner-only permissions, and never echoes the key", async () => {
  delete process.env.TYPESAFE_API_KEY;
  const storedPath = join(temporary, "pi-decision", "auth.json");
  customResult = undefined;
  await runCommand("login");
  assert.ok(notices.at(-1)?.includes("cancelled"));
  assert.equal(existsSync(storedPath), false);
  customResult = "nope";
  await runCommand("login");
  assert.ok(notices.at(-1)?.includes("Invalid API key"));
  assert.equal(modelListCalls, 0);
  assert.equal(existsSync(storedPath), false);
  customResult = "ts_live_key_0123456789abcdef";
  await runCommand("login");
  assert.equal(modelListCalls, 1);
  assert.ok(notices.at(-1)?.includes("TypeSafe key verified (1 model available)"));
  assert.equal(notices.some(text => text.includes("ts_live_key")), false);
  assert.equal(statSync(storedPath).mode & 0o777, 0o600);
  await runCommand("status");
  assert.ok(notices.at(-1)?.includes("TypeSafe key: /decision login"));

  // The stored key powers the real tool after consent.
  confirmResult = true;
  await runCommand("on");
  await runTool();
  assert.equal(networkCalls, 2);
  await runCommand("logout");
  assert.equal(existsSync(storedPath), false);
  await assert.rejects(runTool(), /key/i);
  await runCommand("status");
  assert.ok(notices.at(-1)?.includes("TypeSafe key: missing"));
  process.env.TYPESAFE_API_KEY = "offline-test-key";
});

test("on persists across sessions after explicit confirmation", async () => {
  const handlers = extension.handlers.get("session_start");
  assert.ok(handlers?.length);
  await runCommand("on");

  for (const handler of handlers) await Reflect.apply(handler, extension, [{ reason: "startup" }, ctx]);
  await runScopedTool(tool, { ...ctx, hasUI: false });
  assert.equal(networkCalls, 3);
  await runCommand("status");
  assert.ok(notices.at(-1)?.includes("1/20 attempts"));
});

test("an enabled session with no key announces that judgments will fail", async () => {
  delete process.env.TYPESAFE_API_KEY;
  const handlers = extension.handlers.get("session_start") ?? [];
  const before = notices.length;
  for (const handler of handlers) await Reflect.apply(handler, extension, [{ reason: "startup" }, ctx]);
  const said = notices.slice(before).join("\n");
  assert.ok(said.includes("judgments will fail"));
  assert.ok(said.includes("TypeSafe key: missing"));
  // A key that appears later silences the next startup notice.
  process.env.TYPESAFE_API_KEY = "offline-test-key";
  const again = notices.length;
  for (const handler of handlers) await Reflect.apply(handler, extension, [{ reason: "reload" }, ctx]);
  assert.equal(notices.slice(again).some(text => text.includes("judgments will fail")), false);
});

test("a rejected key is called out once per session and shows up in status", async () => {

  const handlers = extension.handlers.get("session_start") ?? [];
  for (const handler of handlers) await Reflect.apply(handler, extension, [{ reason: "startup" }, ctx]);
  const before = notices.length;
  const offlineStub = globalThis.fetch;
  globalThis.fetch = async () => Response.json({ error: { message: "invalid key" } }, { status: 401 });
  try {
    await assert.rejects(runTool(), /HTTP 401/);
    await assert.rejects(runTool(), /HTTP 401/);
  } finally {
    globalThis.fetch = offlineStub;
  }
  // Two failed calls, one callout, and it describes the rejected key rather than claiming a dead session.
  assert.equal(notices.slice(before).filter(text => text.includes("was rejected")).length, 1);
  await runCommand("status");
  assert.ok(notices.at(-1)?.includes("was rejected"));
  assert.ok(notices.at(-1)?.includes("Today: "));
  assert.ok(notices.at(-1)?.includes("failed"));
});

test("a 403 is one refused request, never a dead key", async () => {
  clearAuthState();

  const handlers = extension.handlers.get("session_start") ?? [];
  for (const handler of handlers) await Reflect.apply(handler, extension, [{ reason: "startup" }, ctx]);
  // The key was accepted before this session met the refusal.
  await runTool();
  const before = notices.length;
  const offlineStub = globalThis.fetch;
  globalThis.fetch = async () => Response.json({ error: { message: "daily cap" } }, { status: 403 });
  try {
    await assert.rejects(runTool(), /HTTP 403/);
  } finally {
    globalThis.fetch = offlineStub;
  }
  assert.deepEqual(notices.slice(before), [], "one refused request is not a session-level degradation");
  const state = authState();
  assert.equal(state.usable, true);
  assert.equal(state.verified, true);
  assert.equal(state.lastFailure?.status, 403);
  await runCommand("status");
  assert.ok(notices.at(-1)?.includes("HTTP 403"), "status still shows the refused request");
  assert.equal(notices.at(-1)?.includes("was rejected"), false);
});

test("the registered tool admits the same near-miss aliases as the library", async () => {

  const handlers = extension.handlers.get("session_start");
  for (const handler of handlers ?? []) await Reflect.apply(handler, extension, [{ reason: "startup" }, ctx]);
  const before = networkCalls;
  const result = await Reflect.apply(tool.definition.execute, tool.definition, [
    "test-call",
    { state: "synthetic", questions: { yes: { type: "noul", instructions: "Is this synthetic?", criteria: "Is this synthetic data?" } } },
    undefined,
    undefined,
    ctx,
  ]);
  assert.equal(networkCalls, before + 1);
  assert.equal(result.details.answers.yes.noul, 0.9);
});

test("Git installation loads the declared Pi entry without dist or dev dependencies", async () => {
  const root = join(temporary, "git-install");
  await mkdir(join(root, "node_modules"), { recursive: true });
  for (const path of ["package.json", "extensions", "src"]) {
    await cp(resolve(path), join(root, path), { recursive: true });
  }
  await symlink(resolve("node_modules/@typesafe-ai"), join(root, "node_modules/@typesafe-ai"), "junction");
  const loader = new DefaultResourceLoader({
    cwd: temporary,
    agentDir: temporary,
    settingsManager: SettingsManager.inMemory(),
    noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
    additionalExtensionPaths: [root],
  });
  await loader.reload();
  const { errors, extensions } = loader.getExtensions();
  assert.deepEqual(errors, []);
  assert.equal(extensions[0]?.path, join(root, "src", "extension.ts"));
  assert.ok(extensions[0]?.commands.has("decision"));
  assert.equal(extensions[0]?.commands.has("typesafe"), false);
  assert.equal(extensions[0]?.tools.has("typesafe_evaluate"), false);
  assert.ok(extensions[0]?.tools.has("decision_evaluate"));
});

/** The extension resolves its backend once at load time, so a new PI_DECISION_BACKEND needs a fresh module instance. */
async function reloadExtension() {
  const loader = new DefaultResourceLoader({
    cwd: temporary,
    agentDir: temporary,
    settingsManager: SettingsManager.inMemory(),
    noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
    additionalExtensionPaths: [resolve("src/extension.ts")],
  });
  await loader.reload();
  const result = loader.getExtensions();
  assert.deepEqual(result.errors, [], "native Pi loader must accept the extension under a backend override");
  const loaded = result.extensions[0];
  assert.ok(loaded);
  const scopedTool = loaded.tools.get("decision_evaluate");
  const scopedCommand = loaded.commands.get("decision");
  assert.ok(scopedTool);
  assert.ok(scopedCommand);
  return { loader, command: scopedCommand, tool: scopedTool, loaded, runtime: result.runtime };
}

test("Pi sends Decision declarations and guidance only in the selected modes", async t => {
  const dir = await mkdtemp(join(temporary, "requests-"));
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  t.after(() => { process.env.PI_CODING_AGENT_DIR = previous; });
  const { loader, command, tool } = await reloadExtension();
  assert.deepEqual(tool.definition.prepareLoadout?.({} as never), { hiddenDeclarations: ["decision_evaluate"] });
  const modelRuntime = await ModelRuntime.create({ authPath: join(dir, "auth.json"), modelsPath: null });
  modelRuntime.registerProvider("fixture", {
    api: "openai-completions", baseUrl: "http://127.0.0.1:1/v1", apiKey: "synthetic-test-key",
    models: [{ id: "offline", name: "Offline", reasoning: false, input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 128000, maxTokens: 4096 }],
  });
  const model = modelRuntime.getModel("fixture", "offline");
  assert.ok(model);
  const { session } = await createAgentSession({
    cwd: dir, agentDir: dir, modelRuntime, resourceLoader: loader,
    model,
    sessionManager: SessionManager.inMemory(dir), settingsManager: SettingsManager.inMemory({ retry: { enabled: false } }),
    tools: ["read", "decision_evaluate"],
  });
  t.after(() => session.dispose());
  await session.bindExtensions({});
  const run = (args: string) => Reflect.apply(command.handler, command, [args, ctx]);
  confirmResult = true;
  await run("status");
  assert.match(notices.at(-1)!, /Mode: off/);
  await assert.rejects(runScopedTool(tool), /disabled/);
  await withFetch(async () => new Response(
    'data: {"choices":[{"index":0,"delta":{"role":"assistant","content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
    { headers: { "content-type": "text/event-stream" } },
  ), async (_urls, bodies) => {
    async function checkRequest(mode: "off" | "manual" | "on") {
      const before = bodies.length;
      await session.prompt("hello");
      assert.equal(bodies.length, before + 1, mode);
      const body = JSON.parse(bodies.at(-1)!);
      const tools = new Map<string, { description: string, parameters: { properties: object } }>(
        body.tools.map(({ function: fn }: { function: { name: string } }) => [fn.name, fn]),
      );
      assert.ok(tools.has("read"));
      const decision = tools.get("decision_evaluate");
      if (mode === "off") {
        assert.equal(decision, undefined);
        assert.doesNotMatch(bodies.at(-1)!, /decision_evaluate|bounded subjective judgments/);
      } else {
        assert.ok(decision);
        assert.match(decision.description, /one or more bounded subjective judgments/);
        assert.match(decision.description, /Give each question a named key/);
        assert.ok("questions" in decision.parameters.properties);
      }
      const messages = JSON.stringify(body.messages);
      assert.equal(messages.includes("Classify, compare, score or triage supplied evidence."), mode !== "off", mode);
      assert.equal(messages.includes("Refund now!"), mode !== "off", mode);
      assert.equal(messages.includes("bounded subjective judgment"), mode === "on", mode);
      assert.equal(messages.includes("One question is enough"), mode === "on", mode);
      assert.equal(messages.includes("Size and complexity do not matter"), mode === "on", mode);
      assert.equal(messages.includes("evidence supports"), mode === "on", mode);
      assert.equal(messages.includes("fact finding, file inspection, execution or deterministic answers"), mode === "on", mode);
      assert.equal(messages.includes("Delegate bounded judgments"), false, mode);
      assert.equal(messages.includes("classification, filtering, ranking, comparison and triage"), false, mode);
    }
    await checkRequest("off");
    const modeFile = join(dir, "pi-decision", "mode.json");
    assert.equal(existsSync(modeFile), false);
    await run("manual");
    await checkRequest("manual");
    await run("on");
    await checkRequest("on");
    session.setActiveToolsByName(["read"]);
    await checkRequest("off");
    session.setActiveToolsByName(["read", "decision_evaluate"]);
    await checkRequest("on");
    await run("off");
    await checkRequest("off");
    await run("manual");
    await checkRequest("manual");
    saveMode({ mode: "off" }); // Another session revoked access.
    await checkRequest("off");
    await run("manual");
    await writeFile(modeFile, "{");
    await checkRequest("off");
    await assert.rejects(runScopedTool(tool), /disabled/);
  });
});

test("automatic collaboration pins consent across sessions, revokes on changes and respects off", async () => {
  const saved = { ...process.env };
  const isolated = await mkdtemp(join(tmpdir(), "agent-"));
  try {
    process.env.PI_CODING_AGENT_DIR = isolated;
    process.env.AUTO_TEST_KEY = "synthetic_test_key_12345678";
    delete process.env.PI_DECISION_BACKEND;
    delete process.env.PI_DECISION_MODEL;
    delete process.env.PI_DECISION_ENABLED;
    let scoped = await reloadExtension();
    const run = (args: string) => Reflect.apply(scoped.command.handler, scoped.command, [args, ctx]);
    const restart = async () => {
      scoped = await reloadExtension();
      for (const fn of scoped.loaded.handlers.get("session_start") ?? [])
        await Reflect.apply(fn, scoped.loaded, [{ reason: "startup" }, ctx]);
    };
    const provider = { host: "https://judge.invalid", path: "/judge", protocol: "systemone",
      keyEnv: "AUTO_TEST_KEY", defaultModel: "~Case/X:free" };
    editorText = JSON.stringify(provider);
    confirmResult = true;
    await run("provider add assist");
    await run("provider use assist");
    await run("manual");
    confirmResult = false;
    await run("on");
    await assert.rejects(runScopedTool(scoped.tool), /declined/);
    confirmResult = true;
    await run("on");
    assert.match(notices.at(-1)!, /Mode: on/);
    assert.match(confirmTexts.at(-1)!, /judge.invalid.*~Case\/X:free/s);
    const file = join(isolated, "pi-decision", "mode.json");
    assert.equal(statSync(file).mode & 0o777, 0o600);
    assert.ok(!readFileSync(file, "utf8").includes(process.env.AUTO_TEST_KEY));
    await withFetch(async () => Response.json({ model: "~Case/X:free", answers: { yes: {type:"noul",noul:0.8} },
      usage:{input_tokens:5,output_tokens:1} }), async (urls, bodies) => {
      await restart();
      await run("status");
      assert.match(notices.at(-1)!, /Mode: on/);
      const prompt = scoped.loaded.handlers.get("before_agent_start")?.[0];
      assert.ok(prompt);
      scoped.runtime.getActiveTools = () => { throw new Error("host has no tool list"); };
      assert.equal(await Reflect.apply(prompt, scoped.loaded, [{ systemPrompt: "Base" }, ctx]), undefined);
      scoped.runtime.getActiveTools = () => ["decision_evaluate"];
      const key = process.env.AUTO_TEST_KEY!;
      delete process.env.AUTO_TEST_KEY;
      assert.equal(await Reflect.apply(prompt, scoped.loaded, [{ systemPrompt: "Base" }, ctx]), undefined);
      process.env.AUTO_TEST_KEY = key;
      const guidance = await Reflect.apply(prompt, scoped.loaded, [{ systemPrompt: "Base" }, ctx]);
      assert.ok(guidance && typeof guidance === "object" && "systemPrompt" in guidance && typeof guidance.systemPrompt === "string");
      assert.ok(guidance.systemPrompt.length - "Base".length <= 450, 'Automatic guidance length: ' + (guidance.systemPrompt.length - 4));
      assert.match(guidance.systemPrompt, /^Base.*bounded subjective judgment.*One question is enough.*continue and report it/s);
      assert.match(guidance.systemPrompt, /decision_evaluate.*noul.*choice.*score/s);
      assert.match(guidance.systemPrompt, /32 questions.*64 KiB/);
      assert.doesNotMatch(guidance.systemPrompt, /TypeSafe|Jev|opt-in/);
      scoped.runtime.getActiveTools = () => [];
      assert.equal(await Reflect.apply(prompt, scoped.loaded, [{ systemPrompt: "Base" }, ctx]), undefined);
      assert.equal(urls.length, 0);
      assert.equal((await runScopedTool(scoped.tool)).details.answers.yes.noul, 0.8);
      await withFetch(async () => new Response("down", { status: 503 }), async (failed) => {
        await restart();
        await assert.rejects(runScopedTool(scoped.tool), /503/);
        assert.deepEqual(failed, ["https://judge.invalid/judge"]);
      });
      const other = await reloadExtension();
      await Reflect.apply(other.command.handler, other.command, ["off", ctx]);
      await assert.rejects(runScopedTool(scoped.tool), /disabled/);
      await run("on");
      assert.equal(JSON.parse(bodies[0]!).model, "~Case/X:free");
      process.env.PI_DECISION_MODEL = "paid";
      await restart();
      await assert.rejects(runScopedTool(scoped.tool), /disabled/);
      delete process.env.PI_DECISION_MODEL;
      await run("provider use assist");
      await run("on");
      await writeFile(join(isolated, "pi-decision", "providers.json"),
        JSON.stringify({ providers: { assist: { ...provider, host: "https://changed.invalid" } } }));
      await restart();
      await assert.rejects(runScopedTool(scoped.tool), /disabled/);
      const promptWhileDenied = scoped.loaded.handlers.get("before_agent_start")?.[0];
      assert.ok(promptWhileDenied);
      assert.equal(await Reflect.apply(promptWhileDenied, scoped.loaded, [{ systemPrompt: "Base" }, ctx]), undefined);
      await run("provider use assist");
      await run("on");
      await run("model use other");
      await restart();
      await run("");
      assert.match(notices.at(-1)!, /Mode: manual.*other/s);
      await assert.rejects(runScopedTool(scoped.tool, { ...ctx, hasUI: false }), /interactive/);
      let active = ["read", "decision_evaluate", "custom"];
      scoped.runtime.getActiveTools = () => active;
      scoped.runtime.setActiveTools = names => { active = names; };
      await run("off");
      assert.deepEqual(active, ["read", "decision_evaluate", "custom"]);
      assert.deepEqual(scoped.tool.definition.prepareLoadout?.({} as never), { hiddenDeclarations: ["decision_evaluate"] });
      const offPrompt = scoped.loaded.handlers.get("before_agent_start")?.[0];
      assert.ok(offPrompt);
      assert.equal(await Reflect.apply(offPrompt, scoped.loaded, [{ systemPrompt: "Base" }, ctx]), undefined);
      await run("manual");
      assert.deepEqual(active.sort(), ["custom", "decision_evaluate", "read"]);
      assert.equal(scoped.tool.definition.prepareLoadout?.({} as never), undefined);
      const promptInManual = scoped.loaded.handlers.get("before_agent_start")?.[0];
      assert.ok(promptInManual);
      assert.equal(await Reflect.apply(promptInManual, scoped.loaded, [{ systemPrompt: "Base" }, ctx]), undefined);
      await run("off");
      active = ["read", "write"];
      await run("manual");
      assert.deepEqual(active, ["read", "write"], "a newer host filter wins");
      active = ["read"];
      await run("off");
      await run("manual");
      assert.deepEqual(active, ["read"]);
      await run("off");
      await run("model local status");
      assert.match(notices.at(-1)!, /Daemon: not queried/);
      await run("model use stay-off");

      process.env.PI_DECISION_ENABLED = "1";
      await restart();
      await run("status");
      assert.match(notices.at(-1)!, /Mode: off.*stay-off/s);
      for (const action of ["test", "login", "model list", "playground", "model local download"]) await run(action);

      await assert.rejects(runScopedTool(scoped.tool), /disabled/);
      await writeFile(file, "{");
      await restart();
      await assert.rejects(runScopedTool(scoped.tool), /disabled/);
      await run("manual");
      await run("status");
      assert.match(notices.at(-1)!, /Mode: manual/);
      assert.deepEqual(urls, ["https://judge.invalid/judge"]);
    });
  } finally {
    delete process.env.AUTO_TEST_KEY;
    delete process.env.PI_DECISION_ENABLED;
    Object.assign(process.env, saved);
    confirmResult = true;
    editorText = undefined;
    await rm(isolated, { recursive: true, force: true });
  }
});

test("operator adds, logs in, tests and enables an unregistered provider in the native Pi loader", async () => {
  const previousDir = process.env.PI_CODING_AGENT_DIR;
  const isolated = await mkdtemp(join(tmpdir(), "agent-"));
  process.env.PI_CODING_AGENT_DIR = isolated;
  const scoped = await reloadExtension();
  const run = (args: string) => Reflect.apply(scoped.command.handler, scoped.command, [args, ctx]);
  editorText = JSON.stringify({host:"https://custom.invalid",path:"/judge",protocol:"systemone",keyEnv:"TEAM_JUDGE_KEY",
    modelsPath:"/models", models:{"~Team/X:free":{stateFormat:"trajectory"}}});
  customResult = "synthetic_team_test_12345678";
  confirmResult = true;
  try {
    await run("provider add demo");
    const complete = async (prefix: string) => await scoped.command.getArgumentCompletions?.(prefix) ?? [];
    const top = await complete("");
    assert.equal(top.length, 11);
    assert.ok(top.every(item => item.description));
    assert.deepEqual((await complete("provider use demo ")).map(item => item.value), ["provider use demo ~Team/X:free"]);
    await run("provider use demo ~Team/X:free");
    await run("manual");
    assert.deepEqual((await complete("model ")).map(item => item.label), ["list", "use", "local"]);
    assert.deepEqual((await complete("model use ~T")).map(item => item.value), ["model use ~Team/X:free"]);
    await run("status");
    const summary = notices.at(-1)!;
    assert.match(summary, /Endpoint: https:\/\/custom\.invalid\/judge/);
    assert.equal(summary.split("custom.invalid").length - 1, 1);
    assert.doesNotMatch(summary, /Warden-S1|PI_DECISION_MODEL/);
    assert.match(summary, /\nModel: ~Team\/X:free/);
    await withFetch(async (_,init) => {
      const body = JSON.parse(String(init?.body));
      const answers = Object.fromEntries(Object.entries(body.questions as Record<string,{type:string}>).map(([id,q])=>[id,
        q.type==="choice" ? {type:"choice",choice:"billing",confidence:1,probabilities:{billing:1,technical:0,other:0}} :
        q.type==="score" ? {type:"score",score:0,legend:body.questions[id].criteria,confidence:1,probabilities:{0:1,1:0,2:0}} :
        {type:"noul",noul:0.8}]));
      return Response.json({model:body.model,answers,usage:{input_tokens:5,output_tokens:1}});
    }, async (urls,bodies) => {
      await run("login demo");
      assert.match(notices.at(-1)!, /verified/);
      await run("test");
      await run("status");
      assert.match(notices.at(-1)!, /1 successful/);
      await run("on");
      assert.equal((await runScopedTool(scoped.tool)).details.answers.yes.noul,0.8);
      await run("model use Unlisted");
      const before = confirmations;
      confirmResult = false;
      await assert.rejects(runScopedTool(scoped.tool), /declined/);
      assert.equal(confirmations, before + 1);
      confirmResult = true;
      const switchDuringConfirmation = { ...ui, confirm: async () => {
        await run("provider use typesafe");
        return true;
      } };
      await Reflect.apply(scoped.command.handler, scoped.command, ["model list", { ...ctx, ui: switchDuringConfirmation }]);
      await run("provider use demo ~Team/X:free");
      assert.deepEqual(urls, Array(3).fill("https://custom.invalid/judge"));
      for(const raw of bodies) {
        const body = JSON.parse(raw);
        assert.equal(body.model,"~Team/X:free");
        assert.equal(body.state[0].role,"user");
      }
    });
  } finally {
    await run("logout");
    assert.equal(existsSync(join(isolated, "pi-decision", "auth.json")), false);
    if (previousDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousDir;
    await rm(isolated, { recursive: true, force: true });
    editorText = customResult = undefined;
  }
});

/** Run a call on a reloaded instance's own tool, which has its own resolved backend. */
const runScopedTool = (scopedTool: RegisteredTool, context = ctx) => Reflect.apply(scopedTool.definition.execute, scopedTool.definition, [
  "test-call", { state: "synthetic", questions: { yes: { type: "noul", instructions: "Is this synthetic?" } } }, undefined, undefined, context,

]);

/** Stub fetch, recording request URLs and bodies, and always restore the file's own counter-stub afterwards. */
async function withFetch(
  replacement: (input: unknown, init?: { body?: unknown }) => Promise<Response>,
  body: (requests: string[], bodies: string[]) => Promise<void>,
): Promise<void> {
  const previous = globalThis.fetch;
  const requests: string[] = [];
  const bodies: string[] = [];
  globalThis.fetch = async (input, init) => {
    requests.push(String(input));
    bodies.push(String(init?.body ?? ""));
    return replacement(input, init as { body?: unknown } | undefined);
  };
  try {
    await body(requests, bodies);
  } finally {
    globalThis.fetch = previous;
  }
}

async function isolateMode(t: import("node:test").TestContext) {
  const previous = process.env.PI_CODING_AGENT_DIR!;
  process.env.PI_CODING_AGENT_DIR = await mkdtemp(join(temporary, "mode-"));
  saveMode({ mode: "manual" });
  t.after(() => { process.env.PI_CODING_AGENT_DIR = previous; });
}

test("invalid arguments never change grants, selections or credentials", async t => {
  await isolateMode(t);
  const { command } = await reloadExtension();
  const run = (args: string) => Reflect.apply(command.handler, command, [args, ctx]);
  storeApiKey("synthetic_test_fixture_only");
  confirmResult = true;
  await run("on");
  const dir = join(process.env.PI_CODING_AGENT_DIR!, "pi-decision");
  const snapshot = () => ["mode.json", "auth.json"].map(name => readFileSync(join(dir, name), "utf8"));
  const before = snapshot();
  assert.equal(JSON.parse(before[0]!).mode, "on");
  const prompts = confirmations;
  for (const args of ["models", "providers", "setup", "model One", "model download", "model status", "logout typesafe extra", "model use", "model use One Extra", "provider use typesafe One Extra",
    "provider add alias extra", "login typesafe extra", "test extra", "playground extra", "status extra", "off extra"]) {
    await run(args);
    assert.match(notices.at(-1)!, /Usage:/, args);
    assert.deepEqual(snapshot(), before, args);
  }
  assert.equal(confirmations, prompts);
});

test("stale logout revokes the latest grant for the same provider and keeps its selection", async t => {
  await isolateMode(t);
  const stale = await reloadExtension();
  const current = await reloadExtension();
  for (const args of ["model use newer", "on"]) await Reflect.apply(current.command.handler, current.command, [args, ctx]);
  const file = join(process.env.PI_CODING_AGENT_DIR!, "pi-decision", "mode.json");
  assert.equal(JSON.parse(readFileSync(file, "utf8")).mode, "on");
  await Reflect.apply(stale.command.handler, stale.command, ["logout", ctx]);
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), { mode: "manual", provider: "typesafe", model: "newer" });
  await assert.rejects(runScopedTool(current.tool, { ...ctx, hasUI: false }), /disabled/);
});

test("manual review covers one request; revoking during a prompt stops sends and login verification", async t => {
  await isolateMode(t);
  const scoped = await reloadExtension();
  const run = (args: string, context = ctx) => Reflect.apply(scoped.command.handler, scoped.command, [args, context]);
  let selected = "Review input";
  let reviewed = "";
  const controls = {
    ...ui,
    select: async () => selected,
    editor: async (_title?: string, value?: string) => { reviewed = value ?? ""; return undefined; },
  };
  const interactive = { ...ctx, ui: controls };
  const count = networkCalls;
  await runScopedTool(scoped.tool, interactive);
  assert.equal(JSON.parse(reviewed).state, "synthetic");
  selected = "Cancel";
  await assert.rejects(runScopedTool(scoped.tool, interactive), /declined/);
  controls.select = async () => { await run("off"); return "Allow once"; };
  await assert.rejects(runScopedTool(scoped.tool, interactive), /disabled/);
  await run("manual");
  await run("test", { ...ctx, ui: { ...ui, confirm: async () => { await run("off"); return true; } } });
  assert.equal(networkCalls, count + 1);
  const lists = modelListCalls;
  const key = process.env.TYPESAFE_API_KEY!;
  delete process.env.TYPESAFE_API_KEY;
  try {
    await run("manual");
    await run("login", { ...ctx, ui: { ...ui, custom: async () => { await run("off"); return key; } } });
    for (const args of ["model", "model list", "provider", "provider list"]) {
      await run(args);
      assert.ok(notices.at(-1)?.includes(args.startsWith("model") ? "jev-latest" : "typesafe"));
    }
    assert.equal(modelListCalls, lists);
    assert.equal(networkCalls, count + 1);
    assert.equal(existsSync(join(process.env.PI_CODING_AGENT_DIR!, "pi-decision", "auth.json")), false);
  } finally {
    process.env.TYPESAFE_API_KEY = key;
  }
});

test("PI_DECISION_BACKEND routes the tool to another host and names it in status", async t => {
  await isolateMode(t);
  process.env.PI_DECISION_BACKEND = "openrouter";

  process.env.OPENROUTER_API_KEY = "or_fake_key_0123456789abcdef";
  try {
    const scoped = await reloadExtension();
    await Reflect.apply(scoped.command.handler, scoped.command, ["status", ctx]);
    const line = notices.at(-1) ?? "";
    assert.ok(line.includes("Endpoint: https://openrouter.ai"), line);
    assert.ok(line.includes("Model: typesafe/jev-1.13."), line);
    assert.ok(line.includes("OpenRouter key: OPENROUTER_API_KEY"), line);
    assert.equal(line.includes("api.typesafe.ai and may incur charges"), false, "the consent line names the host actually used");
    await withFetch(async () => Response.json({ model: "typesafe/jev-1.13", answers: { yes: { type: "noul", noul: 0.9 } }, usage: { input_tokens: 7, output_tokens: 0 } }), async requests => {
      await runScopedTool(scoped.tool);
      assert.ok(requests.some(url => url.includes("openrouter.ai")), requests.join("\n"));
      assert.equal(requests.some(url => url.includes("api.typesafe.ai")), false, requests.join("\n"));
    });
  } finally {
    globalThis.fetch = originalFetch;
    delete process.env.PI_DECISION_BACKEND;
    delete process.env.OPENROUTER_API_KEY;
  }
});

test("the consent dialog, the status line, and the request body name the same model", async t => {
  await isolateMode(t);
  process.env.PI_DECISION_BACKEND = "openrouter";
  process.env.PI_DECISION_MODEL = "jev-1.14";

  process.env.OPENROUTER_API_KEY = "or_fake_key_0123456789abcdef";
  try {
    const scoped = await reloadExtension();
    await withFetch(async () => Response.json({ model: "typesafe/jev-1.14", answers: { yes: { type: "noul", noul: 0.9 } }, usage: { input_tokens: 7, output_tokens: 0 } }), async (_requests, bodies) => {
      await runScopedTool(scoped.tool);
      const sent = JSON.parse(bodies.at(-1) ?? "{}").model;
      assert.equal(sent, "typesafe/jev-1.14");
      const before = confirmations;
      await Reflect.apply(scoped.command.handler, scoped.command, ["on", ctx]);
      assert.equal(confirmations, before + 1);
      const dialog = confirmTexts.at(-1) ?? "";
      assert.ok(dialog.includes(`as model ${JSON.stringify(sent)}`), dialog);
      await Reflect.apply(scoped.command.handler, scoped.command, ["status", ctx]);
      const line = notices.at(-1) ?? "";
      assert.ok(line.includes("Model: " + sent + "."), line);
      assert.equal(line.split(sent).length - 1, 1, `status names the sent model once: ${line}`);
      assert.equal(line.includes("  "), false, line);
    });
  } finally {
    globalThis.fetch = originalFetch;
    delete process.env.PI_DECISION_BACKEND;
    delete process.env.PI_DECISION_MODEL;
    delete process.env.OPENROUTER_API_KEY;
  }
});

/** main's consent sentence: the override must leave it byte-identical, and a model override must be named in it. */
const fixedConsent = "Submitted state and questions will be sent to api.typesafe.ai and may incur charges. Do not include secrets. The extension does not collect files or conversation history. Results are model judgments, not proof or authorization.";

test("a model override is named in the consent dialog, and the unset dialog is unchanged", async t => {
  await isolateMode(t);
  const unset = await reloadExtension();
  await Reflect.apply(unset.command.handler, unset.command, ["on", ctx]);
  assert.ok(confirmTexts.at(-1)?.includes(fixedConsent));
  saveMode({ mode: "manual" });
  process.env.PI_DECISION_MODEL = "jev-1.14";
  try {
    const scoped = await reloadExtension();
    await withFetch(async () => Response.json({ model: "jev-1.14", answers: { yes: { type: "noul", noul: 0.9 } }, usage: { input_tokens: 7, output_tokens: 0 } }), async (_requests, bodies) => {
      await runScopedTool(scoped.tool);
      const sent = JSON.parse(bodies.at(-1) ?? "{}").model;
      assert.equal(sent, "jev-1.14");
      await Reflect.apply(scoped.command.handler, scoped.command, ["on", ctx]);
      const dialog = confirmTexts.at(-1) ?? "";
      assert.ok(dialog.includes("api.typesafe.ai"), dialog);
      assert.ok(dialog.includes(`as model ${JSON.stringify(sent)}`), dialog);
    });
  } finally {
    globalThis.fetch = originalFetch;
    delete process.env.PI_DECISION_MODEL;
  }
});

test("status names the model once, with single spaces, and claims none for an invalid backend name", async t => {
  await isolateMode(t);
  const unset = await reloadExtension();
  await Reflect.apply(unset.command.handler, unset.command, ["status", ctx]);
  const line = notices.at(-1) ?? "";
  assert.ok(line.includes("Model: jev-latest."), line);
  assert.equal(line.split("jev-latest").length - 1, 1, line);
  assert.equal(line.includes("  "), false, line);
  process.env.PI_DECISION_BACKEND = "open-router";
  try {
    const bad = await reloadExtension();
    await Reflect.apply(bad.command.handler, bad.command, ["status", ctx]);
    const badLine = notices.at(-1) ?? "";
    assert.ok(badLine.includes("PI_DECISION_BACKEND is invalid"), badLine);
    assert.equal(badLine.includes("Model:"), false, badLine);
    assert.equal(badLine.split("jev-latest").length - 1, 0, badLine);
    assert.equal(badLine.includes("  "), false, badLine);
  } finally {
    delete process.env.PI_DECISION_BACKEND;
  }
});

test("an invalid PI_DECISION_BACKEND fails loudly instead of sending judgments", async () => {
  process.env.PI_DECISION_BACKEND = "open-router";

  try {
    const scoped = await reloadExtension();
    await Reflect.apply(scoped.command.handler, scoped.command, ["status", ctx]);
    const line = notices.at(-1) ?? "";
    assert.ok(line.includes("PI_DECISION_BACKEND is invalid"), line);
    assert.ok(line.includes('Unknown decision provider "open-router"'), line);
    await withFetch(async () => { throw new Error("an unusable backend name must never reach the API"); }, async requests => {
      await assert.rejects(runScopedTool(scoped.tool), /Unknown decision provider/);
      assert.deepEqual(requests, [], "nothing is submitted with an unusable backend name");
    });
  } finally {
    globalThis.fetch = originalFetch;
    delete process.env.PI_DECISION_BACKEND;
  }
});

test("an inherited property name is refused, and the extension still loads its tool and command", async () => {
  for (const name of ["toString", "constructor", "__proto__", "hasOwnProperty"]) {
    process.env.PI_DECISION_BACKEND = name;
    try {
      const scoped = await reloadExtension();
      await Reflect.apply(scoped.command.handler, scoped.command, ["status", ctx]);
      const line = notices.at(-1) ?? "";
      assert.ok(line.includes("PI_DECISION_BACKEND is invalid"), `${name}: ${line}`);
      assert.ok(line.includes(`Unknown decision provider "${name}"`), `${name}: ${line}`);
      await assert.rejects(runScopedTool(scoped.tool), /Unknown decision provider/);
    } finally {
      delete process.env.PI_DECISION_BACKEND;
    }
  }
});

test("on a named backend the environment variable wins over the store, and logout still removes the stored key", async () => {
  process.env.PI_DECISION_BACKEND = "openrouter";
  process.env.OPENROUTER_API_KEY = "or_fake_key_0123456789abcdef";
  storeApiKey("sk-or-0123456789abcdef", "openrouter");
  try {
    const scoped = await reloadExtension();
    const run = (args: string) => Reflect.apply(scoped.command.handler, scoped.command, [args, ctx]);
    // The stub throws, so reaching the network here would fail the test instead of only changing a count.
    await withFetch(async () => { throw new Error("no request may be made while the variable wins"); }, async () => {
      await run("login openrouter");
      assert.ok(notices.at(-1)?.includes("OPENROUTER_API_KEY is set in the environment and takes precedence"), `login: ${notices.at(-1)}`);
      await run("status");
      assert.ok(notices.at(-1)?.includes("OPENROUTER_API_KEY"), `status names the winning source: ${notices.at(-1)}`);
      await run("logout");
      assert.ok(notices.at(-1)?.includes("OPENROUTER_API_KEY is still set in the environment"), `logout: ${notices.at(-1)}`);
    });
    assert.equal(existsSync(join(temporary, "pi-decision", "auth.json")), false, "logout removes the stored key the variable shadows");
  } finally {
    delete process.env.PI_DECISION_BACKEND;
    delete process.env.OPENROUTER_API_KEY;
    clearStoredApiKey();
  }
});

test("login and logout act on the session's own backend and leave another backend's key in place", async t => {
  await isolateMode(t);
  const savedEnvKey = process.env.TYPESAFE_API_KEY;
  delete process.env.TYPESAFE_API_KEY;
  delete process.env.OPENROUTER_API_KEY;
  process.env.PI_DECISION_BACKEND = "openrouter";
  const storedPath = join(process.env.PI_CODING_AGENT_DIR!, "pi-decision", "auth.json");
  const storedKeys = () => (existsSync(storedPath) ? Object.keys(JSON.parse(readFileSync(storedPath, "utf8")).keys).sort() : []);
  try {
    const scoped = await reloadExtension();
    const run = (args: string) => Reflect.apply(scoped.command.handler, scoped.command, [args, ctx]);
    await withFetch(
      async input => String(input).endsWith("/v1/models")
        ? Response.json({ models: [{ name: "jev-latest", description: "", release_date: "2026-01-01" }], data: [{ id: "typesafe/jev-latest" }] })
        : Response.json({ model: "jev-test", answers: { key: { type: "noul", noul: 0.9 } }, usage: { input_tokens: 12, output_tokens: 0 } }),
      async (requests, bodies) => {
        customResult = "ts_live_key_0123456789abcdef";
        await run("login typesafe");
        assert.deepEqual(storedKeys(), ["typesafe"]);
        assert.ok(requests.at(-1)?.endsWith("/v1/models"), `TypeSafe is proved with its model list: ${requests.at(-1)}`);

        // No backend named: the session's own backend, proved with one judge request on its own host.
        customResult = "sk-or-0123456789abcdef";
        const before = requests.length;
        await run("login");
        const sent = requests.slice(before);
        assert.equal(sent.length, 1, `a public model list cannot prove a key, so one request does: ${sent.join(", ")}`);
        assert.ok(sent[0]?.startsWith("https://openrouter.ai/"), `the request goes to OpenRouter: ${sent[0]}`);
        assert.ok(bodies.at(-1)?.includes('"typesafe/jev'), `the request names the mapped model: ${bodies.at(-1)}`);
        assert.ok(notices.at(-1)?.includes("OpenRouter key verified with one request"), `login: ${notices.at(-1)}`);
        assert.deepEqual(storedKeys(), ["openrouter", "typesafe"]);

        await run("logout");
        assert.deepEqual(storedKeys(), ["typesafe"], "logging out one backend leaves the other's key");
        customResult = "sk-or-fedcba9876543210";
        await run("login");
        assert.deepEqual(storedKeys(), ["openrouter", "typesafe"], "login works again after a logout");
        await run("status");
        assert.ok(notices.at(-1)?.includes("/decision login"), `status reads the stored OpenRouter key: ${notices.at(-1)}`);
      },
    );
  } finally {
    if (savedEnvKey === undefined) delete process.env.TYPESAFE_API_KEY; else process.env.TYPESAFE_API_KEY = savedEnvKey;
    delete process.env.PI_DECISION_BACKEND;
    delete process.env.OPENROUTER_API_KEY;
    clearStoredApiKey();
  }
});

test("an invalid backend name declines login and logout without touching the stored key", async () => {
  const savedEnvKey = process.env.TYPESAFE_API_KEY;
  delete process.env.TYPESAFE_API_KEY;
  const storedPath = join(temporary, "pi-decision", "auth.json");
  storeApiKey("ts_live_key_0123456789abcdef");
  process.env.PI_DECISION_BACKEND = "toString";
  try {
    const scoped = await reloadExtension();
    // The login prompt is the only path to ctx.ui.custom, so counting its calls proves login did not ask.
    let prompts = 0;
    const prompt = ui.custom;
    ui.custom = async () => { prompts++; return undefined; };
    const before = confirmations;
    await Reflect.apply(scoped.command.handler, scoped.command, ["login", ctx]);
    ui.custom = prompt;
    assert.ok((notices.at(-1) ?? "").includes("Unknown decision provider"), notices.at(-1) ?? "");
    assert.equal(prompts, 0, "login must not prompt for a key no backend can use");
    assert.equal(confirmations, before);
    await Reflect.apply(scoped.command.handler, scoped.command, ["logout", ctx]);
    assert.ok((notices.at(-1) ?? "").includes("Unknown decision provider"), notices.at(-1) ?? "");
    assert.ok(existsSync(storedPath), "logout must not delete the stored key when no backend can use it");
  } finally {
    delete process.env.PI_DECISION_BACKEND;
    if (savedEnvKey === undefined) delete process.env.TYPESAFE_API_KEY; else process.env.TYPESAFE_API_KEY = savedEnvKey;
    clearStoredApiKey();
  }
});

test("an unreported token count is named in the result, not printed as null", async () => {
  await withFetch(async () => Response.json({ model: "jev-test", answers: { yes: { type: "noul", noul: 0.9 } }, usage: { input_tokens: null, output_tokens: null } }), async () => {
    confirmResult = true;

    const result = await runTool();
    const renderer = tool.definition.renderResult;
    assert.ok(renderer);
    const component = Reflect.apply(renderer, tool.definition, [result, { expanded: true, isPartial: false }, {}]);
    const text = (component.render(80) as string[]).join("\n");
    assert.ok(text.includes("not reported input / not reported output tokens"), text);
    assert.equal(text.includes("null"), false, text);
  });
});

test("invalid PI_DECISION_BACKEND declines on, test, and playground without defaulting to api.typesafe.ai", async () => {
  const savedEnvKey = process.env.TYPESAFE_API_KEY;
  process.env.TYPESAFE_API_KEY = "offline-test-key";
  process.env.PI_DECISION_BACKEND = "open-router";
  try {
    const scoped = await reloadExtension();
    const run = (args: string) => Reflect.apply(scoped.command.handler, scoped.command, [args, ctx]);
    let prompts = 0;
    let edits = 0;
    const savedCustom = ui.custom;
    const savedEditor = ui.editor;
    ui.custom = async () => { prompts++; return undefined; };
    ui.editor = async () => { edits++; return undefined; };
    try {
      await withFetch(async () => { throw new Error("invalid backend must never send a request"); }, async requests => {
        const beforeConfirms = confirmations;
        for (const action of ["on", "test", "playground"] as const) {
          await run(action);
          const message = notices.at(-1) ?? "";
          assert.ok(message.includes("PI_DECISION_BACKEND"), `${action}: ${message}`);
          assert.ok(message.includes('Unknown decision provider "open-router"'), `${action}: ${message}`);
          assert.equal(message.includes("api.typesafe.ai"), false, `${action}: ${message}`);
        }
        assert.equal(confirmations, beforeConfirms, "must never show api.typesafe.ai consent dialog");
        assert.equal(prompts, 0, "must never prompt for a key on an invalid backend");
        assert.equal(edits, 0, "must never open playground editor on an invalid backend");
        assert.deepEqual(requests, [], "must never contact any host");
      });
    } finally {
      ui.custom = savedCustom;
      ui.editor = savedEditor;
    }
  } finally {
    delete process.env.PI_DECISION_BACKEND;
    if (savedEnvKey === undefined) delete process.env.TYPESAFE_API_KEY; else process.env.TYPESAFE_API_KEY = savedEnvKey;
  }
});

test("CalloutState resets on recovery (successful evaluate or active login) and calls out a second 401 degradation", async () => {
  const savedEnvKey = process.env.TYPESAFE_API_KEY;

  process.env.TYPESAFE_API_KEY = "offline-test-key";
  const handlers = extension.handlers.get("session_start") ?? [];
  for (const handler of handlers) await Reflect.apply(handler, extension, [{ reason: "startup" }, ctx]);

  // Path 1: 401 -> 200 recovery -> second 401 in the same session.
  const beforeSuccessRecovery = notices.length;
  let mode: "401" | "200" = "401";
  const offlineStub = globalThis.fetch;
  globalThis.fetch = async (input) => {
    if (String(input).endsWith("/v1/models")) {
      return Response.json({ models: [{ name: "jev-latest", description: "", release_date: "2026-01-01" }] });
    }
    if (mode === "401") return Response.json({ error: { message: "invalid key" } }, { status: 401 });
    return Response.json({ model: "jev-test", answers: { yes: { type: "noul", noul: 0.9 } }, usage: { input_tokens: 12, output_tokens: 0 } });
  };
  try {
    await assert.rejects(runTool(), /HTTP 401/);
    await assert.rejects(runTool(), /HTTP 401/);
    assert.equal(notices.slice(beforeSuccessRecovery).filter(text => text.includes("was rejected")).length, 1);

    mode = "200";
    await runTool();

    mode = "401";
    await assert.rejects(runTool(), /HTTP 401/);
    assert.equal(notices.slice(beforeSuccessRecovery).filter(text => text.includes("was rejected")).length, 2, "second degradation after 200 recovery must call out again");

    // Path 2: recovery via active /decision login -> second 401 calls out again.
    delete process.env.TYPESAFE_API_KEY;
    customResult = "ts_live_key_0123456789abcdef";
    await runCommand("login");
    assert.ok(notices.at(-1)?.includes("TypeSafe key verified"));

    const beforeLoginRecovery = notices.length;
    await assert.rejects(runTool(), /HTTP 401/);
    assert.equal(notices.slice(beforeLoginRecovery).filter(text => text.includes("was rejected")).length, 1, "degradation after active login recovery must call out again");
  } finally {
    globalThis.fetch = offlineStub;
    clearStoredApiKey();
    if (savedEnvKey === undefined) delete process.env.TYPESAFE_API_KEY; else process.env.TYPESAFE_API_KEY = savedEnvKey;
  }
});

test("logging out a non-active backend leaves the active backend auth-state.json and session untouched", async () => {
  const savedEnvKey = process.env.TYPESAFE_API_KEY;
  delete process.env.TYPESAFE_API_KEY;
  clearAuthState();
  clearStoredApiKey();
  storeApiKey("ts_live_key_0123456789abcdef", "typesafe");
  storeApiKey("sk-or-0123456789abcdef", "openrouter");

  const handlers = extension.handlers.get("session_start") ?? [];
  for (const handler of handlers) await Reflect.apply(handler, extension, [{ reason: "startup" }, ctx]);
  try {
    await withFetch(async () => Response.json({ model: "jev-test", answers: { yes: { type: "noul", noul: 0.9 } }, usage: { input_tokens: 12, output_tokens: 0 } }), async () => {
      await runTool();
      assert.equal(existsSync(authStatePath()), true, "active backend wrote auth-state.json");
      assert.equal(authState({ backend: "typesafe" }).verified, true);
      const beforeAuthFile = readFileSync(authStatePath(), "utf8");

      await runCommand("logout openrouter");
      assert.equal(existsSync(authStatePath()), true, "logging out openrouter must not delete active TypeSafe auth-state.json");
      assert.equal(readFileSync(authStatePath(), "utf8"), beforeAuthFile);
      assert.equal(authState({ backend: "typesafe" }).verified, true);
      await runCommand("status");
      assert.ok(notices.at(-1)?.includes("Decision: enabled."), notices.at(-1));
      assert.ok(notices.at(-1)?.includes("1/20 attempts"), notices.at(-1));
    });
  } finally {
    clearStoredApiKey();
    clearAuthState();
    if (savedEnvKey === undefined) delete process.env.TYPESAFE_API_KEY; else process.env.TYPESAFE_API_KEY = savedEnvKey;
  }
});

test("status surfaces an exhausted session attempt cap", async () => {

  process.env.TYPESAFE_API_KEY = "offline-test-key";
  const scoped = await reloadExtension();
  const runScoped = (args: string) => Reflect.apply(scoped.command.handler, scoped.command, [args, ctx]);
  const offlineStub = globalThis.fetch;
  globalThis.fetch = async () => Response.json({ model: "jev-test", answers: { yes: { type: "noul", noul: 0.9 } }, usage: { input_tokens: 5, output_tokens: 0 } });
  try {
    for (let i = 0; i < 20; i++) await runScopedTool(scoped.tool);
    await runScoped("status");
    const statusLine = notices.at(-1) ?? "";
    assert.ok(statusLine.includes("20/20 attempts"), statusLine);
    assert.ok(statusLine.includes("Session cap reached: 20/20"), statusLine);
    assert.ok(statusLine.includes("TypeSafe key: TYPESAFE_API_KEY"), statusLine);
  } finally {
    globalThis.fetch = offlineStub;
  }
});

test("SessionRoute, access, CalloutState, and SessionReadiness transition tables are closed", () => {
  const routeCases: Array<{ env: NodeJS.ProcessEnv; status: "valid" | "invalid"; backend?: string; sentModel?: string; namesModel?: boolean }> = [
    { env: {}, status: "valid", backend: "typesafe", sentModel: "jev-latest", namesModel: false },
    { env: { PI_TYPESAFE_BACKEND: "openrouter", PI_TYPESAFE_MODEL: "legacy" }, status: "valid", backend: "typesafe", sentModel: "jev-latest", namesModel: false },
    { env: { PI_DECISION_MODEL: "jev-1.14" }, status: "valid", backend: "typesafe", sentModel: "jev-1.14", namesModel: true },
    { env: { PI_DECISION_BACKEND: "openrouter" }, status: "valid", backend: "openrouter", sentModel: "typesafe/jev-1.13", namesModel: true },
    { env: { PI_DECISION_BACKEND: "openrouter", PI_DECISION_MODEL: "jev-latest" }, status: "valid", backend: "openrouter", sentModel: "~typesafe/jev-latest", namesModel: true },
    { env: { PI_DECISION_BACKEND: "warden-s1" }, status: "valid", backend: "warden-s1", sentModel: "warden-s1-752m", namesModel: true },
    { env: { PI_DECISION_BACKEND: "open-router" }, status: "invalid" },
    { env: { PI_DECISION_BACKEND: "toString" }, status: "invalid" },
  ];
  for (const row of routeCases) {
    const route = resolveSessionRoute(row.env);
    assert.equal(route.status, row.status);
    if (route.status === "valid") {
      assert.equal(route.backend, row.backend);
      assert.equal(route.sentModel, row.sentModel);
      assert.equal(route.consent.namesModel, row.namesModel);
    } else {
      assert.equal("backend" in route, false);
      assert.ok(route.error.includes("Unknown decision provider"));
    }
  }

  const calloutCases: Array<{ state: CalloutState; event: CalloutEvent; next: CalloutState; emit: boolean }> = [
    { state: { status: "healthy" }, event: { type: "degrade", key: "run:http:401" }, next: { status: "degraded", key: "run:http:401" }, emit: true },
    { state: { status: "degraded", key: "run:http:401" }, event: { type: "degrade", key: "run:http:401" }, next: { status: "degraded", key: "run:http:401" }, emit: false },
    { state: { status: "degraded", key: "run:http:401" }, event: { type: "degrade", key: "run:configuration" }, next: { status: "degraded", key: "run:configuration" }, emit: true },
    { state: { status: "degraded", key: "run:http:401" }, event: { type: "session_start" }, next: { status: "healthy" }, emit: false },
    { state: { status: "degraded", key: "run:http:401" }, event: { type: "login_succeeded" }, next: { status: "healthy" }, emit: false },
    { state: { status: "degraded", key: "run:http:401" }, event: { type: "evaluate_succeeded" }, next: { status: "healthy" }, emit: false },
    { state: { status: "healthy" }, event: { type: "evaluate_succeeded" }, next: { status: "healthy" }, emit: false },
  ];
  for (const row of calloutCases) {
    assert.deepEqual(transitionCallout(row.state, row.event), { state: row.next, emit: row.emit });
  }

  const validRoute = resolveSessionRoute({});
  const invalidRoute = resolveSessionRoute({ PI_DECISION_BACKEND: "open-router" });
  const okAuth: AuthState = { backend: "typesafe", status: "verified", kind: "environment", source: "environment", path: "/fake/auth.json", keyName: "TYPESAFE_API_KEY", verified: true, usable: true };
  const missingAuth: AuthState = { backend: "typesafe", status: "missing", kind: "missing", path: "/fake/auth.json", keyName: "no key", verified: false, usable: false };
  const rejectedAuth: AuthState = {
    ...okAuth,
    status: "rejected",
    verified: false,
    usable: false,
    lastFailure: { code: "http", status: 401, message: "TypeSafe returned HTTP 401.", at: new Date().toISOString() },
  };
  const baseSpend: SpendReport = {
    session: { requestsStarted: 0, requestsSucceeded: 0, requestsFailed: 0, inputTokens: 0, outputTokens: 0, estimatedUsd: 0 },
    today: { day: "2026-11-21", requestsStarted: 0, requestsSucceeded: 0, requestsFailed: 0, inputTokens: 0, outputTokens: 0, estimatedUsd: 0 },
    caps: { maxRequests: 20 },
    usdPerMTok: 0.042,
    budget: { status: "within_budget", remainingRequests: 20 },
  };
  const sessionCappedSpend: SpendReport = {
    ...baseSpend,
    session: { ...baseSpend.session, requestsStarted: 20 },
    budget: { status: "session_cap_reached", used: 20, limit: 20 },
  };
  const dailyBlocked = { cap: "requestsPerDay" as const, limit: 10, used: 10, day: "2026-11-21" };
  const dailyCappedSpend: SpendReport = {
    ...baseSpend,
    blocked: dailyBlocked,
    budget: { status: "daily_cap_reached", blocked: dailyBlocked },
  };

  const readinessCases: Array<{ input: Parameters<typeof deriveSessionReadiness>[0]; status: ReturnType<typeof deriveSessionReadiness>["status"]; budgetReason?: "session_cap" | "daily_cap" }> = [
    { input: { route: invalidRoute, access: "deny" }, status: "invalid_backend" },
    { input: { route: invalidRoute, access: "allow" }, status: "invalid_backend" },
    { input: { route: validRoute, access: "deny", auth: okAuth }, status: "disabled" },
    { input: { route: validRoute, access: "deny", auth: okAuth, spend: sessionCappedSpend }, status: "disabled", budgetReason: "session_cap" },
    { input: { route: validRoute, access: "confirm", auth: okAuth }, status: "ready" },
    { input: { route: validRoute, access: "confirm", auth: okAuth, spend: sessionCappedSpend }, status: "blocked_budget", budgetReason: "session_cap" },
    { input: { route: validRoute, access: "allow", auth: missingAuth }, status: "blocked_auth" },
    { input: { route: validRoute, access: "allow", auth: rejectedAuth }, status: "blocked_auth" },
    { input: { route: validRoute, access: "allow", auth: okAuth, spend: sessionCappedSpend }, status: "blocked_budget", budgetReason: "session_cap" },
    { input: { route: validRoute, access: "allow", auth: okAuth, spend: dailyCappedSpend }, status: "blocked_budget", budgetReason: "daily_cap" },
    { input: { route: validRoute, access: "allow", auth: okAuth, spend: baseSpend }, status: "ready" },
  ];
  for (const row of readinessCases) {
    const readiness = deriveSessionReadiness(row.input);
    assert.equal(readiness.status, row.status);
    if (row.budgetReason !== undefined) {
      assert.ok("budget" in readiness && readiness.budget?.reason === row.budgetReason);
    }
  }
});
