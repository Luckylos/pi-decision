import { readFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { writeFileAtomicSync } from "./atomic.js";
import { piTypesafeDir } from "./credentials.js";
import type { SessionRoute, ValidSessionRoute } from "./extension-core.js";

export type Mode = { mode: "manual" | "off" } | ReturnType<typeof automatic> | { mode: "blocked" };

export function automatic({ config, sentModel }: ValidSessionRoute) {
  return {
    mode: "auto" as const,
    provider: config.name ?? config.label,
    model: sentModel,
    host: config.host,
    path: config.path ?? null,
    modelsPath: config.modelsPath ?? null,
    protocol: config.protocol ?? null,
    keyEnv: config.keyEnv,
    stateFormat: config.models?.[sentModel]?.stateFormat ?? "native",
  };
}

export function matches(mode: Mode, route: SessionRoute): boolean {
  return mode.mode === "auto" && route.status === "valid" && isDeepStrictEqual(mode, automatic(route));
}

function modeFile() {
  const dir = piTypesafeDir();
  if (!isAbsolute(dir)) throw new Error("Use an absolute Pi agent directory.");
  return join(dir, "mode.json");
}

export function readMode(): Mode {
  try {
    const saved = JSON.parse(readFileSync(modeFile(), "utf8"));
    if (saved?.mode === "manual" || saved?.mode === "off") return { mode: saved.mode };
    // The full snapshot must match a freshly resolved route before it grants access.
    if (saved?.mode === "auto" && typeof saved.provider === "string" && typeof saved.model === "string") return saved;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { mode: "manual" };
  }
  return { mode: "blocked" };
}

export function saveMode(mode: Exclude<Mode, { mode: "blocked" }>) {
  writeFileAtomicSync(modeFile(), JSON.stringify(mode, null, 2) + "\n");
}
