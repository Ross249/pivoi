import { createHash, randomUUID } from "node:crypto";
import { link, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  arbiterSchemaVersion, cassetteSchema, errorMessage, failure, success,
  type ArbiterState, type Cassette, type Result,
} from "@pivoi/contracts";
import { systemOneRequest } from "./remote.ts";

export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value !== null && typeof value === "object") {
    return `{${Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
      .map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`).join(",")}}`;
  }
  const json = JSON.stringify(value);
  if (json === undefined) throw new Error("Cassette keys require JSON-compatible values.");
  return json;
}

export function cassetteKey(state: ArbiterState, modelId: string): string {
  return createHash("sha256")
    .update(canonicalJson(state))
    .update(arbiterSchemaVersion)
    .update(JSON.stringify(systemOneRequest(state, modelId)))
    .digest("hex");
}

function errorCode(error: unknown): string | undefined {
  return error instanceof Error && "code" in error && typeof error.code === "string" ? error.code : undefined;
}

export async function readCassette(directory: string, state: ArbiterState, modelId: string): Promise<Result<Cassette>> {
  const key = cassetteKey(state, modelId);
  try {
    const cassette = cassetteSchema.parse(JSON.parse(await readFile(join(directory, `${key}.json`), "utf8")));
    if (cassette.modelId !== modelId || cassetteKey(cassette.state, cassette.modelId) !== key
      || cassette.choice.probabilities.length !== state.candidates.length + 1
      || cassette.choice.index !== null && cassette.choice.index >= state.candidates.length) {
      return failure("JEV_CASSETTE_INVALID", `Cassette ${key} does not match the requested state.`);
    }
    return success(cassette);
  } catch (error) {
    return errorCode(error) === "ENOENT"
      ? failure("JEV_CASSETTE_MISS", `No cassette for ${key}. Record it in live mode with --record after reviewing the state change.`)
      : failure("JEV_CASSETTE_INVALID", `Could not read cassette ${key}. ${errorMessage(error).slice(0, 200)}`);
  }
}

export async function writeCassette(directory: string, value: Cassette): Promise<Result<Cassette>> {
  const cassette = cassetteSchema.parse(value);
  const key = cassetteKey(cassette.state, cassette.modelId);
  const target = join(directory, `${key}.json`);
  const staging = join(directory, `.${key}.${randomUUID()}.tmp`);
  try {
    await mkdir(directory, { recursive: true });
    await writeFile(staging, JSON.stringify(cassette, null, 2) + "\n", { flag: "wx" });
    try {
      await link(staging, target);
    } catch (error) {
      if (errorCode(error) !== "EEXIST") throw error;
      const existing = await readCassette(directory, cassette.state, cassette.modelId);
      if (existing.ok && existing.value.origin !== cassette.origin)
        return failure("JEV_CASSETTE_INVALID", `Cassette ${key} has a different recording origin.`);
      return existing;
    } finally {
      await rm(staging, { force: true });
    }
    return success(cassette);
  } catch (error) {
    return failure("JEV_CASSETTE_WRITE_FAILED", `Could not record cassette ${key}. ${errorMessage(error).slice(0, 200)}`);
  }
}
