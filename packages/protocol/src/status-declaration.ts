import type { JsonObject } from "./json-value.types.ts";
import { ok, type ParseResult } from "./protocol-result.ts";
import { isString, type OrUnknown, requireNullable, requireString } from "./result-field-readers.ts";

/*
 * The declaration section of a `status` reply (verb-results-status.ts): what the stored declaration of a seat shows,
 * and where the section came from.
 */

/**
 * The part of the stored declaration `status` shows (§5). The extra arguments and the harness session never
 * leave the daemon through it, because a seat may call `status` on itself.
 */
interface StatusDeclaration {
  readonly provider: string;
  readonly workDir: string;
  readonly model: string | undefined;
  readonly effort: string;
}

/**
 * Where the declaration section came from: the stored row, no row at all, or a row the daemon holds but
 * cannot read, which it names rather than passing off as none.
 */
const STATUS_DECLARATION_SOURCES = ["declaration", "none", "damaged"] as const;

/** One of the three, or `"unknown"` for a source a newer daemon added. */
type StatusDeclarationSource = OrUnknown<(typeof STATUS_DECLARATION_SOURCES)[number]>;

function readStatusDeclaration(section: JsonObject): ParseResult<StatusDeclaration> {
  const provider = requireString(section, "provider");
  if (!provider.ok) {
    return provider;
  }
  const workDir = requireString(section, "workDir");
  if (!workDir.ok) {
    return workDir;
  }
  const model = requireNullable(section, "model", { isValue: isString });
  if (!model.ok) {
    return model;
  }
  const effort = requireString(section, "effort");
  if (!effort.ok) {
    return effort;
  }
  return ok({ provider: provider.value, workDir: workDir.value, model: model.value, effort: effort.value });
}

export type { StatusDeclaration, StatusDeclarationSource };
export { readStatusDeclaration, STATUS_DECLARATION_SOURCES };
