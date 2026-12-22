import type { SessionRoute } from "./access.js";
import { DECISIONS_BACKENDS, resolveBackend } from "./backends.js";
import { providerBackend, providerNames } from "./providers.js";

const commands = {
  "on": "Allow automatic collaboration",
  "manual": "Confirm each request",
  "off": "Disable Decision network requests",
  "status": "Show selection, authorization and usage",
  "provider": "List providers",
  "provider list": "List providers",
  "provider add [alias]": "Configure a provider",
  "provider use <alias> [model]": "Select a provider and optional model",
  "model": "List models",
  "model list": "List models",
  "model use <id>": "Select an exact model ID",
  "model local status": "Check Warden-S1",
  "model local download": "Download Warden-S1 weights",
  "login [provider]": "Verify and save a key",
  "logout [provider]": "Remove a stored key",
  "test": "Send a sample request",
  "playground": "Edit and send a request",
  "help": "Show command usage",
};
const patterns = Object.entries(commands).map(([form, description]) => ({ parts: form.split(" "), description }));
export const usage = "Usage: /decision " + Object.keys(commands).join(" | ");

function matches(part: string, word?: string) {
  return part.startsWith("[") || (part.startsWith("<") ? !!word : part === word);
}

export function validCommand(words: string[]): boolean {
  return patterns.some(({ parts }) => words.length <= parts.length && parts.every((part, i) => matches(part, words[i])));
}

// Completion is local only. Unknown models can still be entered by hand.
function options(part: string, words: string[], route: SessionRoute): string[] {
  if (part === "[alias]") return [];
  if (part === "<alias>" || part === "[provider]") {
    const names = Object.entries(DECISIONS_BACKENDS).filter(([, config]) => part === "<alias>" || !config.local).map(([name]) => name);
    try { return names.concat(providerNames()); } catch { return names; }
  }
  if (part === "<id>") return route.status === "valid" ? [route.sentModel, ...Object.keys(route.config.models ?? {})] : [];
  if (part === "[model]") {
    try {
      const config = resolveBackend(providerBackend(words[2]!));
      return [...(config.defaultModel ? [config.defaultModel] : []), ...Object.keys(config.models ?? {})];
    } catch { return []; }
  }
  return [part];
}

export function completeCommand(prefix: string, route: SessionRoute) {
  const words = prefix.trimStart().split(/\s+/);
  const typed = words.pop()!;
  const items = new Map<string, string>();
  for (const { parts, description } of patterns) {
    const next = parts[words.length];
    if (!next || !words.every((word, i) => matches(parts[i]!, word))) continue;
    for (const label of options(next, words, route)) {
      if (label.startsWith(typed) && !items.has(label)) items.set(label, next === "local" ? "Manage Warden-S1" : description);
    }
  }
  return items.size ? [...items].map(([label, description]) => ({ label, description, value: [...words, label].join(" ") })) : null;
}
