import { expect, test } from "bun:test";
import type { ProgramPlan } from "@seatd/program/reactions";
import type { ActionReceipt } from "@seatd/protocol/pipe-actions.types";
import { replayDirectory } from "../adapters/host-files/program-files.adapter.ts";
import { agentTurnPayloadOf } from "../run/agent-turn-payload.policy.ts";
import { projectContractReceipt } from "../run/cluster-order.policy.ts";
import { catalogOf } from "../run/endpoint-catalog.policy.ts";
import { declaredReceipt } from "../run/endpoint-driver.policy.ts";
import { payloadOf } from "../run/endpoint-evidence.policy.ts";
import {
  AGENT_PROGRAM_SOURCE,
  claudeTurnCatalogFrame,
  makeAuditRequest,
  recordCompletedTurn,
} from "./_agent-program.ts";

const PROGRAMS_MAIN = Bun.fileURLToPath(new URL("../main.ts", import.meta.url));

function runCli(args: readonly string[]): {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
} {
  const proc = Bun.spawnSync([process.execPath, "--no-install", PROGRAMS_MAIN, "client", ...args], {
    stdout: "pipe",
    stderr: "pipe",
  });
  return {
    exitCode: proc.exitCode,
    stdout: proc.stdout.toString().trim(),
    stderr: proc.stderr.toString().trim(),
  };
}

test("cap.agent compiles and simulates offline via seatd check and seatd test fixtures", async () => {
  using dir = replayDirectory();
  const programPath = `${dir.path}/patch-audit.ts`;
  const passingFixturePath = `${dir.path}/passing-fixture.json`;
  const invalidFixturePath = `${dir.path}/invalid-fixture.json`;
  await Bun.write(programPath, AGENT_PROGRAM_SOURCE);
  await Bun.write(
    passingFixturePath,
    JSON.stringify({
      subject: "/work/repo/changes.diff",
      reports: [
        { application: "turn-audit-1", outcome: "PatchAudited", fields: { verdict: "approve", score: 9 } },
      ],
    }),
  );
  await Bun.write(
    invalidFixturePath,
    JSON.stringify({
      subject: "/work/repo/changes.diff",
      reports: [{ application: "turn-audit-2", outcome: "PatchAudited", fields: { verdict: "approve" } }],
    }),
  );
  const checked = runCli(["check", programPath]);
  expect(checked.exitCode).toBe(0);
  expect(JSON.parse(checked.stdout)).toMatchObject({
    ok: true,
    objective: { action: "reviewer.auditPatch" },
  });

  const simulated = runCli(["test", programPath, passingFixturePath]);
  expect(simulated.exitCode).toBe(0);
  const history: {
    readonly entries: readonly { readonly cut: { readonly phase: string; readonly disposition?: string } }[];
  } = JSON.parse(simulated.stdout);
  expect(history.entries.at(-1)?.cut).toMatchObject({ phase: "closed", disposition: "success" });

  const rejected = runCli(["test", programPath, invalidFixturePath]);
  expect(rejected.exitCode).toBe(1);
  expect(rejected.stderr).toContain("Unexpected outcome for reviewer.auditPatch");
});

const EXPECTED_AUDIT_WIRE_PAYLOAD = {
  brief: "Audit the patch and emit verdict and score.",
  context: { diffPath: "/work/repo/changes.diff", branch: "main" },
  expectedSchema: {
    additionalProperties: false,
    properties: { score: { type: "number" }, verdict: { type: "string" } },
    required: ["score", "verdict"],
    type: "object",
  },
} as const;

test("runtime agent-turn lowering maps custom cap.agent actions to prompt frames and domain outcomes", async () => {
  using dir = replayDirectory();
  const programPath = `${dir.path}/patch-audit.ts`;
  await Bun.write(programPath, AGENT_PROGRAM_SOURCE);
  const built = runCli(["build", programPath]);
  expect(built.exitCode).toBe(0);
  const plan: ProgramPlan = JSON.parse(built.stdout);
  const reviewerCap = plan.caps?.[0];
  if (reviewerCap?.kind !== "pipe-agent") {
    throw new Error("Expected compiled pipe-agent capability");
  }
  const verifiedCatalog = catalogOf(reviewerCap.endpoint, claudeTurnCatalogFrame());
  const request = makeAuditRequest();
  const wirePayload = agentTurnPayloadOf(request, reviewerCap.endpoint);
  expect(wirePayload).toEqual(EXPECTED_AUDIT_WIRE_PAYLOAD);
  const evidence = recordCompletedTurn(request, {
    catalog: verifiedCatalog,
    endpoint: reviewerCap.endpoint,
    wirePayload,
  });
  const transport: ActionReceipt = {
    id: payloadOf(request).id,
    sender: "seat-reviewer",
    generation: 1,
    seq: 2,
    outcome: "accepted",
  };
  const rawReceipt = evidence.confirmed(transport);
  if (rawReceipt === undefined) {
    throw new Error("Expected confirmed agent-turn receipt");
  }
  const mapped = declaredReceipt({ endpoint: reviewerCap.endpoint, capId: reviewerCap.id }, rawReceipt);
  const projected = projectContractReceipt(
    { run: "run-audit-1", key: "k", started: 0, subject: "/work/repo/changes.diff", plan },
    request,
    mapped,
  );
  expect(projected).toMatchObject({
    outcome: "PatchAudited",
    application: "turn-99",
    fields: { verdict: "approve", score: 9 },
  });
});
