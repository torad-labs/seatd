import type {
  AdapterCatalog,
  AdapterFact,
  Fields,
  PayloadSchema,
} from "@seatd/protocol/pipe-interfaces.types";
import { isObject } from "@seatd/protocol/pipe-interfaces-catalog";
import { isName } from "@seatd/protocol/pipe-interfaces-core";
import type { PipeAdapter } from "./pipe-adapter.port.ts";
import { accepted, lineAdapter, refused } from "./pipe-adapter.service.ts";
import type { DriverAction, DriverResult, ProgramOutput } from "./pipe-adapter.types.ts";
import type { Evidence } from "./pipe-evidence.service.ts";
import { framed, recordOf } from "./pipe-lines.policy.ts";

const actionSchema: PayloadSchema = {
  type: "object",
  required: ["id", "request"],
  properties: { id: { type: "string" }, request: { type: "object" } },
};

function programCatalog(io: "stdio" | "jsonl", actions: readonly string[]): AdapterCatalog {
  return {
    adapter: `seatd:${io}`,
    revision: "1",
    interfaces: ["seatd/program@1"],
    evidenceKinds: ["protocol"],
    actions: {
      ...Object.fromEntries(actions.map((name) => [name, actionSchema])),
      ...(io === "stdio" && {
        "program.cancel": {
          type: "object",
          required: ["target"],
          properties: { target: { type: "string" } },
        },
      }),
    },
    facts: {
      "process.started": { type: "object", required: ["id", "pid"] },
      "process.exited": { type: "object", required: ["id", "exitCode", "outputDigest"] },
      application: {
        type: "object",
        required: ["id", "receipt"],
        properties: { id: { type: "string" }, receipt: { type: "object" } },
      },
    },
  };
}

function operationResult(
  io: "stdio" | "jsonl",
  source: Evidence,
  { id, reply }: { id: string; reply: Fields },
): { facts: AdapterFact[]; outcome: unknown } | undefined {
  const facts: AdapterFact[] = [];
  let { outcome } = reply;
  if (io === "stdio" && reply.event === "cancelled") {
    outcome = "process.failed";
  } else if (io === "stdio") {
    const { exitCode, outputDigest } = reply;
    if (!(Number.isInteger(exitCode) && isName(outputDigest))) {
      return undefined;
    }
    facts.push(source.fact("process.exited", { id, exitCode, outputDigest }));
    outcome = "process.failed";
    if (exitCode === 0 && reply.cancelled !== true && reply.timedOut !== true) {
      outcome = "process.ok";
    }
  }
  return { facts, outcome };
}

function receiveReply(
  io: "stdio" | "jsonl",
  source: Evidence,
  { pending, id, reply }: { pending: Map<string, Fields>; id: string; reply: Fields },
): readonly AdapterFact[] {
  const { fields, served } = reply;
  const request = pending.get(id);
  if (!request) {
    return [];
  }
  if (io === "stdio" && reply.event === "started") {
    return [source.fact("process.started", { id, pid: reply.pid })];
  }
  const result = operationResult(io, source, { id, reply });
  if (!result) {
    return [];
  }
  const { facts, outcome } = result;
  if (!isName(outcome) || (fields !== undefined && !isObject(fields))) {
    return [];
  }
  const receipt = {
    request,
    application: `${io}:${id}`,
    outcome,
    ...(fields !== undefined && { fields }),
    ...(served !== undefined && { served }),
  };
  facts.push(source.fact("application", { id, receipt }));
  pending.delete(id);
  return facts;
}

function submitOperation(
  { id, name, payload }: DriverAction,
  pending: Map<string, Fields>,
  mappings: Fields | undefined,
): DriverResult {
  const { request } = payload;
  if (id !== payload.id || !isObject(request) || typeof request.payload !== "string" || pending.has(id)) {
    return refused("Invalid program correlation");
  }
  const body = recordOf(request.payload);
  if (!body) {
    return refused("Invalid program arguments");
  }
  pending.set(id, request);
  const { ticket } = request;
  let client: Fields | undefined;
  if (isObject(ticket)) {
    client = { namespace: ticket.client, snapshot: ticket.revision };
  }
  let mapping: unknown;
  if (mappings !== undefined && Object.hasOwn(mappings, name)) {
    mapping = mappings[name];
  }
  return accepted([
    framed({ id, name, arguments: body.arguments ?? {}, subject: body.subject, client, mapping }),
  ]);
}

/** Keep fences in the launcher. A peer supplies only the result of an outstanding operation. */
function programAdapter(io: "stdio" | "jsonl", actions: unknown, mappings?: unknown): PipeAdapter {
  if (!(Array.isArray(actions) && actions.length > 0 && actions.every(isName))) {
    throw new Error("Expected program action names");
  }
  if (mappings !== undefined && !isObject(mappings)) {
    throw new Error("Invalid program input mappings");
  }
  return lineAdapter(programCatalog(io, actions), (source) => {
    const pending = new Map<string, Fields>();
    return {
      act(action: DriverAction): DriverResult {
        const { name, payload } = action;
        if (io === "stdio" && name === "program.cancel") {
          const { target } = payload;
          if (!isName(target)) {
            return refused("Invalid cancellation target");
          }
          if (!pending.has(target)) {
            return accepted();
          }
          return accepted([framed({ cancel: target })]);
        }
        return submitOperation(action, pending, mappings);
      },
      line(line: string, stream?: ProgramOutput["stream"]): readonly AdapterFact[] {
        if (stream === "stderr") {
          return [];
        }
        const reply = recordOf(line);
        if (!(reply && isName(reply.id))) {
          return [];
        }
        return receiveReply(io, source, { pending, id: reply.id, reply });
      },
    };
  });
}

export { programAdapter };
