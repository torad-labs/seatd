import type { JsonObject } from "@seatd/protocol/json-value.types";
import type { ActionReceipt } from "@seatd/protocol/pipe-actions.types";
import { isAdapterCatalog, isObject } from "@seatd/protocol/pipe-interfaces-catalog";
import type { PipeStreamV2Frame } from "@seatd/protocol/pipe-stream-v2.types";
import type { Endpoint } from "@seatd/workflow/reactions";
import type { Receipt, Request } from "./reactions.policy.ts";
import { digest } from "./values.policy.ts";

type Catalog = Extract<PipeStreamV2Frame, { kind: "catalog" }>;

function envelope(value: unknown, field: string): boolean {
  if (!(isObject(value) && Array.isArray(value.required) && isObject(value.properties))) {
    return false;
  }
  const { id } = value.properties;
  const nested = value.properties[field];
  return (
    value.required.length === 2 &&
    value.required.includes("id") &&
    value.required.includes(field) &&
    isObject(id) &&
    id.type === "string" &&
    isObject(nested) &&
    nested.type === "object"
  );
}

function catalogOf(endpoint: Endpoint, frame: PipeStreamV2Frame): Catalog {
  if (
    frame.kind !== "catalog" ||
    !isAdapterCatalog(frame) ||
    frame.adapter !== endpoint.catalog.adapter ||
    frame.revision !== endpoint.catalog.revision ||
    !frame.evidenceKinds.includes("protocol") ||
    !envelope(frame.facts.application, "receipt") ||
    !endpoint.actions.every((name) => envelope(frame.actions[name], "request"))
  ) {
    throw new Error("Endpoint catalog does not provide the required actions and application fact");
  }
  return frame;
}

function isReceipt(value: unknown, request: Request): value is Receipt {
  if (!isObject(value)) {
    return false;
  }
  const { application, outcome, fields, findings } = value;
  return (
    typeof application === "string" &&
    application.length > 0 &&
    typeof outcome === "string" &&
    outcome.length > 0 &&
    JSON.stringify(value.request) === JSON.stringify(request) &&
    Object.keys(value).every((key) =>
      ["application", "outcome", "request", "fields", "findings"].includes(key),
    ) &&
    (fields === undefined ||
      (isObject(fields) &&
        Object.values(fields).every((field) => ["string", "number", "boolean"].includes(typeof field)))) &&
    (findings === undefined ||
      (isObject(findings) && Object.values(findings).every((flag) => typeof flag === "boolean")))
  );
}

function payloadOf(request: Request): { id: string; request: JsonObject } {
  const id = digest([request.run, request.operation]);
  return { id, request: { ...request, binding: { ...request.binding } } };
}

/** An action, its transport outcome and a native application fact are separate records. */
class Evidence {
  readonly request: Request;
  readonly sender: string;
  readonly id: string;
  readonly catalog: Catalog;
  admitted: boolean;
  applied: boolean;
  result?: Receipt;

  constructor(request: Request, sender: string, catalog: Catalog) {
    this.admitted = false;
    this.applied = false;
    this.request = request;
    this.sender = sender;
    this.id = payloadOf(request).id;
    this.catalog = catalog;
  }

  observe(frame: PipeStreamV2Frame): void {
    if (frame.kind === "fact" && frame.fact === "application" && frame.payload.id === this.id) {
      this.application(frame);
    }
    if (frame.kind === "action" && frame.actionId === this.id) {
      if (
        this.admitted ||
        frame.sender !== this.sender ||
        frame.action !== this.request.action ||
        JSON.stringify(frame.args) !== JSON.stringify(payloadOf(this.request))
      ) {
        throw new Error("Conflicting endpoint action");
      }
      this.admitted = true;
    }
    if (frame.kind === "outcome" && frame.actionId === this.id) {
      if (!(this.admitted && ["accepted", "uncertain", "entered", "applied"].includes(frame.status))) {
        throw new Error("Unconfirmed endpoint transport");
      }
      this.applied ||= frame.status === "applied";
    }
  }

  private application(frame: Extract<PipeStreamV2Frame, { kind: "fact" }>): void {
    const { receipt } = frame.payload;
    if (
      !this.admitted ||
      frame.evidence !== "protocol" ||
      frame.factId === undefined ||
      frame.revision !== this.catalog.revision ||
      !isReceipt(receipt, this.request) ||
      (this.result !== undefined && JSON.stringify(this.result) !== JSON.stringify(receipt))
    ) {
      throw new Error("Conflicting endpoint application evidence");
    }
    this.result = receipt;
  }

  confirmed(transport: ActionReceipt): Receipt | undefined {
    if (
      transport.id !== this.id ||
      transport.sender !== this.sender ||
      transport.generation !== this.request.binding.generation ||
      !["accepted", "uncertain", "entered", "applied"].includes(transport.outcome)
    ) {
      throw new Error("Wrong endpoint transport receipt");
    }
    if (this.applied && transport.outcome === "applied") {
      return this.result;
    }
    return undefined;
  }
}

export { catalogOf, Evidence, payloadOf };
