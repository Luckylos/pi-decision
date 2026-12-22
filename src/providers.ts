import { readFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { DECISIONS_BACKENDS, resolveBackend } from "./backends.js";
import type { BackendEndpoint, BackendSpec, TypeSafeBackend } from "./backends.js";
import { piDecisionDir } from "./credentials.js";
import { TypeSafeIntegrationError } from "./errors.js";
import { writeFileAtomicSync } from "./atomic.js";

function invalid(reason: string): never {
  throw new TypeSafeIntegrationError("configuration", "providers.json: " + reason);
}

function file() {
  const dir = piDecisionDir();
  if (!isAbsolute(dir)) invalid("Use an absolute Pi agent directory.");
  return join(dir, "providers.json");
}

function object(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function readConfig(): Record<string, unknown> {
  let config: unknown;
  try { config = JSON.parse(readFileSync(file(), "utf8")); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
    invalid("Cannot read user configuration. Check permissions and JSON syntax.");
  }
  if (!object(config) || !object(config.providers) || Object.keys(config).length !== 1) invalid("Expected a providers object.");
  return config.providers;
}

const fields = new Set(["host", "path", "protocol", "keyEnv", "defaultModel", "models", "modelsPath", "modelsField", "modelsIdField", "modelsVerifyKey", "limits"]);
function validate(entries: Record<string, unknown>) {
  const result = new Map<string, BackendEndpoint>();
  const keys = new Set(Object.values(DECISIONS_BACKENDS).map(entry => entry.keyEnv?.toUpperCase()));
  for (const [alias, entry] of Object.entries(entries)) {
    if (!/^[a-zA-Z][\w.-]{0,59}$/.test(alias) || alias in DECISIONS_BACKENDS) invalid("Use a unique non-built-in provider name.");
    if (!object(entry) || Object.keys(entry).some(field => !fields.has(field))) invalid("Unexpected field. Store secrets separately.");
    if (typeof entry.protocol !== "string" || typeof entry.path !== "string") invalid("Specify protocol and path.");
    for (const path of [entry.path, entry.modelsPath]) {
      if (path !== undefined && (typeof path !== "string" || !/^\/(?!\/)/.test(path) || /[\\\s]/.test(path) || new URL("https://example.org" + path).pathname !== path))
        invalid("Use an absolute endpoint path without query, fragment or traversal.");
    }
    if (entry.modelsVerifyKey && !entry.modelsPath) invalid("modelsVerifyKey requires modelsPath.");
    if (entry.models !== undefined) {
      if (!object(entry.models)) invalid("Expected models keyed by exact ID.");
      for (const [id, model] of Object.entries(entry.models)) {
        if (!id.trim() || id.length > 100 || !object(model) || Object.keys(model).some(key => key !== "stateFormat") ||
            (model.stateFormat !== undefined && model.stateFormat !== "native" && model.stateFormat !== "trajectory"))
          invalid("Invalid model ID or stateFormat.");
      }
    }
    const endpoint = { ...entry, label: alias } as BackendEndpoint;
    const key = resolveBackend(endpoint).keyEnv.toUpperCase();
    if (keys.has(key)) invalid("Each provider needs a dedicated keyEnv.");
    keys.add(key);
    result.set(alias, endpoint);
  }
  return result;
}

export function providerNames(): string[] {
  return [...validate(readConfig()).keys()];
}

/** Resolve a built-in name or a user-owned alias. Never read provider settings from the project. */
export function providerBackend(name: string): BackendSpec {
  if (Object.hasOwn(DECISIONS_BACKENDS, name)) return name as TypeSafeBackend;
  const endpoint = validate(readConfig()).get(name);
  if (!endpoint) throw new TypeSafeIntegrationError("configuration", `Unknown decision provider "${name}". Built-in providers: ${Object.keys(DECISIONS_BACKENDS).join(", ")}. See /decision provider list.`);
  return endpoint;
}

export function addProvider(alias: string, json: string) {
  let entry: unknown;
  try { entry = JSON.parse(json); } catch { invalid("Invalid provider JSON."); }
  const entries = readConfig();
  if (Object.hasOwn(entries, alias)) invalid("Provider already exists.");
  const providers = { ...entries, [alias]: entry };
  validate(providers);
  writeFileAtomicSync(file(), JSON.stringify({ providers }, null, 2) + "\n");
}
