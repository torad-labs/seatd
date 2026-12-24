import { expect, test } from "bun:test";
import { createSeatdClient } from "@seatd/client/seatd-client";
import { buildHelloResult } from "@seatd/protocol/capabilities";
import { FLEET_CAPABILITY } from "@seatd/protocol/fleet";
import { FrameDecoder } from "@seatd/protocol/frame-codec";
import type { JsonObject, JsonValue } from "@seatd/protocol/json-value.types";
import { EXIT_CODE } from "../cli/exit-codes.policy.ts";
import { createOutbound, fieldsOf, standInSocketPath } from "../session/_stand-in-wire.ts";
import { PLAIN_LOOKS } from "../style/look.policy.ts";
import { TOKEN } from "./_attach-run-fixtures.ts";
import { dispatchFleet } from "./fleet-dispatch.service.ts";

const INPUT = { id: "build", attempt: 2, text: "private\n  brief" };
const TASK: JsonObject & { readonly seat: string; readonly seatId: string } = {
  id: INPUT.id,
  attempt: INPUT.attempt,
  state: "assigned",
  seat: "renamed",
  seatId: "seat_7",
  goal: "build",
  criteria: "ci",
  dependsOn: [],
  createdAt: 1,
  updatedAt: 1,
  workingMs: 0,
  blockedMs: 0,
  corrections: 1,
};
interface World {
  readonly task: JsonObject;
  readonly isLost?: boolean;
}

function answer(server: World, request: JsonObject): JsonValue | undefined {
  if (typeof request.token === "string") {
    return { ok: true, result: { ...buildHelloResult([FLEET_CAPABILITY]) } };
  }
  if (server.isLost === true) {
    return undefined;
  }
  return { ok: true, result: { task: server.task } };
}

async function run(
  server: World,
  options: { readonly isJson?: boolean } = {},
): Promise<{ code: number; printed: string }> {
  const socketPath = standInSocketPath();
  const decoder = new FrameDecoder();
  const outbound = createOutbound();
  const listener = Bun.listen({
    unix: socketPath,
    socket: {
      binaryType: "uint8array",
      data(socket: Bun.Socket<undefined>, chunk: Uint8Array): void {
        outbound.adopt(socket);
        for (const frame of decoder.push(chunk).frames) {
          if (frame.kind === "payload") {
            const response = answer(server, fieldsOf(frame.payload));
            if (response === undefined) {
              outbound.end();
              return;
            }
            outbound.sendPayload(response);
          }
        }
      },
      drain: outbound.flush,
    },
  });
  try {
    const opened = await createSeatdClient({ socketPath, token: TOKEN });
    if (!opened.ok) {
      throw new Error(opened.error.reason);
    }
    const client = opened.value;
    const lines: string[] = [];
    const write = (line: string): number => lines.push(line);
    const output = { out: write, err: write };
    try {
      const code = await dispatchFleet(
        { action: "dispatch", ...INPUT },
        {
          client,
          report: { command: "fleet", isJson: options.isJson ?? true, output, looks: PLAIN_LOOKS },
          environment: { cwd: "/", env: {}, isStdinTty: false, output, readStdin: () => Promise.resolve("") },
        },
      );
      return { code, printed: lines.join("\n") };
    } finally {
      client.close();
    }
  } finally {
    listener.stop(true);
  }
}

const accepted: JsonObject = { ...TASK, messageId: "m-1", deliveryState: "queued" };

test("the receipt reveals no brief, including when the operator checks it again", async () => {
  const first = await run({ task: accepted });
  expect(first.code).toBe(EXIT_CODE.ok);
  expect(JSON.parse(first.printed)).toMatchObject({
    ok: true,
    result: { id: "build", attempt: 2, messageId: "m-1", state: "queued", isLinkConfirmed: true },
  });
  expect(first.printed).not.toContain("private");
  const replay = await run({ task: { ...accepted, deliveryState: "confirmed" } }, { isJson: false });
  expect(replay.printed).toContain("delivery confirmed");
  expect(replay.printed).not.toContain("private");
});

test("a lost reply does not claim refusal or delivery", async () => {
  const lost = await run({ task: accepted, isLost: true });
  expect(lost.code).toBe(EXIT_CODE.refused);
  expect(lost.printed).toContain("acceptance is unknown");
  expect(lost.printed).not.toContain("private");
});

test("only linked receipts from this attempt can report a delivery failure, preserving its exact code", async () => {
  expect((await run({ task: { ...accepted, attempt: 3 } })).code).toBe(EXIT_CODE.refused);
  expect((await run({ task: TASK })).code).toBe(EXIT_CODE.refused);
  for (const [task, error] of [
    [{ ...accepted, deliveryState: "failed" }, "DELIVERY_FAILED"],
    [{ ...accepted, deliveryState: "unverifiable" }, "DELIVERY_UNVERIFIABLE"],
    [{ ...TASK, messageId: "m-1" }, "DELIVERY_UNSETTLED"],
  ] as const) {
    const result = await run({ task });
    expect(result.code, error).toBe(EXIT_CODE.deliveryFailed);
    expect(result.printed, error).toContain(error);
  }
});
