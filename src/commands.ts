import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { BACKEND_ENV, DEFAULT_BACKEND, DECISIONS_BACKENDS, MODEL_ENV, backendHost, resolveBackend } from "./backends.js";
import { automatic, readMode, selection } from "./mode.js";
import { addProvider, providerBackend, providerNames } from "./providers.js";
import type { TypeSafeBackend } from "./backends.js";
import { DEFAULT_MAX_REQUESTS } from "./client.js";
import { authState, clearAuthState } from "./auth.js";
import { clearStoredApiKey, credentialsPath } from "./credentials.js";
import { isContextLimitError, safeError } from "./errors.js";
import { WARDEN_S1_CREDIT, type createWardenS1HintController } from "./hint.js";
import { MOCK_WEIGHTS_ENV, downloadWardenS1, formatDownloadProgress, getWardenS1Status } from "./local-model.js";
import type { loginWithPrompt as PiLogin } from "./ui.js";
import { DEFAULT_MAX_INPUT_BYTES, LOCAL_MAX_INPUT_BYTES, prepareEvaluationRequest } from "./schema.js";
import { getWardenS1DaemonStatus } from "./warden-s1-daemon.js";
import { currentTarget, deriveSessionReadiness, resolveSessionRoute } from "./access.js";
import type { DecisionSession, ValidSessionRoute } from "./access.js";

/** The status line naming the backend, its host, and its key variable; the model is stated once, by `Model:` or the consent sentence. */
function backendLine(route: ValidSessionRoute): string {
  if (route.config.protocol) return `${route.config.label} backend: ${route.config.host}${route.config.path} (${route.config.protocol}), key from ${route.config.keyEnv}.`;
  if (route.config.local) {
    return `${route.config.label} backend: ${backendHost(route.backend)} (local daemon, no API key, $0).`;
  }
  return `${route.config.label} backend: ${backendHost(route.backend)}, key from ${route.config.keyEnv}.`;
}

export function withOptionalLines(...lines: readonly (string | undefined)[]): string {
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

export function registerCommands(
  pi: ExtensionAPI, session: DecisionSession, loginWithPrompt: typeof PiLogin,
  hintController: ReturnType<typeof createWardenS1HintController>, recovered: () => void,
) {
  const { canSend, getClient, resetClient } = session;
  let activeDownload: { line: string } | undefined;
  const actions = ["on", "manual", "off", "login", "logout", "setup", "status", "test", "playground", "model", "models", "provider", "providers", "help"];
  const cloudBackends = (Object.keys(DECISIONS_BACKENDS) as TypeSafeBackend[]).filter(name => !DECISIONS_BACKENDS[name].local);
  const aliases = () => {
    try { return providerNames(); } catch { return []; } // /providers reports invalid configuration.
  };
  const modelSubcommands = ["status", "download"] as const;
  pi.registerCommand("decision", {
    description: "Decision modes, providers, models, login, usage, test and playground",
    getArgumentCompletions(prefix) {
      const { route } = session;
      const [verb, ...rest] = prefix.split(/\s+/);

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
      const access = session.check();
      const { route, mode, client, lastCost, priorAttempts } = session;
      const status = access === "allow" ? "enabled" : access === "confirm" ? "on demand" : "disabled";
      const [action = "status", ...rest] = args.trim().split(/\s+/).filter(Boolean);
      const backendArg = rest[0];
      const backendChoices = cloudBackends.join(", ");
      const report = (text: string, level: "info" | "warning" | "error" = "info") => {
        if (ctx.hasUI) ctx.ui.notify(text, level);
        else pi.sendMessage({ customType: "decision-status", content: text, display: true });
      };
      function changeMode(next: Parameters<DecisionSession["change"]>[0], selected?: ValidSessionRoute) {
        if (session.change(next, selected)) return true;
        report("Tool calls stopped for this session. Cannot save Decision mode. Check directory permissions before restarting, as previous consent may still be saved.", "error");
        return false;
      }
      const selectModel = action === "model" && backendArg && !["status", "download"].includes(backendArg);
      const authorize = action === "on";
      if (authorize || action === "manual" || action === "off") {
        if (rest.length) { report("Usage: /decision on | manual | off", "warning"); return; }
        if (!ctx.hasUI) { report("Changing mode requires interactive Pi.", "warning"); return; }
        if (!authorize) {
          if (changeMode({ mode: action, ...selection(route) })) {
            report(`Mode: ${action}. Automatic access revoked. ${action === "off" ? "In-flight requests are not cancelled." : "Each tool request requires confirmation."}`);
          }
          return;
        }
      }

      if (action === "help" || !actions.includes(action)) {
        const usageLine = `Usage: /decision on | manual | off | login | logout | setup | status | test | playground | model [status | download | <id>] | providers | provider add [alias] | provider use <name> [model] | models | help. login and logout take a cloud backend name: ${backendChoices}. Set ${BACKEND_ENV}=warden-s1 for local offline evaluations.`;
        report(withOptionalLines(usageLine, WARDEN_S1_CREDIT), action === "help" ? "info" : "warning");
        return;
      }
      const offline = mode.mode === "off" || mode.mode === "blocked";
      if (offline && !authorize && !["status", "logout", "providers", "provider", "models"].includes(action) && !selectModel) {
        report("Decision is disabled. Use /decision manual or /decision on.", "warning");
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
            const { config, sentModel } = route;
            const listed = [sentModel, ...Object.keys(config.models ?? {})];
            if (!offline && (!config.protocol || config.modelsPath)) {
              if (!config.local && !await ctx.ui.confirm("Request model list?", `Send credentials to ${config.host}${config.modelsPath ?? "/v1/models"}?`)) return;
              if (!canSend(route, mode)) return;
              listed.push(...await getClient(route).listModels());
              if (session.route !== route) return;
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
            report(`Saved ${alias}. Select with /decision provider use ${alias} [model].`);
            return;
          }
          const alias = selectModel && route.status === "valid" ? route.config.name ?? route.config.label
            : backendArg === "use" ? rest[1] : undefined;
          if (!alias) { report("Usage: /decision provider use <alias> [model]", "warning"); return; }
          const selected = selectModel ? (backendArg === "use" && rest[1] ? rest[1] : backendArg) : rest[2];
          const next = resolveSessionRoute({ [BACKEND_ENV]: alias, [MODEL_ENV]: selected });
          if (next.status === "invalid") { report(next.error, "warning"); return; }
          if (mode.mode === "blocked") { report("Reset Decision with /decision off or /decision manual first.", "warning"); return; }
          if (!changeMode({ mode: mode.mode === "off" ? "off" : "manual", ...selection(next) }, next)) return;
          report(`${backendLine(next)} Model: ${next.sentModel}. Mode: ${session.mode.mode}.`);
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
                ? `incomplete (${mib(modelStatus.downloadedBytes)} of ${mib(modelStatus.totalBytes)} MiB; /decision model download resumes it)`
                : `not downloaded (${modelStatus.expectedMib} MiB; run /decision model download)`;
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
              if (ctx.hasUI) ctx.ui.setStatus?.("decision-model", tracker.line);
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
              report(`Warden-S1 download failed: ${error instanceof Error ? error.message : String(error)}. Run /decision model download to resume.`, "warning");
            },
          ).finally(() => {
            if (activeDownload === tracker) activeDownload = undefined;
            if (ctx.hasUI) ctx.ui.setStatus?.("decision-model", undefined);
          });
          if (ctx.hasUI) {
            report(`Downloading Warden-S1 (${current.runtime}, ~${current.expectedMib} MiB) into ${current.modelDir}...`, "info");
            void run;
          } else {
            await run;
          }
          return;
        }
        report(withOptionalLines("Usage: /decision model status | download.", WARDEN_S1_CREDIT), "warning");
        return;
      }
      if (action === "status") {
        const spend = client?.getSpend();
        const readiness = deriveSessionReadiness({ route, access, spend });
        const attempts = spend
          ? `Session ${priorAttempts + spend.session.requestsStarted}/${DEFAULT_MAX_REQUESTS} attempts, ${spend.session.requestsSucceeded} successful, ${spend.session.requestsFailed} failed, ${spend.session.inputTokens} input tokens (~$${spend.session.estimatedUsd.toFixed(4)}).`
          : `Session ${priorAttempts}/${DEFAULT_MAX_REQUESTS} attempts; no client yet for this route.`;
        const today = spend
          ? `Today ${spend.today.requestsStarted} requests (${spend.today.requestsSucceeded} ok, ${spend.today.requestsFailed} failed), ${spend.today.inputTokens} input tokens, ~$${spend.today.estimatedUsd.toFixed(4)}.`
          : "";
        if (readiness.status === "invalid_backend") {
          const summary = [
            `Decision: ${status}. Mode: ${mode.mode}.`,
            `Backend: ${BACKEND_ENV} is invalid — ${readiness.error} Judgments will fail.`,
            attempts,
            "Session limits reset on session start/reload; daily counters persist and caps come from client options or PI_DECISION_MAX_* environment variables.",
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
          `Decision: ${status}. Mode: ${mode.mode}.`,
          mode.mode === "manual" ? "Authorization: Per request. Collaboration: On demand."
            : access === "allow" ? "Authorization: Granted. Collaboration: Automatic."
            : "Authorization: Revoked. Collaboration: Disabled.",
          `Provider: ${readiness.route.config.name ?? readiness.route.config.label}. Protocol: ${readiness.route.config.protocol ?? "built-in"}. Endpoint: ${readiness.route.config.host}${readiness.route.config.path ?? ""}.`,
          `Last reported cost: ${lastCost === undefined ? "Unknown" : "$" + lastCost}.`,
          backendLine(readiness.route),
          readiness.authReport.text,
          attempts,
          today,
          budget?.message ?? "",
          version,
          readiness.route.backend === DEFAULT_BACKEND ? "" : `Set ${MODEL_ENV} to send another model.`,
          "Session limits reset on session start/reload; daily counters persist and caps come from client options or PI_DECISION_MAX_* environment variables.",
          readiness.route.consent.text,
        ].filter((part) => part !== "").join(" ");
        report(withOptionalLines(summary, hint, WARDEN_S1_CREDIT), readiness.status === "blocked_auth" || readiness.status === "blocked_budget" ? "warning" : "info");
        return;
      }
      // Invalid route carries no backend id: decline every command that would touch keys, consent, or the API.
      if (route.status === "invalid") {
        if (action === "login" || action === "logout") {
          report(`${route.error} No key change fixes that, so /decision ${action} does nothing: fix or unset ${BACKEND_ENV} first.`, "warning");
        } else {
          report(`${route.error} /decision ${action} cannot run until ${BACKEND_ENV} names a valid backend or is unset.`, "warning");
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
          // A stale session may have lost its local grant since the provider was re-authorized.
          const saved = readMode();
          if (saved.mode === "on" && saved.provider === (config.name ?? config.label) &&
              !changeMode({ mode: "manual", provider: saved.provider, model: saved.model })) return;
          const removed = clearStoredApiKey(spec);
          const env = process.env[config.keyEnv]?.trim();
          clearAuthState(spec);
          if (isActive) {
            resetClient();
          }

          const tail = env
            ? ` ${config.keyEnv} is still set in the environment and takes precedence over a stored key.`
            : (isActive ? " No stored key remains for this provider." : "");
          report(`${removed ? `Removed the stored ${config.label} key at ${credentialsPath()}.` : `No stored ${config.label} key to remove.`}${tail}`);
          return;
        }
        if (action === "login" && config.local) {
          report(`${config.label} runs locally on 127.0.0.1 and does not use an API key. Run /decision model download to install local weights or /decision model status to check it.`);
          return;
        }
        if (!ctx.hasUI) {
          if (config.local) {
            report("This command needs interactive Pi. Use /decision on interactively before headless local use.", "warning");
            return;
          }
          const hint = !route.config.local && authState({ backend: route.backend }).kind === "missing"
            ? hintController.consume({ kind: "missing_cloud_key", backend: route.backend })
            : undefined;
          report(withOptionalLines("This command needs interactive Pi. Authorize headless use with /decision on first.", hint), "warning");
          return;
        }
        const readiness = deriveSessionReadiness({ route, access, spend: client?.getSpend() });
        if (readiness.status === "invalid_backend") {
          report(`${readiness.error} /decision ${action} cannot run until ${BACKEND_ENV} names a valid backend or is unset.`, "warning");
          return;
        }
        if (action === "login" || (action === "setup" && !route.config.local && readiness.auth.kind === "missing")) {
          // The one rule for every backend: the stored key is used unless the backend's variable is set, and then it wins.
          if (process.env[config.keyEnv]?.trim()) {
            report(`${config.keyEnv} is set in the environment and takes precedence over a stored key. Unset it before using /decision login.`, "warning");
            return;
          }
          const loginModel = isActive ? route.sentModel : config.defaultModel;
          if (config.protocol) {
            if (!loginModel) { report("Select a provider and model before logging in.", "warning"); return; }
            const target = config.host + (config.modelsVerifyKey ? config.modelsPath : config.path);
            if (!await ctx.ui.confirm("Verify provider key?", `${target} (${config.protocol}). ${config.modelsVerifyKey ? "Request the model list." : "One evaluation using " + loginModel + " may incur charges."}`)) return;
          }
          if (!canSend(route, mode)) return;
          const login = await loginWithPrompt(ctx, { canVerify: () => canSend(route, mode), backend: typeof spec === "object" && loginModel ? { ...spec, defaultModel: loginModel } : spec });
          if (login === undefined) {
            const hint = action === "setup" && !route.config.local
              ? hintController.consume({ kind: "missing_cloud_key", backend: route.backend })
              : undefined;
            report(withOptionalLines("Login cancelled; nothing was saved.", hint));
            return;
          }
          if (isActive) {
            resetClient();
            recovered();
          }
          const proof = login.models === undefined ? "verified with one request" : `verified (${login.models} model${login.models === 1 ? "" : "s"} available)`;
          const nextStep = isActive
            ? (access === "allow" ? "" : " Run /decision on to authorize automatic collaboration.")
            : ` ${BACKEND_ENV} is ${activeName}; set it to ${config.name ?? config.label} to send judgments there.`;
          report(`${config.label} key ${proof} and saved to ${login.path} with owner-only permissions.${nextStep}`);
          return;
        }
        if (action === "setup") {
          const budget = readiness.status === "ready" ? undefined : readiness.budget;
          if (route.config.local) {
            if (!readiness.auth.usable) {
              report("Warden-S1 local weights are not installed. Run /decision model download first, then /decision on.", "warning");
              return;
            }
            report(`Warden-S1 local model is ready (no API key, $0). Run /decision test for one sample request or /decision on to authorize automatic collaboration.${budget ? ` ${budget.message}` : ""}`, budget ? "warning" : "info");
            return;
          }
          const current = readiness.auth.kind === "environment" || readiness.auth.kind === "stored" ? `configured via ${readiness.auth.keyName}`
            : readiness.auth.kind === "unusable" ? `unusable — ${readiness.auth.reason}`
            : "missing";
          report(`Key ${current}. Run /decision test for one sample request or /decision on to authorize automatic collaboration.${budget ? ` ${budget.message}` : ""}`, budget ? "warning" : "info");
          return;
        }
        if (authorize) {
          if (route.config.local) {
            if (!readiness.auth.usable) {
              report("Run /decision model download first: local Warden-S1 weights are not installed.", "warning");
              return;
            }
          } else {
            if (readiness.auth.kind === "missing") {
              const hint = hintController.consume({ kind: "missing_cloud_key", backend: route.backend });
              report(withOptionalLines("Run /decision login first: no API key is configured.", hint), "warning");
              return;
            }
            if (readiness.auth.kind === "unusable") { report(`The stored key cannot be used. ${readiness.auth.reason}`, "warning"); return; }
          }
          const disclosure = `${route.consent.text} Provider: ${activeName}. Model: ${route.sentModel}. Allow proactive calls across all projects and future sessions, including headless runs. Gateway groups can use paid routes. /decision off revokes this permission.`;
          if (!await ctx.ui.confirm("Enable automatic Decision collaboration?", disclosure) ||
              !session.unchanged(route, mode)) return;
          if (!currentTarget(route)) {
            report("Target changed. Select the provider and confirm again.", "warning");
            return;
          }
          const target = automatic(route);
          if (!changeMode(target)) return;
          report(`Mode: on. Authorized ${activeName} / ${target.model} across sessions. /decision off revokes access.`);
          return;
        }
        let request = sample;
        if (action === "playground") {
          const text = await ctx.ui.editor("Decision request JSON · edit state and questions", JSON.stringify(sample, null, 2));
          if (text === undefined) return;
          try { request = JSON.parse(text); } catch { report("Invalid JSON. Keep quoted strings on one line; nothing was sent.", "error"); return; }
        }
        if (session.route !== route) return;
        const maxInputBytes = route.config.local ? LOCAL_MAX_INPUT_BYTES : DEFAULT_MAX_INPUT_BYTES;
        const validated = prepareEvaluationRequest(request, { maxInputBytes, limits: route.config.limits });
        if (validated.model !== undefined && validated.model !== route.sentModel) {
          report("Select this model with /decision model first.", "warning");
          return;
        }
        const disclosure = route.consent;
        if (!await ctx.ui.confirm("Send this Decision request?", disclosure.text) || !canSend(route, mode)) return;
        const result = await getClient(route).evaluate(validated);
        session.lastCost = result.reportedCostUsd;
        recovered();
        // Playground results stay out of LLM context; the agent tool returns its own results normally.
        pi.appendEntry("decision-result", result);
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
