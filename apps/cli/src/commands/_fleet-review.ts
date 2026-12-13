import { createSeatdClient } from "@seatd/client/seatd-client";
import { isJsonObjectValue } from "@seatd/protocol/field-readers";
import { FLEET_CAPABILITY, type FleetTask, parseFleetRequest } from "@seatd/protocol/fleet";
import type { JsonObject, JsonValue } from "@seatd/protocol/json-value.types";
import type { Output } from "../cli/cli-environment.types.ts";
import { PLAIN_LOOKS } from "../style/look.policy.ts";
import { TOKEN } from "./_attach-run-fixtures.ts";
import { startDaemon } from "./_inspect-daemon.ts";
import { reviewFleet } from "./fleet-review.service.ts";

const SEARCH = "/usr/bin:/bin:/usr/local/bin:/opt/homebrew/bin";
const TARGET = { id: "build", attempt: 2 } as const;
async function program(root: string, body: string): Promise<string> {
  const path = `${root}/check; literal`;
  await Bun.write(path, `#!/bin/sh\nset -eu\n${body}\n`);
  if ((await Bun.spawn(["chmod", "700", path]).exited) !== 0) {
    throw new Error("could not make the fixture executable");
  }
  return path;
}

function reportedTask(artifact: string, verifier?: string): JsonObject {
  return {
    ...TARGET,
    seat: "worker",
    seatId: "worker-generation",
    goal: "build",
    criteria: "tests",
    dependsOn: [],
    state: "reported",
    ...(verifier !== undefined && { state: "verified", verifier }),
    artifact,
    createdAt: 1,
    updatedAt: 2,
    corrections: 0,
    workingMs: 1,
    blockedMs: 0,
  };
}

type Evidence = NonNullable<FleetTask["check"]>;

interface Options {
  readonly repo?: string;
  readonly check?: string;
  readonly artifact?: string;
  readonly isJson?: boolean;
  readonly reply?: "refused" | "manual" | "mismatched" | "unbound" | "wrong-program" | "attested";
  readonly evidence?: Evidence;
  readonly verifier?: string;
}

interface Receipt {
  verified: string | undefined;
  evidence: Evidence | undefined;
}

function acknowledgement(task: JsonObject, reply: Options["reply"], check: Evidence | undefined): JsonValue {
  if (reply === "manual" || check === undefined) {
    return { ok: true, result: { task } };
  }
  const { commit, digest } = check;
  let saved = check;
  if (reply === "unbound") {
    saved = { commit, digest };
  } else if (reply === "wrong-program") {
    saved = { ...check, program: "0".repeat(digest.length) };
  } else if (reply === "mismatched") {
    saved = { ...check, digest: "0".repeat(digest.length) };
  }
  return { ok: true, result: { task: { ...task, check: saved } } };
}

function replies(task: JsonObject, options: Options, receipt: Receipt): (request: JsonObject) => JsonValue {
  return (request: JsonObject): JsonValue => {
    if (!isJsonObjectValue(request.args)) {
      return { ok: false, error: "MALFORMED", reason: "missing args" };
    }
    const parsed = parseFleetRequest(request.args);
    const denied = { ok: false, error: "BACKEND_DENIED", reason: "stale attempt" };
    if (!parsed.ok) {
      return denied;
    }
    const { value } = parsed;
    if (
      !(
        (value.action === "show" || value.action === "verify") &&
        value.id === TARGET.id &&
        value.attempt === TARGET.attempt
      )
    ) {
      return denied;
    }
    if (value.action === "show") {
      return { ok: true, result: { task } };
    }
    if (options.reply === "refused") {
      return denied;
    }
    const { verifier, check } = value;
    receipt.verified = verifier;
    receipt.evidence = check;
    const saved = { ...task, state: "verified", verifier: options.verifier ?? verifier };
    if (options.reply === "attested") {
      saved.verifier = "parallel attestation";
    }
    return acknowledgement(saved, options.reply, check);
  };
}

function environmentOf(): Record<string, string> {
  return Object.fromEntries([
    ["PATH", SEARCH],
    ["GIT_DIR", "/nonexistent"],
    ["SEATD_SEAT_TOKEN", TOKEN],
    ["TORAD_SEAT_TOKEN", TOKEN],
    ["SEATD_ATTACH_TOKEN", TOKEN],
    ["TORAD_ATTACH_TOKEN", TOKEN],
  ]);
}

async function run(
  world: { readonly root: string; readonly commit: string },
  options: Options = {},
): Promise<Receipt & { readonly code: number; readonly out: string[] }> {
  const task = {
    ...reportedTask(options.artifact ?? world.commit, options.verifier),
    ...(options.evidence !== undefined && { check: options.evidence }),
  };
  const receipt: Receipt = { verified: undefined, evidence: undefined };
  const daemon = startDaemon(replies(task, options, receipt), {
    verb: "fleet",
    root: world.root,
    shouldCloseAfterReply: true,
    capabilities: [FLEET_CAPABILITY],
  });
  try {
    const opened = await createSeatdClient({ socketPath: daemon.socketPath, token: TOKEN });
    if (!opened.ok) {
      throw new Error(opened.error.reason);
    }
    const out: string[] = [];
    const output: Output = { out: (line: string): number => out.push(line), err: (): void => undefined };
    const input = {
      ...TARGET,
      repo: options.repo ?? "repo",
      ...(options.check !== undefined && { check: options.check }),
    };
    try {
      const code = await reviewFleet(input, {
        client: opened.value,
        root: world.root,
        environment: {
          cwd: world.root,
          env: environmentOf(),
          isStdinTty: false,
          output,
          readStdin: () => Promise.resolve(""),
        },
        report: { command: "fleet", isJson: options.isJson ?? true, output, looks: PLAIN_LOOKS },
      });
      return { code, out, ...receipt };
    } finally {
      opened.value.close();
    }
  } finally {
    daemon.stop();
  }
}

export { program, reportedTask, run, SEARCH };
