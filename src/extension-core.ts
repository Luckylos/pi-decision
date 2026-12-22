import { isDeepStrictEqual } from "node:util";
import type { AgentToolResult, ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { Static } from "typebox";
import type { Text as PiText } from "@earendil-works/pi-tui";
import type { Questions } from "@typesafe-ai/sdk";
import { BACKEND_ENV } from "./backends.js";
import { DEFAULT_MAX_REQUESTS } from "./client.js";
import type { Evaluation } from "./client.js";
import { authState, describeAuth, isKeyRejection } from "./auth.js";
import { TypeSafeIntegrationError, isContextLimitError, safeError } from "./errors.js";
import { createWardenS1HintController } from "./hint.js";
import type { loginWithPrompt as PiLogin } from "./ui.js";
import { DEFAULT_MAX_INPUT_BYTES, LOCAL_MAX_INPUT_BYTES, evaluationSchema, normalizeEvaluationRequest, prepareEvaluationRequest } from "./schema.js";
import { createSession, deriveSessionReadiness } from "./access.js";
import { automaticGuidance, toolGuidance } from "./guidance.js";
import { registerCommands, withOptionalLines } from "./commands.js";
export { budgetBlockFor, deriveSessionReadiness, resolveSessionRoute } from "./access.js";
export type { BudgetBlock, ReadinessInput, RouteConsent, SessionReadiness, SessionRoute, ValidSessionRoute, InvalidSessionRoute } from "./access.js";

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

/** 0.7.0 reports a count it did not measure as null; name it instead of printing "null". */
const formatNumber = (count: number | null): string => (count === null ? "not reported" : String(count));

function format(result: Evaluation<Questions>, expanded = false): string {
  const lines = [`Decision · ${JSON.stringify(result.model)} · ${result.elapsedMs} ms`];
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
export default function decisionExtension(pi: ExtensionAPI, adapter: { Text: typeof PiText; loginWithPrompt: typeof PiLogin }): void {
  const { Text, loginWithPrompt } = adapter;
  let hiddenLoadout: string[] | undefined;
  const session = createSession((hide) => {
    if (!hide && !hiddenLoadout) return;
    try {
      const active = pi.getActiveTools();
      // Restore only if the host has not changed the remaining tool list.
      if (hiddenLoadout && !isDeepStrictEqual(active, hiddenLoadout)) hiddenLoadout = undefined;
      if (hide && active.includes("decision_evaluate")) {
        const remaining = active.filter(name => name !== "decision_evaluate");
        pi.setActiveTools(remaining);
        hiddenLoadout = [...remaining];
      } else if (!hide && hiddenLoadout) {
        pi.setActiveTools([...active, "decision_evaluate"]);
        hiddenLoadout = undefined;
      }
    } catch {
      // Some hosts have no active-tool API. Execution still checks the saved mode.
    }
  });
  let callout: CalloutState = { status: "healthy" };
  const hintController = createWardenS1HintController();
  const notifyInfo = (ctx: ExtensionContext | undefined, text: string) => {
    try {
      if (ctx?.hasUI) ctx.ui.notify(text, "info");
      else pi.sendMessage({ customType: "decision-status", content: text, display: true });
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
      else pi.sendMessage({ customType: "decision-status", content: text, display: true });
    } catch {
      // Reporting must never replace the failure it describes, and a headless run may have no message channel.
    }
  };

  pi.on("session_start", async (_event, ctx) => {
    const access = session.start();
    const { route, mode } = session;
    callout = transitionCallout(callout, { type: "session_start" }).state;
    // An enabled extension with no usable key used to look exactly like a working one. Say it at startup; an
    // unverified-but-present key stays quiet, because the first request is what proves it.
    const readiness = deriveSessionReadiness({ route, access });
    if (mode.mode === "blocked" || (mode.mode === "on" && access === "deny")) {
      callOut(ctx, "start:mode", "Decision authorization could not be restored. Check /decision status and confirm the target with /decision on or reset with /decision manual.");
    } else if (readiness.status === "invalid_backend") {
      callOut(ctx, "start:backend", `${readiness.error} Judgments will fail until ${BACKEND_ENV} names a valid backend or is unset.`);
    } else if (access === "allow" && readiness.status === "blocked_auth") {
      const hint = !readiness.route.config.local && readiness.auth.kind === "missing"
        ? hintController.consume({ kind: "missing_cloud_key", backend: readiness.route.backend })
        : undefined;
      callOut(ctx, `start:${readiness.authReport.level}`, withOptionalLines(`Decision is enabled but judgments will fail. ${readiness.authReport.text}`, hint));
    }
  });

  // Pi may cache the tool description before the operator selects a route.
  pi.on("before_agent_start", (event) => {
    const access = session.check();
    const { mode, route, priorAttempts, client } = session;
    if (mode.mode !== "on") return;
    try {
      if (!pi.getActiveTools().includes("decision_evaluate")) return;
    } catch {
      return; // No reliable tool list: do not encourage a possibly filtered tool.
    }
    const ready = access === "allow" &&
      priorAttempts + (client?.getUsage().requestsStarted ?? 0) < DEFAULT_MAX_REQUESTS &&
      deriveSessionReadiness({ route, access, spend: client?.getSpend() }).status === "ready";
    const guidance = ready && route.status === "valid"
      ? automaticGuidance(route.config)
      : "Do not call decision_evaluate. Continue independently.";
    return { systemPrompt: event.systemPrompt + "\n\n" + guidance };
  });

  pi.registerEntryRenderer<Evaluation<Questions>>("decision-result", (entry, { expanded }) => new Text(entry.data ? format(entry.data, expanded) : "Decision · no result", 0, 0));

  pi.registerTool({
    name: "decision_evaluate",
    label: "Decision",
    exposure: "model-only",
    ...toolGuidance,
    parameters: evaluationSchema,
    // Pi validates against `parameters` after this hook; the cast only names the schema's type.
    prepareArguments: args => normalizeEvaluationRequest(args) as Static<typeof evaluationSchema>,
    async execute(_id, params, signal, _onUpdate, ctx): Promise<AgentToolResult<Evaluation<Questions>>> {
      const access = session.check();
      const { route: validRoute, mode } = session;
      if (validRoute.status === "invalid") throw new TypeSafeIntegrationError("configuration", validRoute.error);
      if (access === "deny")
        throw new TypeSafeIntegrationError("configuration", "Decision is disabled. Check /decision status.");
      if (access === "confirm" && !ctx?.hasUI)
        throw new TypeSafeIntegrationError("configuration", "Manual mode requires interactive confirmation.");
      const maxInputBytes = validRoute.config.local ? LOCAL_MAX_INPUT_BYTES : DEFAULT_MAX_INPUT_BYTES;
      try {
        // The tool admits through the same rule as the library; evaluate() re-runs it idempotently.
        const request = prepareEvaluationRequest(access === "confirm" ? structuredClone(params) : params, { maxInputBytes, limits: validRoute.config.limits });
        if (request.model !== undefined && request.model !== validRoute.sentModel)
          throw new TypeSafeIntegrationError("configuration", "Select this model with /decision model use <id> first.");
        if (access === "confirm") {
          const preview = JSON.stringify(request, null, 2);
          const size = (Buffer.byteLength(JSON.stringify(request)) / 1024).toFixed(2);
          const summary = `${validRoute.config.name ?? validRoute.config.label} / ${validRoute.sentModel} · ${Object.keys(request.questions).length} questions · ${size} KiB\n${validRoute.consent.text}`;
          const hasSelector = typeof ctx.ui.select === "function";
          const allowed = hasSelector
            ? await ctx.ui.select(summary, ["Cancel", "Review input", "Allow once"])
            : "Review input";
          if (allowed === "Review input" && hasSelector) await ctx.ui.editor("Review only · edits are discarded", preview);
          const approved = allowed === "Allow once" || (allowed === "Review input" &&
            await ctx.ui.confirm("Allow this request once?", hasSelector ? summary : summary + "\n" + preview));
          if (!approved) throw new TypeSafeIntegrationError("configuration", "Decision request declined.");
        }
        if (signal?.aborted || (access === "confirm" && !session.canSend(validRoute, mode)))
          throw new TypeSafeIntegrationError("configuration", "Decision request cancelled or disabled. Check /decision status.");
        const result = await session.getClient(validRoute).evaluate(request, signal ? { signal } : {});
        session.lastCost = result.reportedCostUsd;

        callout = transitionCallout(callout, { type: "evaluate_succeeded" }).state;
        return { content: [{ type: "text", text: JSON.stringify(result) }], details: result };
      } catch (error) {
        const safe = safeError(error, validRoute.backend);
        // A 401 is about the key, so it outlives this call and is called out once; a 403 refuses one request and is
        // only thrown. The client recorded the failure before throwing, so describeAuth describes that failure.
        if (isKeyRejection(safe.status)) {
          const auth = describeAuth(authState({ backend: validRoute.backend }));
          callOut(ctx, `run:${safe.code}:${safe.status ?? ""}`, `${auth.text} Judgments will fail until the key is fixed.`);
        } else if (safe.code === "configuration" && mode.mode === "on") {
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
      const { route } = session;
      const target = route.status === "valid" && route.config.local ? "local 127.0.0.1" : "external request";
      return new Text(`Decision · ${Object.keys(args.questions ?? {}).length} questions · ${target}`, 0, 0);
    },
    renderResult(result, { expanded, isPartial }) {
      if (isPartial) return new Text("Decision · waiting for response", 0, 0);
      if (!result.details?.answers) return new Text(result.content.filter(part => part.type === "text").map(part => part.text).join("\n"), 0, 0);
      return new Text(format(result.details, expanded), 0, 0);
    },
  });

  registerCommands(pi, session, loginWithPrompt, hintController, () => {
    callout = transitionCallout(callout, { type: "evaluate_succeeded" }).state;
  });
}
