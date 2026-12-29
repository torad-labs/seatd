import type { AnnotationTapDelta, ReactionTapDelta, ScalarMap, SignalRule } from "./signals.types.ts";

const RUN = "catalog";
const OP = "op-inspect-1";
const CURSOR_THREE = 3;
const CURSOR_FOUR = 4;
const CURSOR_FIVE = 5;
const decision = { kind: "assignment", role: "clerk", checkpoint: "r1" };
const recipient = { id: "d1", actor: "station", role: "clerk", checkpoint: "r1" };
const recipientFields: ScalarMap = {
  "annotation.fields.id": recipient.id,
  "annotation.fields.actor": recipient.actor,
  "annotation.fields.role": recipient.role,
  "annotation.fields.checkpoint": recipient.checkpoint,
};
const baseFields: readonly string[] = [
  "input.kind",
  "action",
  "operation",
  "receipt.outcome",
  "receipt.version",
  "receipt.application",
  "annotation.fields.present",
  "annotation.fields.id",
  "annotation.fields.actor",
  "annotation.fields.role",
  "annotation.fields.checkpoint",
];
const coverageRule: SignalRule = {
  id: "coverage",
  action: "inspect",
  source: "annotation",
  kind: "stock",
  field: "annotation.fields.present",
  values: [
    { when: true, label: "available", value: 1 },
    { when: false, label: "empty", value: 0 },
  ],
  units: "items",
  decision,
  required: true,
};

function receiptDelta(cursor: number, seq: number): ReactionTapDelta {
  return {
    source: "reaction",
    cursor,
    seq,
    sign: 1,
    fields: {
      "input.kind": "receipt",
      action: "inspect",
      operation: OP,
      "receipt.outcome": "check.passed",
      "receipt.version": 1,
      "receipt.application": "app:lot-1",
    },
  };
}

function annotationDelta(
  cursor: number,
  options: {
    readonly kind: string;
    readonly key?: string;
    readonly version?: number;
    readonly sign?: 1 | -1;
    readonly status?: "accepted" | "disputed";
    readonly fields: ScalarMap;
  },
): AnnotationTapDelta {
  return {
    source: "annotation",
    cursor,
    sign: options.sign ?? 1,
    status: options.status ?? "accepted",
    key: options.key ?? "lot",
    version: options.version ?? 1,
    operation: OP,
    kind: options.kind,
    fields: options.fields,
  };
}

export {
  annotationDelta,
  baseFields,
  CURSOR_FIVE,
  CURSOR_FOUR,
  CURSOR_THREE,
  coverageRule,
  OP,
  RUN,
  receiptDelta,
  recipient,
  recipientFields,
};
