import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

export const strictTsconfigOptions = [
  "strict",
  "noUncheckedIndexedAccess",
  "exactOptionalPropertyTypes",
  "noImplicitReturns",
  "noFallthroughCasesInSwitch",
  "noUnusedLocals",
  "noUnusedParameters",
  "noImplicitOverride",
  "verbatimModuleSyntax",
  "erasableSyntaxOnly",
] as const;

export function findTsconfigFile(startDir: string): string | null {
  let current = resolve(startDir);
  while (true) {
    const candidate = join(current, "tsconfig.json");
    if (existsSync(candidate)) return candidate;
    const parent = dirname(current);
    if (parent === current) return null;
    current = parent;
  }
}

function stripJsonc(source: string): string {
  let out = "";
  let inString = false;
  let escaped = false;
  for (let i = 0; i < source.length; i++) {
    const ch = source[i]!;
    const next = source[i + 1];
    if (inString) {
      out += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      continue;
    }
    if (ch === "/" && next === "/") {
      i += 2;
      while (i < source.length && source[i] !== "\n") i++;
      if (i < source.length) out += "\n";
      continue;
    }
    if (ch === "/" && next === "*") {
      i += 2;
      while (i + 1 < source.length && !(source[i] === "*" && source[i + 1] === "/")) i++;
      i++;
      continue;
    }
    out += ch;
  }
  return out.replace(/,\s*([}\]])/gu, "$1");
}

function resolveExtendsPath(fromFile: string, specifier: string): string | null {
  if (!specifier.startsWith(".")) return null;
  const base = resolve(dirname(fromFile), specifier);
  const candidates = [base, `${base}.json`, join(base, "tsconfig.json")];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

export function readEffectiveCompilerOptions(
  configPath: string,
  seen: Set<string> = new Set(),
): Record<string, unknown> {
  const fullPath = resolve(configPath);
  if (seen.has(fullPath)) throw new Error(`Circular tsconfig extends detected at ${fullPath}`);
  seen.add(fullPath);
  const raw: unknown = JSON.parse(stripJsonc(readFileSync(fullPath, "utf8")));
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error(`Invalid tsconfig object in ${fullPath}`);
  }
  const record = raw as Record<string, unknown>;
  let merged: Record<string, unknown> = {};
  const parentSpecifiers = typeof record.extends === "string"
    ? [record.extends]
    : Array.isArray(record.extends)
      ? record.extends.filter((item): item is string => typeof item === "string")
      : [];
  for (const specifier of parentSpecifiers) {
    const parentPath = resolveExtendsPath(fullPath, specifier);
    if (parentPath) {
      merged = { ...merged, ...readEffectiveCompilerOptions(parentPath, seen) };
    }
  }
  const own = record.compilerOptions;
  if (own && typeof own === "object" && !Array.isArray(own)) {
    merged = { ...merged, ...(own as Record<string, unknown>) };
  }
  seen.delete(fullPath);
  return merged;
}

export function hasStrictTsconfigInvariants(configPath: string): boolean {
  const options = readEffectiveCompilerOptions(configPath);
  return strictTsconfigOptions.every(key => options[key] === true);
}
