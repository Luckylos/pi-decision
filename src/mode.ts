import { readFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { writeFileAtomicSync } from "./atomic.js";
import { piDecisionDir } from "./credentials.js";
import type { SessionRoute, ValidSessionRoute } from "./access.js";

export type Mode = ({ mode: "manual" | "off" } & Partial<Selection>) | ReturnType<typeof automatic> | { mode: "blocked" };

export function selection(route: SessionRoute) {
  if (route.status === "invalid") return {};
  return { provider: route.config.name ?? route.config.label, model: route.sentModel };
}

type Selection = { provider: string; model: string };

export function automatic({ config, sentModel }: ValidSessionRoute) {
  return {
    mode: "on" as const,
    provider: config.name ?? config.label,
    model: sentModel,
    authorization: {
      provider: config.name ?? config.label,
      model: sentModel,
      host: config.host,
      path: config.path ?? null,
      modelsPath: config.modelsPath ?? null,
      protocol: config.protocol ?? null,
      keyEnv: config.keyEnv,
      stateFormat: config.models?.[sentModel]?.stateFormat ?? "native",
    },
  };
}

export function matches(mode: Mode, route: SessionRoute): boolean {
  return mode.mode === "on" && route.status === "valid" && isDeepStrictEqual(mode, automatic(route));
}

function modeFile() {
  const dir = piDecisionDir();
  if (!isAbsolute(dir)) throw new Error("Use an absolute Pi agent directory.");
  return join(dir, "mode.json");
}

export function readMode(): Mode {
  try {
    const saved = JSON.parse(readFileSync(modeFile(), "utf8"));
    const selected = typeof saved?.provider === "string" && saved.provider.trim() === saved.provider && saved.provider &&
      typeof saved.model === "string" && saved.model.trim() === saved.model && saved.model;
    if (saved?.mode === "manual" || saved?.mode === "off") {
      if (selected && Object.keys(saved).length === 3) return saved;
      if (Object.keys(saved).length === 1) return { mode: saved.mode };
    }
    // Only exact equality with a freshly resolved target grants automatic access.
    if (saved?.mode === "on" && selected && saved.authorization) return saved;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { mode: "manual" };
  }
  return { mode: "blocked" };
}

export function saveMode(mode: Exclude<Mode, { mode: "blocked" }>) {
  writeFileAtomicSync(modeFile(), JSON.stringify(mode, null, 2) + "\n");
}
