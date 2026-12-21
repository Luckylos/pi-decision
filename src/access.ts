import { isDeepStrictEqual } from "node:util";
import { BACKEND_ENV, DEFAULT_BACKEND, MODEL_ENV, backendHost, modelFromEnvironment, resolveBackend, sentModelId } from "./backends.js";
import { automatic, matches, readMode, saveMode } from "./mode.js";
import type { Mode } from "./mode.js";
import { providerBackend } from "./providers.js";
import type { BackendSpec, ResolvedBackend } from "./backends.js";
import { createTypeSafe, DEFAULT_MAX_REQUESTS } from "./client.js";
import type { SpendReport, TypeSafe } from "./client.js";
import { authState, describeAuth } from "./auth.js";
import type { AuthReport, AuthState } from "./auth.js";
import { TypeSafeIntegrationError, safeError } from "./errors.js";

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

export type Access = "allow" | "confirm" | "deny";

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
  readonly access: Access;
  readonly auth?: AuthState | undefined;
  readonly spend?: SpendReport | undefined;
  readonly maxRequests?: number | undefined;
}

/** The disclosure uses the exact model and endpoint resolved for the client. */
function consentFor(backend: BackendSpec, config: ResolvedBackend, sentModel: string, hasOverride: boolean): RouteConsent {
  if (typeof backend !== "string") {
    return { namesModel: true, text: `Submitted state and questions will be sent to ${config.host}${config.path} (${config.protocol}) as model ${JSON.stringify(sentModel)} and may incur charges. Do not include secrets.` };
  }
  const namesModel = backend !== DEFAULT_BACKEND || hasOverride;
  if (!namesModel) return { text: fixedDisclosure, namesModel };
  if (config.local) {
    return {
      text: `Submitted state and questions stay on ${backendHost(backend)} (${config.label} local daemon) as model ${JSON.stringify(sentModel)} with $0 spend, no API key, and no external data transmission. The extension does not collect files or conversation history. Results are model judgments, not proof or authorization.`,
      namesModel,
    };
  }
  return {
    text: `Submitted state and questions will be sent to ${backendHost(backend)} (${config.label}) as model ${JSON.stringify(sentModel)} and may incur charges. Do not include secrets. The extension does not collect files or conversation history. Results are model judgments, not proof or authorization.`,
    namesModel,
  };
}

/** Parse route once at load so an invalid PI_DECISION_BACKEND carries no backend id and cannot fall back to api.typesafe.ai. */
export function resolveSessionRoute(env: NodeJS.ProcessEnv = process.env): SessionRoute {
  try {
    const backend = providerBackend(env[BACKEND_ENV]?.trim() || DEFAULT_BACKEND);
    const model = modelFromEnvironment(env);
    const config = resolveBackend(backend);
    const sentModel = typeof backend === "string" ? sentModelId(backend, model) : model ?? config.defaultModel;
    if (!sentModel || sentModel.length > 100 || /[\x00-\x1f\x7f]/.test(sentModel)) {
      throw new TypeSafeIntegrationError("configuration", "Specify a valid model ID with /decision provider use <alias> <model>.");
    }
    return {
      status: "valid",
      backend,
      config,
      model,
      sentModel,
      consent: consentFor(backend, config, sentModel, model !== undefined),
    };
  } catch (error) {
    return { status: "invalid", error: safeError(error).message };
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
  if (input.access === "deny") {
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

export function currentTarget(target: ValidSessionRoute) {
  const snapshot = automatic(target);
  return matches(snapshot, resolveSessionRoute({ [BACKEND_ENV]: snapshot.provider, [MODEL_ENV]: snapshot.model }));
}

/** One session owns its route, grant and attempt counter. Never adopt another session's grant. */
export function createSession(syncVisibility: (hidden: boolean) => void) {
  let mode = readMode();
  function startupRoute() {
    if (mode.mode === "blocked" || !mode.provider) return resolveSessionRoute();
    const override = process.env[BACKEND_ENV]?.trim();
    return resolveSessionRoute({
      [BACKEND_ENV]: override || mode.provider,
      [MODEL_ENV]: modelFromEnvironment() ?? (override && override !== mode.provider ? undefined : mode.model),
    });
  }
  let route = startupRoute();
  let lastCost: number | undefined;
  let priorAttempts = 0;
  function resetClient() {
    priorAttempts += client?.getUsage().requestsStarted ?? 0;
    client = undefined;
  }
  let client: TypeSafe | undefined;
  const getClient = (valid: ValidSessionRoute): TypeSafe => {
    if (priorAttempts >= DEFAULT_MAX_REQUESTS) throw new TypeSafeIntegrationError("budget", "Session attempt limit reached.");
    return client ??= createTypeSafe({ backend: valid.backend, maxRequests: DEFAULT_MAX_REQUESTS - priorAttempts,
      ...(valid.model === undefined ? {} : { model: valid.model }) });
  };

  function visibility() {
    syncVisibility(mode.mode === "off" || mode.mode === "blocked");
  }

  function accessForRoute(): Access {
    if (mode.mode === "manual") return "confirm";
    return matches(mode, route) ? "allow" : "deny";
  }

  function check(): Access {
    const saved = readMode();
    if (!isDeepStrictEqual(mode, saved)) {
      mode = saved.mode === "off" ? saved : { mode: "blocked" };
    }
    visibility();
    const access = accessForRoute();
    if (access === "allow" && (route.status !== "valid" || !currentTarget(route))) return "deny";
    return access;
  }

  function canSend(target: ValidSessionRoute, expected: Mode) {
    if (route !== target || mode !== expected) return false;
    const access = check();
    return access === "allow" || (access === "confirm" && currentTarget(target));
  }

  function unchanged(target: ValidSessionRoute, expected: Mode) {
    return route === target && mode === expected && isDeepStrictEqual(readMode(), expected);
  }

  function change(next: Parameters<typeof saveMode>[0], selected?: ValidSessionRoute) {
    try {
      saveMode(next);
      mode = next;
      if (selected) {
        route = selected;
        lastCost = undefined;
        resetClient();
      }
    } catch {
      mode = { mode: "blocked" };
      return false;
    } finally {
      visibility();
    }
    return true;
  }

  return {
    start() {
      mode = readMode();
      route = startupRoute();
      lastCost = undefined;
      priorAttempts = 0;
      client = undefined;
      visibility();
      return accessForRoute();
    },
    get mode() { return mode; },
    get route() { return route; },
    get priorAttempts() { return priorAttempts; },
    get client() { return client; },
    get lastCost() { return lastCost; },
    set lastCost(value: number | undefined) { lastCost = value; },
    check, canSend, unchanged, change, getClient, resetClient,
  };
}

export type DecisionSession = ReturnType<typeof createSession>;
