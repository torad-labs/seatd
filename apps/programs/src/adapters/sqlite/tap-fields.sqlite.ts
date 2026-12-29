import { compareKey } from "@seatd/program/field-schema";
import type { Endpoint, Fields } from "@seatd/program/reactions";
import { isJsonObjectValue } from "@seatd/protocol/field-readers";
import type { JsonValue } from "@seatd/protocol/json-value.types";
import type { Admission, Entry } from "../../run/reactions.types.ts";

const MAX_FIELDS = 32;
const MAX_RETENTION = 4096;
const profileKeys = ["id", "revision", "reader", "fields", "retention"];
const validId = /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$/u;
const validReader = /^[a-z][a-z0-9-]{0,127}$/u;

interface TapProfile {
  readonly channels?: readonly { issuer: string; event: string; suite: string; transfer?: true }[];
  readonly id: string;
  readonly revision: number;
  readonly reader: string;
  readonly fields: readonly string[];
  readonly retention: number;
}

function identifier(value: unknown): string {
  if (typeof value !== "string" || !validId.test(value)) {
    throw new Error("Invalid observation identifier");
  }
  return value;
}

function numberIn(value: unknown, min: number, max = Number.MAX_SAFE_INTEGER): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max) {
    throw new Error("Invalid observation range");
  }
  return value;
}

const attestations = [
  "receipt.fields.applied",
  "receipt.fields.baselineClean",
  "receipt.fields.unassisted",
  "receipt.fields.completeContributors",
  "receipt.fields.proposed",
];

const fixed = new Set([
  "input.kind",
  "phase",
  "event",
  "rule",
  "selected",
  "disposition",
  "operation",
  "operation.digest",
  "operation.decision",
  "issuer",
  "suite",
  "code",
  "subject",
  "version",
  "split",
  "action",
  "receipt.outcome",
  "receipt.served",
  "receipt.version",
  "receipt.application",
  "selection.decision",
  "selection.revision",
  "selection.checkpoint",
  "selection.option",
]);
const path =
  /^(?<group>values|receipt\.fields|receipt\.findings|annotation\.fields)\.(?<name>[a-zA-Z][a-zA-Z0-9_-]{0,63})$/u;
const privateName = /payload|credential|password|token|secret|authorization|api[_-]?key|cookie/iu;

function permitted(name: unknown): name is string {
  return typeof name === "string" && (fixed.has(name) || (path.test(name) && !privateName.test(name)));
}

function paths(fields: unknown): string[] {
  if (!Array.isArray(fields) || fields.length > MAX_FIELDS) {
    throw new Error("Invalid observation field grant");
  }
  const names: string[] = [];
  for (const field of fields) {
    if (!permitted(field)) {
      throw new Error("Invalid observation field grant");
    }
    names.push(field);
  }
  return names.toSorted(compareKey);
}

function profile(value: JsonValue | undefined): TapProfile {
  if (!isJsonObjectValue(value) || Object.keys(value).some((key) => !profileKeys.includes(key))) {
    throw new Error("Expected an observation profile");
  }
  const { reader } = value;
  const fields = paths(value.fields);
  if (typeof reader !== "string" || !validReader.test(reader)) {
    throw new Error("Expected a workflow reader role");
  }
  return {
    id: identifier(value.id),
    revision: numberIn(value.revision, 1),
    reader,
    fields,
    retention: numberIn(value.retention, 1, MAX_RETENTION),
  };
}

type Scalars = Record<string, Fields[string] | undefined>;

function select(grant: TapProfile, source: Scalars): Fields {
  const fields: Record<string, Fields[string]> = {};
  for (const key of grant.fields) {
    const value = source[key];
    if (Object.hasOwn(source, key) && value !== undefined) {
      fields[key] = value;
    }
  }
  return fields;
}

function own(fields: Fields | undefined, name: string): Fields[string] | undefined {
  if (fields !== undefined && Object.hasOwn(fields, name)) {
    return fields[name];
  }
  return undefined;
}

function fixedFields({ input, cut }: Entry): Scalars {
  const operation = cut.request?.operation;
  const source: Scalars = {
    "input.kind": input.kind,
    phase: cut.phase,
    event: cut.event,
    rule: cut.rule,
    selected: cut.selected,
    disposition: cut.disposition,
    operation,
    action: cut.request?.action,
    "selection.decision": cut.selection?.decision,
    "selection.revision": cut.selection?.revision,
    "selection.checkpoint": cut.selection?.checkpoint,
    "selection.option": cut.selection?.option,
  };
  if (operation !== undefined) {
    source["operation.digest"] = Bun.CryptoHasher.hash("sha256", operation, "hex");
  }
  if (input.kind === "receipt") {
    source["receipt.outcome"] = input.receipt.outcome;
    source["receipt.served"] = input.receipt.served;
    source["receipt.version"] = input.receipt.request.inputVersion;
    source["receipt.application"] =
      `app:${Bun.CryptoHasher.hash("sha256", JSON.stringify(input.receipt.application), "hex")}`;
  }
  return source;
}
function training(fields: Fields): boolean {
  return (
    (fields.split === "train" || fields.split === "training") &&
    (!Object.hasOwn(fields, "learning") || fields.learning === true)
  );
}

function readable(grant: TapProfile, key: string, name: string, canTransfer: boolean): boolean {
  if (name === "comparison" && !canTransfer) {
    return false;
  }
  return !attestations.includes(key) || grant.fields.includes("operation.decision");
}

function project(grant: TapProfile, entry: Entry, transfer = false): Fields {
  const { input, cut } = entry;
  const source = fixedFields(entry);
  for (const key of grant.fields) {
    const { group, name } = path.exec(key)?.groups ?? {};
    if (name !== undefined && group === "values") {
      source[key] = own(cut.values, name);
    } else if (
      input.kind === "receipt" &&
      name !== undefined &&
      group === "receipt.fields" &&
      readable(grant, key, name, transfer)
    ) {
      source[key] = own(input.receipt.fields, name);
    } else if (name !== undefined && group === "receipt.findings" && input.kind === "receipt") {
      source[key] = own(input.receipt.findings, name);
    }
  }
  return select(grant, source);
}

type BindingRule = NonNullable<Endpoint["signals"]>[number];
function declarations(admission: Admission, owner: string): readonly BindingRule[] {
  const { endpoint, caps } = admission.plan;
  if (endpoint?.template.id === owner) {
    return endpoint.signals ?? [];
  }
  const cap = caps?.find((candidate) => candidate.id === owner);
  if (!cap || cap.kind === "daemon-stream") {
    return [];
  }
  return cap.endpoint?.signals ?? [];
}

export type { BindingRule, TapProfile };
export { attestations, declarations, identifier, MAX_FIELDS, numberIn, profile, project, select, training };
