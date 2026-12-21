import type { AgentToolResult, ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { Static } from "typebox";
import type { Text as PiText } from "@earendil-works/pi-tui";
import type { Questions } from "@typesafe-ai/sdk";
import { BACKEND_ENV, DEFAULT_BACKEND, DECISIONS_BACKENDS, MODEL_ENV, backendHost, modelFromEnvironment, resolveBackend, sentModelId } from "./backends.js";
import { automatic, matches, readMode, saveMode } from "./mode.js";
import { addProvider, providerBackend, providerNames } from "./providers.js";
import type { BackendSpec, ResolvedBackend, TypeSafeBackend } from "./backends.js";
import { createTypeSafe, DEFAULT_MAX_REQUESTS } from "./client.js";
import type { Evaluation, SpendReport, TypeSafe } from "./client.js";
import { authState, clearAuthState, describeAuth, isKeyRejection } from "./auth.js";
import type { AuthReport, AuthState } from "./auth.js";
import { clearStoredApiKey, credentialsPath } from "./credentials.js";
import { TypeSafeIntegrationError, isContextLimitError, safeError } from "./errors.js";
import { WARDEN_S1_CREDIT, createWardenS1HintController } from "./hint.js";
import { MOCK_WEIGHTS_ENV, downloadWardenS1, formatDownloadProgress, getWardenS1Status } from "./local-model.js";
import type { loginWithPrompt as PiLogin } from "./ui.js";
import { DEFAULT_MAX_INPUT_BYTES, LOCAL_MAX_INPUT_BYTES, evaluationSchema, normalizeEvaluationRequest, prepareEvaluationRequest } from "./schema.js";
import { getWardenS1DaemonStatus } from "./warden-s1-daemon.js";

const fixedDisclosure = "Submitted state and questions will be sent to api.typesafe.ai and may incur charges. Do not include secrets. The extension does not collect files or conversation history. Results are model judgments, not proof or authorization.";

export interface RouteConsent {
  readonly text: string;
  readonly namesModel: boolean;
}

export interface ValidSessionRoute {
  readonly status: "valid";
  readonly backend: BackendSpec;
  readonly config: ResolvedBackend;
  readonly model: string | undefined;
  readonly sentModel: string;
  readonly consent: RouteConsent;
}

export interface InvalidSessionRoute {
  readonly status: "invalid";
  readonly error: string;
}

export type SessionRoute = ValidSessionRoute | InvalidSessionRoute;

export type ConsentSource = "environment" | "command";

export type ConsentState =
  | { readonly status: "disabled" }
  | { readonly status: "enabled"; readonly source: ConsentSource };

export type ConsentEvent =
  | { readonly type: "session_start"; readonly envEnabled: boolean }
  | { readonly type: "enable" }
  | { readonly type: "disable" }
  | { readonly type: "logout"; readonly isActive: boolean; readonly hasEnvKey: boolean };

export type CalloutState =
  | { readonly status: "healthy" }
  | { readonly status: "degraded"; readonly key: string };

export type CalloutEvent =
  | { readonly type: "session_start" }
  | { readonly type: "login_succeeded" }
  | { readonly type: "evaluate_succeeded" }
  | { readonly type: "degrade"; readonly key: string };

export interface CalloutTransition {
  readonly state: CalloutState;
  readonly emit: boolean;
}

export interface BudgetBlock {
  readonly reason: "session_cap" | "daily_cap";
  readonly message: string;
}

export type SessionReadiness =
  | { readonly status: "invalid_backend"; readonly error: string }
  | { readonly status: "disabled"; readonly route: ValidSessionRoute; readonly auth: AuthState; readonly authReport: AuthReport; readonly budget?: BudgetBlock }
  | { readonly status: "blocked_auth"; readonly route: ValidSessionRoute; readonly auth: AuthState; readonly authReport: AuthReport; readonly budget?: BudgetBlock }
  | { readonly status: "blocked_budget"; readonly route: ValidSessionRoute; readonly auth: AuthState; readonly authReport: AuthReport; readonly budget: BudgetBlock }
  | { readonly status: "ready"; readonly route: ValidSessionRoute; readonly auth: AuthState; readonly authReport: AuthReport };

export interface ReadinessInput {
  readonly route: SessionRoute;
  readonly consent: ConsentState;
  readonly auth?: AuthState | undefined;
  readonly spend?: SpendReport | undefined;
  readonly maxRequests?: number | undefined;
}

/**
 * The consent sentence for the backend this session actually uses, and whether it names the model sent. The default
 * backend with no model override returns the fixed sentence unchanged, so an install that selects nothing reads
 * exactly what it read before. Every other session is told the host, the backend, and the model id the request
 * carries — the same `sentModelId` value the client sends, so consent cannot describe a model that is not sent.
 */
function consentFor(backend: BackendSpec, model: string | undefined): RouteConsent {
  if (typeof backend !== "string") {
    const config = resolveBackend(backend);
    return { namesModel: true, text: `Submitted state and questions will be sent to ${config.host}${config.path} (${config.protocol}) as model ${JSON.stringify(model ?? config.defaultModel)} and may incur charges. Do not include secrets.` };
  }
  const namesModel = backend !== DEFAULT_BACKEND || model !== undefined;
  if (!namesModel) return { text: fixedDisclosure, namesModel };
  const config = resolveBackend(backend);
  if (config.local) {
    return {
      text: `Submitted state and questions stay on ${backendHost(backend)} (${config.label} local daemon) as model ${JSON.stringify(sentModelId(backend, model))} with $0 spend, no API key, and no external data transmission. The extension does not collect files or conversation history. Results are model judgments, not proof or authorization.`,
      namesModel,
    };
  }
  return {
    text: `Submitted state and questions will be sent to ${backendHost(backend)} (${config.label}) as model ${JSON.stringify(sentModelId(backend, model))} and may incur charges. Do not include secrets. The extension does not collect files or conversation history. Results are model judgments, not proof or authorization.`,
    namesModel,
  };
}

/** Parse route once at load so an invalid PI_TYPESAFE_BACKEND carries no backend id and cannot fall back to api.typesafe.ai. */
export function resolveSessionRoute(env: NodeJS.ProcessEnv = process.env): SessionRoute {
  try {
    const backend = providerBackend(env[BACKEND_ENV]?.trim() || DEFAULT_BACKEND);
    const model = modelFromEnvironment(env);
    const config = resolveBackend(backend);
    const sentModel = typeof backend === "string" ? sentModelId(backend, model) : model ?? config.defaultModel;
    if (!sentModel || sentModel.length > 100 || /[\x00-\x1f\x7f]/.test(sentModel)) {
      throw new TypeSafeIntegrationError("configuration", "Specify a valid model ID with /typesafe provider use <alias> <model>.");
    }
    return {
      status: "valid",
      backend,
      config,
      model,
      sentModel,
      consent: consentFor(backend, model),
    };
  } catch (error) {
    return { status: "invalid", error: safeError(error).message };
  }
}

export function initialConsent(env: NodeJS.ProcessEnv = process.env): ConsentState {
  return env.PI_TYPESAFE_ENABLED === "1"
    ? { status: "enabled", source: "environment" }
    : { status: "disabled" };
}

export function transitionConsent(state: ConsentState, event: ConsentEvent): ConsentState {
  switch (event.type) {
    case "session_start":
      return event.envEnabled ? { status: "enabled", source: "environment" } : { status: "disabled" };
    case "enable":
      return { status: "enabled", source: "command" };
    case "disable":
      return { status: "disabled" };
    case "logout":
      // Removing a shadowed or non-active backend key does not invalidate the session's active credentials.
      return event.isActive && !event.hasEnvKey ? { status: "disabled" } : state;
  }
}

/** Deduplicate repeated callouts while degraded, and re-arm on session start or recovery so later degradations still surface. */
export function transitionCallout(state: CalloutState, event: CalloutEvent): CalloutTransition {
  switch (event.type) {
    case "session_start":
    case "login_succeeded":
    case "evaluate_succeeded":
      return { state: { status: "healthy" }, emit: false };
    case "degrade":
      if (state.status === "degraded" && state.key === event.key) {
        return { state, emit: false };
      }
      return { state: { status: "degraded", key: event.key }, emit: true };
  }
}

/** Client getSpend().blocked covers daily caps only, so surface the per-session attempt cap explicitly here too. */
export function budgetBlockFor(spend: SpendReport | undefined, maxRequests = DEFAULT_MAX_REQUESTS): BudgetBlock | undefined {
  if (spend === undefined) return undefined;
  const sessionLimit = spend.caps.maxRequests ?? maxRequests;
  if (spend.session.requestsStarted >= sessionLimit) {
    return {
      reason: "session_cap",
      message: `Session cap reached: ${spend.session.requestsStarted}/${sessionLimit} attempts in this session; no request will be submitted until session start/reload.`,
    };
  }
  if (spend.blocked !== undefined) {
    return {
      reason: "daily_cap",
      message: `Cap reached: ${spend.blocked.cap} ${spend.blocked.used}/${spend.blocked.limit} on ${spend.blocked.day}; no request will be submitted until the local day rolls over.`,
    };
  }
  return undefined;
}

export function deriveSessionReadiness(input: ReadinessInput): SessionReadiness {
  if (input.route.status === "invalid") {
    return { status: "invalid_backend", error: input.route.error };
  }
  const auth = input.auth ?? authState({ backend: input.route.backend });
  const authReport = describeAuth(auth);
  const budget = budgetBlockFor(input.spend, input.maxRequests);
  if (input.consent.status === "disabled") {
    return { status: "disabled", route: input.route, auth, authReport, ...(budget === undefined ? {} : { budget }) };
  }
  if (authReport.level === "error") {
    return { status: "blocked_auth", route: input.route, auth, authReport, ...(budget === undefined ? {} : { budget }) };
  }
  if (budget !== undefined) {
    return { status: "blocked_budget", route: input.route, auth, authReport, budget };
  }
  return { status: "ready", route: input.route, auth, authReport };
}

/** The status line naming the backend, its host, and its key variable; the model is stated once, by `Model:` or the consent sentence. */
function backendLine(route: ValidSessionRoute): string {
  if (route.config.protocol) return `${route.config.label} backend: ${route.config.host}${route.config.path} (${route.config.protocol}), key from ${route.config.keyEnv}.`;
  if (route.config.local) {
    return `${route.config.label} backend: ${backendHost(route.backend)} (local daemon, no API key, $0).`;
  }
  return `${route.config.label} backend: ${backendHost(route.backend)}, key from ${route.config.keyEnv}.`;
}

function withOptionalLines(...lines: readonly (string | undefined)[]): string {
  return lines.filter((line): line is string => line !== undefined && line.length > 0).join("\n");
}

function mib(bytes: number): string {
  return (bytes / (1024 * 1024)).toFixed(1);
}

async function formatDaemonStatusLine(): Promise<string> {
  const daemon = await getWardenS1DaemonStatus();
  if (!daemon.running || !daemon.stats || !daemon.endpoint) return "Daemon: not running.";
  const s = daemon.stats;
  const mem = s.metal_active_mb !== undefined
    ? `; ${Math.round(s.metal_active_mb)} MiB Metal${s.rss_mb !== undefined ? ` (${Math.round(s.rss_mb)} MiB RSS)` : ""}`
    : s.rss_mb !== undefined
      ? `; ${Math.round(s.rss_mb)} MiB RSS`
      : "";
  const runtimeLabel = s.runtime === "onnx" && s.activeExecutionProvider && s.activeExecutionProvider !== "cpu"
    ? `${s.runtime}/${s.activeExecutionProvider}`
    : s.runtime;
  return `Daemon: running (pid ${s.pid}, ${runtimeLabel}, ${daemon.endpoint.host}:${daemon.endpoint.port}, model ${s.model}); sessions: ${s.active_session_id ? 1 : 0} active (L1), ${s.l2_ram_sessions} in RAM (L2), ${s.l3_disk_sessions} on disk (L3); ${s.requests_served} requests served${mem}.`;
}
const sample = {
  state: { message: "I was charged twice for my subscription. Please help today." },
  questions: {
    category: { type: "choice", instructions: "Which team should handle this message?", criteria: { billing: "Charges and payments", technical: "Software failures", other: "None of these" } },
    urgent: { type: "noul", instructions: "Does the sender request help today?" },
    frustration: { type: "score", instructions: "How frustrated does the sender sound?", criteria: ["Neutral request", "Frustrated but civil", "Angry or threatening"] },
  },
};

/** 0.7.0 reports a count it did not measure as null; name it instead of printing "null". */
const formatNumber = (count: number | null): string => (count === null ? "not reported" : String(count));

function format(result: Evaluation<Questions>, expanded = false): string {
  const lines = [`TypeSafe · ${JSON.stringify(result.model)} · ${result.elapsedMs} ms`];
  for (const [id, answer] of Object.entries(result.answers)) {
    const label = JSON.stringify(id);
    if (answer.type === "noul") lines.push(`${label}: P(yes) = ${answer.noul.toFixed(3)}`);
    else if (answer.type === "choice") lines.push(`${label}: ${JSON.stringify(answer.choice)} · confidence ${answer.confidence.toFixed(3)}`);
    else if (answer.type === "score") lines.push(`${label}: ${answer.score.toFixed(3)} · confidence ${answer.confidence.toFixed(3)}`);
    else lines.push(`${label}: box ${JSON.stringify(answer.box)} · confidence ${formatNumber(answer.confidence)}`);
    if (expanded && (answer.type === "choice" || answer.type === "score")) lines.push(`  ${JSON.stringify(answer.probabilities)}`);
  }
  lines.push(`${formatNumber(result.usage.input_tokens)} input / ${formatNumber(result.usage.output_tokens)} output tokens`);
  if (result.reportedCostUsd !== undefined) lines.push(`Reported cost: $${result.reportedCostUsd}`);
  lines.push("Confidence is distribution concentration, not proof of correctness.");
  return lines.join("\n");
}

/** Host-neutral extension registration; importing the root library does not load this module. */
export default function typesafeExtension(pi: ExtensionAPI, adapter: { Text: typeof PiText; loginWithPrompt: typeof PiLogin }): void {
  const { Text, loginWithPrompt } = adapter;
  let mode = readMode();
  function startupRoute() {
    if (mode.mode !== "auto") return resolveSessionRoute();
    return resolveSessionRoute({
      [BACKEND_ENV]: process.env[BACKEND_ENV]?.trim() || mode.provider,
      [MODEL_ENV]: modelFromEnvironment() ?? mode.model,
    });
  }
  let route = startupRoute();
  function startupConsent(): ConsentState {
    if (matches(mode, route)) return { status: "enabled", source: "command" };
    if (mode.mode === "manual" && route.status === "valid" && !route.config.protocol) return initialConsent();
    return { status: "disabled" };
  }
  let consent = startupConsent();
  function checkAuthorization() {
    if (consent.status === "disabled") return;
    const saved = readMode();
    const changed = saved.mode === "auto" && (!matches(saved, route) ||
      !matches(saved, resolveSessionRoute({ [BACKEND_ENV]: saved.provider, [MODEL_ENV]: saved.model })));
    if (saved.mode !== mode.mode || changed) {
      consent = { status: "disabled" };
    }
  }
  let priorAttempts = 0;
  function resetClient() {
    priorAttempts += client?.getUsage().requestsStarted ?? 0;
    client = undefined;
  }
  let client: TypeSafe | undefined;
  let callout: CalloutState = { status: "healthy" };
  let activeDownload: { line: string } | undefined;
  const hintController = createWardenS1HintController();
  const getClient = (valid: ValidSessionRoute): TypeSafe => {
    if (priorAttempts >= DEFAULT_MAX_REQUESTS) throw new TypeSafeIntegrationError("budget", "Session attempt limit reached.");
    return client ??= createTypeSafe({ backend: valid.backend, maxRequests: DEFAULT_MAX_REQUESTS - priorAttempts,
      ...(valid.model === undefined ? {} : { model: valid.model }) });
  };
  const notifyInfo = (ctx: ExtensionContext | undefined, text: string) => {
    try {
      if (ctx?.hasUI) ctx.ui.notify(text, "info");
      else pi.sendMessage({ customType: "typesafe-status", content: text, display: true });
    } catch {
      // Reporting must never replace the primary result or failure.
    }
  };
  const callOut = (ctx: ExtensionContext | undefined, key: string, text: string) => {
    const next = transitionCallout(callout, { type: "degrade", key });
    callout = next.state;
    if (!next.emit) return;
    try {
      if (ctx?.hasUI) ctx.ui.notify(text, "warning");
      else pi.sendMessage({ customType: "typesafe-status", content: text, display: true });
    } catch {
      // Reporting must never replace the failure it describes, and a headless run may have no message channel.
    }
  };

  pi.on("session_start", async (_event, ctx) => {
    mode = readMode();
    route = startupRoute();
    consent = startupConsent();
    priorAttempts = 0;
    client = undefined;
    callout = transitionCallout(callout, { type: "session_start" }).state;
    // An enabled extension with no usable key used to look exactly like a working one. Say it at startup; an
    // unverified-but-present key stays quiet, because the first request is what proves it.
    const readiness = deriveSessionReadiness({ route, consent });
    if (mode.mode === "blocked" || (mode.mode === "auto" && consent.status === "disabled")) {
      callOut(ctx, "start:mode", "TypeSafe authorization could not be restored. Check /typesafe status and confirm the target with /typesafe mode auto or reset with /typesafe mode manual.");
    } else if (readiness.status === "invalid_backend") {
      callOut(ctx, "start:backend", `${readiness.error} Judgments will fail until ${BACKEND_ENV} names a valid backend or is unset.`);
    } else if (readiness.status === "blocked_auth") {
      const hint = !readiness.route.config.local && readiness.auth.kind === "missing"
        ? hintController.consume({ kind: "missing_cloud_key", backend: readiness.route.backend })
        : undefined;
      callOut(ctx, `start:${readiness.authReport.level}`, withOptionalLines(`TypeSafe is enabled but judgments will fail. ${readiness.authReport.text}`, hint));
    }
  });

  // Pi may cache the tool description before the operator selects a route.
  pi.on("before_agent_start", (event) => {
    checkAuthorization();
    if (mode.mode === "manual" || !pi.getActiveTools().includes("typesafe_evaluate")) return;
    const ready = consent.status === "enabled" && mode.mode === "auto" &&
      deriveSessionReadiness({ route, consent, spend: client?.getSpend() }).status === "ready";
    const guidance = ready
      ? "typesafe_evaluate is authorized for this task. Use it proactively when classification, risk assessment, choosing between options or rubric scoring materially helps. Skip routine conversation, simple work and exact checks. Batch related questions. Send only minimal permitted data, never secrets. Omit model. If unavailable, continue independently and disclose missing evidence. Judgments never authorize actions."
      : "Do not call typesafe_evaluate. Continue independently.";
    return { systemPrompt: event.systemPrompt + "\n\n" + guidance };
  });

  pi.registerEntryRenderer<Evaluation<Questions>>("typesafe-result", (entry, { expanded }) => new Text(entry.data ? format(entry.data, expanded) : "TypeSafe · no result", 0, 0));



  pi.registerTool({
    name: "typesafe_evaluate",
    label: "TypeSafe",
    get description() {
      const toolMaxInputBytes = route.status === "valid" && route.config.local ? LOCAL_MAX_INPUT_BYTES : DEFAULT_MAX_INPUT_BYTES;
      return route.status === "valid"
      ? `Evaluate supplied state with independent Choice, Score, and Noul questions in one ${route.config.label} request. Each question judges the whole state, so when several items are involved, put each item in a named state field (e.g. \`reports.r1\`) and ask one question per item per dimension (e.g. \`r1_owner\`, \`r2_owner\`), naming the field in the instructions; never aggregate several items into one question. ${route.consent.text} Requires operator opt-in via /typesafe enable or /typesafe mode auto${route.config.protocol ? "" : " or PI_TYPESAFE_ENABLED=1"}. Limit: 32 questions, ${toolMaxInputBytes / 1024} KiB JSON, ${DEFAULT_MAX_REQUESTS} attempts per session; no retries.`
      : `Evaluate supplied state with TypeSafe. Unavailable: ${route.error} Fix or unset ${BACKEND_ENV} before calling this tool.`;
    },
    get promptSnippet() {
      return route.status === "valid"
      ? (route.config.local
        ? `Ask batched structured questions with ${route.config.label} (local 127.0.0.1 daemon; operator opt-in required)`
        : `Ask batched structured questions with ${route.config.label} (external service; operator opt-in required)`)
      : `TypeSafe unavailable: invalid ${BACKEND_ENV} configuration`;
    },
    promptGuidelines: [
      // The payload shape is what models get wrong on the first call; the same sample the playground edits is the cheapest way to show it.
      // Every session pays for this line on every tool listing, so the sample stays short.
      `Request shape, all three question kinds in one call: ${JSON.stringify(sample)}`,
      "Use typesafe_evaluate only for requested semantic judgments or when authorized for proactive use, not calculations or exact lookups; send only the relevant permitted data.",
      "Batch independent typesafe_evaluate questions over the same state; use code or explicit permission rules for actions, never confidence as authorization.",
      "When typesafe_evaluate judges several items, give each item a named state field and ask one question per item per dimension, naming the field in the instructions; one question over many items returns an unusable blend.",
      "Report typesafe_evaluate answers as the model's judgments with their probabilities; do not replace them with your own guesses, and say when an answer is uncertain.",
    ],
    parameters: evaluationSchema,
    // Pi validates against `parameters` after this hook; the cast only names the schema's type.
    prepareArguments: args => normalizeEvaluationRequest(args) as Static<typeof evaluationSchema>,
    async execute(_id, params, signal, _onUpdate, ctx): Promise<AgentToolResult<Evaluation<Questions>>> {
      checkAuthorization();
      const readiness = deriveSessionReadiness({ route, consent, spend: client?.getSpend() });
      if (readiness.status === "invalid_backend") throw new TypeSafeIntegrationError("configuration", readiness.error);
      if (readiness.status === "disabled") throw new TypeSafeIntegrationError("configuration", "TypeSafe is disabled. Ask the operator to run /typesafe enable; do not enable it by editing configuration or environment files.");
      const validRoute = readiness.route;
      const maxInputBytes = validRoute.config.local ? LOCAL_MAX_INPUT_BYTES : DEFAULT_MAX_INPUT_BYTES;
      try {
        // The tool admits through the same rule as the library; evaluate() re-runs it idempotently.
        const request = prepareEvaluationRequest(params, { maxInputBytes, limits: validRoute.config.limits });
        if ((mode.mode === "auto" || validRoute.config.protocol) && request.model !== undefined && request.model !== validRoute.sentModel)
          throw new TypeSafeIntegrationError("configuration", "Ask the operator to select and enable this model first.");
        const result = await getClient(validRoute).evaluate(request, signal ? { signal } : {});
        callout = transitionCallout(callout, { type: "evaluate_succeeded" }).state;
        return { content: [{ type: "text", text: JSON.stringify(result) }], details: result };
      } catch (error) {
        const safe = safeError(error, validRoute.backend);
        // A 401 is about the key, so it outlives this call and is called out once; a 403 refuses one request and is
        // only thrown. The client recorded the failure before throwing, so describeAuth describes that failure.
        if (isKeyRejection(safe.status)) {
          const auth = describeAuth(authState({ backend: validRoute.backend }));
          callOut(ctx, `run:${safe.code}:${safe.status ?? ""}`, `${auth.text} Judgments will fail until the key is fixed.`);
        } else if (safe.code === "configuration") {
          const missingCloudKey = !validRoute.config.local && authState({ backend: validRoute.backend }).kind === "missing";
          const hint = missingCloudKey ? hintController.consume({ kind: "missing_cloud_key", backend: validRoute.backend }) : undefined;
          callOut(ctx, "run:configuration", withOptionalLines(`${safe.message} Judgments will fail until that is fixed.`, hint));
        } else if (!validRoute.config.local && (isContextLimitError(safe) || safe.code === "timeout")) {
          const hint = hintController.consume({
            kind: safe.code === "timeout" ? "cloud_timeout" : "cloud_context_limit",
            backend: validRoute.backend,
          });
          if (hint) notifyInfo(ctx, hint);
        }
        throw safe;
      }
    },
    renderCall(args) {
      const target = route.status === "valid" && route.config.local ? "local 127.0.0.1" : "external request";
      return new Text(`TypeSafe · ${Object.keys(args.questions ?? {}).length} questions · ${target}`, 0, 0);
    },
    renderResult(result, { expanded, isPartial }) {
      if (isPartial) return new Text("TypeSafe · waiting for response", 0, 0);
      if (!result.details?.answers) return new Text(result.content.filter(part => part.type === "text").map(part => part.text).join("\n"), 0, 0);
      return new Text(format(result.details, expanded), 0, 0);
    },
  });

  const actions = ["mode", "login", "logout", "setup", "status", "enable", "disable", "test", "playground", "model", "models", "provider", "providers", "help"];
  const cloudBackends = (Object.keys(DECISIONS_BACKENDS) as TypeSafeBackend[]).filter(name => !DECISIONS_BACKENDS[name].local);
  const aliases = () => {
    try { return providerNames(); } catch { return []; } // /providers reports invalid configuration.
  };
  const modelSubcommands = ["status", "download"] as const;
  pi.registerCommand("typesafe", {
    description: "TypeSafe login, consent, local Warden-S1 model, usage, sample test, and JSON playground",
    getArgumentCompletions(prefix) {
      const [verb, ...rest] = prefix.split(/\s+/);
      if (rest.length && verb === "mode") {
        return ["manual", "auto", "off"].filter(m => m.startsWith(rest.join(" "))).map(m => ({ value: "mode " + m, label: m }));
      }
      if (rest.length && (verb === "login" || verb === "logout")) {
        const typed = rest.join(" ");
        const names = [...cloudBackends, ...aliases()].filter(name => name.startsWith(typed));
        return names.length ? names.map(name => ({ value: `${verb} ${name}`, label: name })) : null;
      }
      if (rest.length && verb === "provider") {
        const choices = ["add", ...[...Object.keys(DECISIONS_BACKENDS), ...aliases()].map(name => "use " + name)];
        return choices.filter(item => item.startsWith(rest.join(" "))).map(item => ({value: "provider " + item, label: item}));
      }
      if (rest.length && verb === "model") {
        const typed = rest.join(" ");
        const subs = [...modelSubcommands, ...Object.keys(route.status === "valid" ? route.config.models ?? {} : {})].filter(sub => sub.startsWith(typed));
        return subs.length ? subs.map(sub => ({ value: `model ${sub}`, label: sub })) : null;
      }
      const matches = actions.filter(action => action.startsWith(prefix)).map(action => ({ value: action, label: action }));
      return matches.length ? matches : null;
    },
    async handler(args, ctx) {
      checkAuthorization();
      const [action = "status", ...rest] = args.trim().split(/\s+/).filter(Boolean);
      const backendArg = rest[0];
      const backendChoices = cloudBackends.join(", ");
      const report = (text: string, level: "info" | "warning" | "error" = "info") => {
        if (ctx.hasUI) ctx.ui.notify(text, level);
        else pi.sendMessage({ customType: "typesafe-status", content: text, display: true });
      };
      function changeMode(next: Parameters<typeof saveMode>[0]) {
        try {
          saveMode(next);
          mode = next;
          consent = { status: "disabled" };
          return true;
        } catch {
          consent = { status: "disabled" };
          report("Tool calls stopped for this session. Cannot save TypeSafe mode. Check directory permissions before restarting, as previous consent may still be saved.", "error");
          return false;
        }
      }
      const selectModel = action === "model" && backendArg && !["status", "download"].includes(backendArg);
      const authorize = action === "mode" && backendArg === "auto" && rest.length === 1;
      if (action === "mode") {
        if (!backendArg) { report(`Mode: ${mode.mode}. Usage: /typesafe mode manual | auto | off`); return; }
        if (!ctx.hasUI) { report("Changing mode requires interactive Pi.", "warning"); return; }
        if (!authorize) {
          if (rest.length !== 1 || (backendArg !== "manual" && backendArg !== "off")) {
            report("Usage: /typesafe mode manual | auto | off", "warning");
          } else if (changeMode({ mode: backendArg })) {
            report(`Mode: ${backendArg}. Saved automatic consent cleared. Future agent calls disabled.`);
          }
          return;
        }
      }
      if ((mode.mode === "off" || mode.mode === "blocked") && !authorize &&
        !["mode", "disable", "status", "help", "logout", "providers", "provider"].includes(action) && !selectModel) {
        report("TypeSafe is disabled. Use /typesafe mode manual or /typesafe mode auto.", "warning");
        return;
      }
      if (action === "disable") {
        consent = transitionConsent(consent, { type: "disable" });
        if (mode.mode === "auto" && !changeMode({ mode: "manual" })) return;
        report("TypeSafe disabled for future agent calls. In-flight requests are not cancelled.");
        return;
      }
      if (action === "help" || !actions.includes(action)) {
        const usageLine = `Usage: /typesafe mode [manual | auto | off] | login | logout | setup | status | enable | disable | test | playground | model [status | download | <id>] | providers | provider add [alias] | provider use <name> [model] | models | help. login and logout take a cloud backend name: ${backendChoices}. Set ${BACKEND_ENV}=warden-s1 for local offline evaluations.`;
        report(withOptionalLines(usageLine, WARDEN_S1_CREDIT), action === "help" ? "info" : "warning");
        return;
      }
      if (action === "provider" || action === "providers" || action === "models" || selectModel) {
        try {
          if (action === "providers") {
            report([...Object.keys(DECISIONS_BACKENDS), ...providerNames()].join(", "));
            return;
          }
          if (!ctx.hasUI) { report("Provider management requires interactive Pi.", "warning"); return; }
          if (action === "models") {
            if (route.status === "invalid") { report(route.error, "warning"); return; }
            const listing = route;
            const { config, sentModel } = listing;
            const listed = [sentModel, ...Object.keys(config.models ?? {})];
            if (!config.protocol || config.modelsPath) {
              if (!config.local && !await ctx.ui.confirm("Request model list?", `Send credentials to ${config.host}${config.modelsPath ?? "/v1/models"}?`)) return;
              if (route !== listing) return;
              listed.push(...await getClient(listing).listModels());
              if (route !== listing) return;
            }
            report([...new Set(listed)].join(", ") + ". You can also enter an unlisted model ID.");
            return;
          }
          if (action === "provider" && backendArg === "add") {
            const alias = rest[1] ?? (await ctx.ui.input("Provider alias"))?.trim();
            if (!alias) return;
            const json = await ctx.ui.editor("Provider JSON · keyEnv names an environment variable. Never paste a key.", JSON.stringify({
              host: "https://example.org", path: "/v1/systemone", protocol: "systemone", keyEnv: "MY_DECISION_KEY"
            }, null, 2));
            if (json === undefined) return;
            addProvider(alias, json);
            report(`Saved ${alias}. Select with /typesafe provider use ${alias} [model].`);
            return;
          }
          const alias = selectModel && route.status === "valid" ? route.config.name ?? route.config.label
            : backendArg === "use" ? rest[1] : undefined;
          if (!alias) { report("Usage: /typesafe provider use <alias> [model]", "warning"); return; }
          const selected = selectModel ? (backendArg === "use" && rest[1] ? rest[1] : backendArg) : rest[2];
          const next = resolveSessionRoute({ [BACKEND_ENV]: alias, [MODEL_ENV]: selected });
          if (next.status === "invalid") { report(next.error, "warning"); return; }
          if (mode.mode === "auto" && !changeMode({ mode: "manual" })) return;
          resetClient();
          route = next;
          consent = { status: "disabled" };
          report(`${backendLine(next)} Model: ${next.sentModel}. Run /typesafe enable to allow tool calls.`);
        } catch (error) { report(safeError(error).message, "error"); }
        return;
      }
      if (action === "model") {
        const sub = rest[0] ?? "status";
        if (sub === "status") {
          const modelStatus = getWardenS1Status(undefined, { refreshProbe: true });
          const stateText = activeDownload
            ? activeDownload.line
            : modelStatus.installed
              ? `installed and verified (${mib(modelStatus.downloadedBytes)} MiB on disk, ${modelStatus.manifest?.files.length ?? 0} SHA-256 verified files)`
              : modelStatus.incomplete
                ? `incomplete (${mib(modelStatus.downloadedBytes)} of ${mib(modelStatus.totalBytes)} MiB; /typesafe model download resumes it)`
                : `not downloaded (${modelStatus.expectedMib} MiB; run /typesafe model download)`;
          const backendText = route.status === "valid" && route.backend === "warden-s1"
            ? `active (${BACKEND_ENV}=warden-s1; 127.0.0.1 loopback, no API key, $0).`
            : `not active (set ${BACKEND_ENV}=warden-s1 and reload Pi to route judgments locally).`;
          const daemonText = await formatDaemonStatusLine();
          const lines = [
            `Warden-S1 local model: runtime ${modelStatus.runtime}; repo ${modelStatus.repoId} (model ${modelStatus.modelId}).`,
            `Cache: ${modelStatus.modelDir}.`,
            `State: ${stateText}${process.env[MOCK_WEIGHTS_ENV] === "1" ? `; ${MOCK_WEIGHTS_ENV}=1 runs synthetic weights` : ""}${modelStatus.diagnostic ? `; ${modelStatus.diagnostic}` : ""}.`,
            `Backend: ${backendText}`,
            daemonText,
            WARDEN_S1_CREDIT,
          ];
          report(lines.join("\n"), "info");
          return;
        }
        if (sub === "download") {
          const current = getWardenS1Status(undefined, { refreshProbe: true });
          if (current.ready) {
            const activation = route.status === "valid" && route.backend === "warden-s1"
              ? `${BACKEND_ENV}=warden-s1 is active.`
              : `Set ${BACKEND_ENV}=warden-s1 and reload Pi to route judgments locally.`;
            report(withOptionalLines(
              `Warden-S1 (${current.runtime}) is already downloaded and verified at ${current.modelDir} (${mib(current.downloadedBytes)} MiB). ${activation}`,
              WARDEN_S1_CREDIT,
            ), "info");
            return;
          }
          if (activeDownload) {
            report(`Warden-S1 download already in progress: ${activeDownload.line}.`, "info");
            return;
          }
          const tracker = { line: `Warden-S1 (${current.runtime}): starting download...` };
          activeDownload = tracker;
          const run = downloadWardenS1(undefined, {
            onProgress: (progress) => {
              tracker.line = formatDownloadProgress(progress);
              if (ctx.hasUI) ctx.ui.setStatus?.("typesafe-model", tracker.line);
            },
          }).then(
            (result) => {
              const activation = route.status === "valid" && route.backend === "warden-s1"
                ? `Local judgments are ready via ${BACKEND_ENV}=warden-s1.`
                : `Set ${BACKEND_ENV}=warden-s1 and reload Pi to route judgments locally.`;
              report(withOptionalLines(
                `Warden-S1 (${result.runtime}) downloaded and SHA-256 verified at ${result.modelDir} (${mib(result.totalBytes)} MiB). ${activation}`,
                WARDEN_S1_CREDIT,
              ), "info");
            },
            (error: unknown) => {
              report(`Warden-S1 download failed: ${error instanceof Error ? error.message : String(error)}. Run /typesafe model download to resume.`, "warning");
            },
          ).finally(() => {
            if (activeDownload === tracker) activeDownload = undefined;
            if (ctx.hasUI) ctx.ui.setStatus?.("typesafe-model", undefined);
          });
          if (ctx.hasUI) {
            report(`Downloading Warden-S1 (${current.runtime}, ~${current.expectedMib} MiB) into ${current.modelDir}...`, "info");
            void run;
          } else {
            await run;
          }
          return;
        }
        report(withOptionalLines("Usage: /typesafe model status | download.", WARDEN_S1_CREDIT), "warning");
        return;
      }
      if (action === "status") {
        const spend = client?.getSpend();
        const readiness = deriveSessionReadiness({ route, consent, spend });
        const session = spend
          ? `Session ${priorAttempts + spend.session.requestsStarted}/${DEFAULT_MAX_REQUESTS} attempts, ${spend.session.requestsSucceeded} successful, ${spend.session.requestsFailed} failed, ${spend.session.inputTokens} input tokens (~$${spend.session.estimatedUsd.toFixed(4)}).`
          : `Session ${priorAttempts}/${DEFAULT_MAX_REQUESTS} attempts; no client yet for this route.`;
        const today = spend
          ? `Today ${spend.today.requestsStarted} requests (${spend.today.requestsSucceeded} ok, ${spend.today.requestsFailed} failed), ${spend.today.inputTokens} input tokens, ~$${spend.today.estimatedUsd.toFixed(4)}.`
          : "";
        if (readiness.status === "invalid_backend") {
          const summary = [
            `TypeSafe: ${consent.status}. Mode: ${mode.mode}.`,
            `Backend: ${BACKEND_ENV} is invalid — ${readiness.error} Judgments will fail.`,
            session,
            "Session limits reset on session start/reload; daily counters persist and caps come from client options or PI_TYPESAFE_MAX_* environment variables.",
          ].join(" ");
          report(withOptionalLines(summary, WARDEN_S1_CREDIT), "warning");
          return;
        }
        const budget = readiness.status === "ready" ? undefined : readiness.budget;
        const version = !readiness.route.consent.namesModel ? `Model: ${readiness.route.sentModel}.` : "";
        const hint = !readiness.route.config.local && readiness.auth.kind === "missing"
          ? hintController.consume({ kind: "missing_cloud_key", backend: readiness.route.backend })
          : undefined;
        const summary = [
          `TypeSafe: ${consent.status}. Mode: ${mode.mode}.`,
          backendLine(readiness.route),
          readiness.authReport.text,
          session,
          today,
          budget?.message ?? "",
          version,
          readiness.route.backend === DEFAULT_BACKEND ? "" : `Set ${MODEL_ENV} to send another model.`,
          "Session limits reset on session start/reload; daily counters persist and caps come from client options or PI_TYPESAFE_MAX_* environment variables.",
          readiness.route.consent.text,
        ].filter((part) => part !== "").join(" ");
        report(withOptionalLines(summary, hint, WARDEN_S1_CREDIT), readiness.status === "blocked_auth" || readiness.status === "blocked_budget" ? "warning" : "info");
        return;
      }
      // Invalid route carries no backend id: decline every command that would touch keys, consent, or the API.
      if (route.status === "invalid") {
        if (action === "login" || action === "logout") {
          report(`${route.error} No key change fixes that, so /typesafe ${action} does nothing: fix or unset ${BACKEND_ENV} first.`, "warning");
        } else {
          report(`${route.error} /typesafe ${action} cannot run until ${BACKEND_ENV} names a valid backend or is unset.`, "warning");
        }
        return;
      }
      try {
        // A backend the command names, or this session's own backend when it names none, so the commands act on
        // what judgments actually use. resolveBackend refuses a name the registry does not know.
        const activeName = route.config.name ?? route.config.label;
        const spec = authorize || backendArg === undefined || backendArg === activeName ? route.backend : providerBackend(backendArg);
        const config = resolveBackend(spec);
        const isActive = spec === route.backend;
        if (action === "logout") {
          if (config.local) {
            report(`${config.label} runs locally on 127.0.0.1 and stores no API key.`);
            return;
          }
          if (mode.mode === "auto" && mode.provider === (config.name ?? config.label) && !changeMode({ mode: "manual" })) return;
          const removed = clearStoredApiKey(spec);
          const env = process.env[config.keyEnv]?.trim();
          clearAuthState(spec);
          if (isActive) {
            resetClient();
          }
          consent = transitionConsent(consent, { type: "logout", isActive, hasEnvKey: Boolean(env) });
          const tail = env
            ? ` ${config.keyEnv} is still set in the environment and takes precedence over a stored key.`
            : (isActive ? " Judgments are off for this session." : "");
          report(`${removed ? `Removed the stored ${config.label} key at ${credentialsPath()}.` : `No stored ${config.label} key to remove.`}${tail}`);
          return;
        }
        if (action === "login" && config.local) {
          report(`${config.label} runs locally on 127.0.0.1 and does not use an API key. Run /typesafe model download to install local weights or /typesafe model status to check it.`);
          return;
        }
        if (!ctx.hasUI) {
          if (config.local) {
            report(`This command needs interactive Pi. For headless local tool use, download weights via /typesafe model download and set PI_TYPESAFE_ENABLED=1 and ${BACKEND_ENV}=warden-s1 before launching Pi.`, "warning");
            return;
          }
          const hint = !route.config.local && authState({ backend: route.backend }).kind === "missing"
            ? hintController.consume({ kind: "missing_cloud_key", backend: route.backend })
            : undefined;
          report(withOptionalLines(`This command needs interactive Pi. For headless tool use, explicitly set PI_TYPESAFE_ENABLED=1 and ${config.keyEnv} before launching Pi.`, hint), "warning");
          return;
        }
        const readiness = deriveSessionReadiness({ route, consent, spend: client?.getSpend() });
        if (readiness.status === "invalid_backend") {
          report(`${readiness.error} /typesafe ${action} cannot run until ${BACKEND_ENV} names a valid backend or is unset.`, "warning");
          return;
        }
        if (action === "login" || (action === "setup" && !route.config.local && readiness.auth.kind === "missing")) {
          // The one rule for every backend: the stored key is used unless the backend's variable is set, and then it wins.
          if (process.env[config.keyEnv]?.trim()) {
            report(`${config.keyEnv} is set in the environment and takes precedence over a stored key. Unset it before using /typesafe login.`, "warning");
            return;
          }
          const loginModel = isActive ? route.sentModel : config.defaultModel;
          if (config.protocol) {
            if (!loginModel) { report("Select a provider and model before logging in.", "warning"); return; }
            const target = config.host + (config.modelsVerifyKey ? config.modelsPath : config.path);
            if (!await ctx.ui.confirm("Verify provider key?", `${target} (${config.protocol}). ${config.modelsVerifyKey ? "Request the model list." : "One evaluation using " + loginModel + " may incur charges."}`)) return;
          }
          const login = await loginWithPrompt(ctx, { backend: typeof spec === "object" && loginModel ? { ...spec, defaultModel: loginModel } : spec });
          if (login === undefined) {
            const hint = action === "setup" && !route.config.local
              ? hintController.consume({ kind: "missing_cloud_key", backend: route.backend })
              : undefined;
            report(withOptionalLines("Login cancelled; nothing was saved.", hint));
            return;
          }
          if (isActive) {
            resetClient();
            callout = transitionCallout(callout, { type: "login_succeeded" }).state;
          }
          const proof = login.models === undefined ? "verified with one request" : `verified (${login.models} model${login.models === 1 ? "" : "s"} available)`;
          const nextStep = isActive
            ? (consent.status === "enabled" ? "" : " Run /typesafe enable to allow agent tool calls.")
            : ` ${BACKEND_ENV} is ${activeName}; set it to ${config.name ?? config.label} to send judgments there.`;
          report(`${config.label} key ${proof} and saved to ${login.path} with owner-only permissions.${nextStep}`);
          return;
        }
        if (action === "setup") {
          const budget = readiness.status === "ready" ? undefined : readiness.budget;
          if (route.config.local) {
            if (!readiness.auth.usable) {
              report("Warden-S1 local weights are not installed. Run /typesafe model download first, then /typesafe enable.", "warning");
              return;
            }
            report(`Warden-S1 local model is ready (no API key, $0). Run /typesafe test for one sample request or /typesafe enable to allow agent tool calls.${budget ? ` ${budget.message}` : ""}`, budget ? "warning" : "info");
            return;
          }
          const current = readiness.auth.kind === "environment" || readiness.auth.kind === "stored" ? `configured via ${readiness.auth.keyName}`
            : readiness.auth.kind === "unusable" ? `unusable — ${readiness.auth.reason}`
            : "missing";
          report(`Key ${current}. Run /typesafe test for one sample request or /typesafe enable to allow agent tool calls.${budget ? ` ${budget.message}` : ""}`, budget ? "warning" : "info");
          return;
        }
        if (action === "enable" || authorize) {
          if (route.config.local) {
            if (!readiness.auth.usable) {
              report("Run /typesafe model download first: local Warden-S1 weights are not installed.", "warning");
              return;
            }
          } else {
            if (readiness.auth.kind === "missing") {
              const hint = hintController.consume({ kind: "missing_cloud_key", backend: route.backend });
              report(withOptionalLines("Run /typesafe login first: no API key is configured.", hint), "warning");
              return;
            }
            if (readiness.auth.kind === "unusable") { report(`The stored key cannot be used. ${readiness.auth.reason}`, "warning"); return; }
          }
          const enabling = route;
          if (!authorize && mode.mode === "auto" && consent.status === "enabled") {
            report("Automatic collaboration is already enabled. Use /typesafe mode manual for session-only consent.");
            return;
          }
          const previous = consent;
          if (authorize) {
            const disclosure = `${route.consent.text} Provider: ${activeName}. Model: ${route.sentModel}. Allow proactive calls across all projects and future sessions, including headless runs. Gateway groups can use paid routes. /typesafe mode off revokes this permission.`;
            if (!await ctx.ui.confirm("Enable automatic TypeSafe collaboration?", disclosure) || route !== enabling || consent !== previous) return;
            const target = automatic(enabling);
            if (!matches(target, resolveSessionRoute({ [BACKEND_ENV]: activeName, [MODEL_ENV]: target.model }))) {
              report("Target changed. Select the provider and confirm again.", "warning");
              return;
            }
            if (!changeMode(target)) return;
            consent = transitionConsent(consent, { type: "enable" });
            report(`Mode: auto. Authorized ${activeName} / ${target.model} across sessions. /typesafe mode off revokes access.`);
          } else if (await ctx.ui.confirm("Enable TypeSafe for this session?", route.consent.text) && route === enabling && consent === previous) {
            if (mode.mode === "auto" && !changeMode({ mode: "manual" })) return;
            consent = transitionConsent(consent, { type: "enable" });
            report(`TypeSafe enabled. Up to ${DEFAULT_MAX_REQUESTS} attempts in this session; /typesafe disable stops future agent calls.`);
          }
          return;
        }
        const sending = route;
        let request = sample;
        if (action === "playground") {
          const text = await ctx.ui.editor("TypeSafe request JSON · edit state and questions", JSON.stringify(sample, null, 2));
          if (text === undefined) return;
          try { request = JSON.parse(text); } catch { report("Invalid JSON. Keep quoted strings on one line; nothing was sent.", "error"); return; }
        }
        const maxInputBytes = route.config.local ? LOCAL_MAX_INPUT_BYTES : DEFAULT_MAX_INPUT_BYTES;
        const validated = prepareEvaluationRequest(request, { maxInputBytes, limits: route.config.limits });
        if (sending !== route) return;
        const disclosure = validated.model ? consentFor(route.backend, validated.model) : route.consent;
        if (!await ctx.ui.confirm("Send this TypeSafe request?", disclosure.text) || route !== sending) return;
        const result = await getClient(route).evaluate(validated);
        callout = transitionCallout(callout, { type: "evaluate_succeeded" }).state;
        // Playground results stay out of LLM context; the agent tool returns its own results normally.
        pi.appendEntry("typesafe-result", result);
      } catch (error) {
        const safe = safeError(error, route.backend);
        const hint = !route.config.local
          ? (safe.code === "configuration" && authState({ backend: route.backend }).kind === "missing"
            ? hintController.consume({ kind: "missing_cloud_key", backend: route.backend })
            : isContextLimitError(safe)
              ? hintController.consume({ kind: "cloud_context_limit", backend: route.backend })
              : safe.code === "timeout"
                ? hintController.consume({ kind: "cloud_timeout", backend: route.backend })
                : undefined)
          : undefined;
        report(withOptionalLines(safe.message, hint), "error");
      }
    },
  });
}
