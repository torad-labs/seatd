import type { PipeAction } from "@seatd/protocol/pipe-actions.types";
import { admit, initialLedger, type Ledger } from "./action-ledger.machine.ts";
import type { LaunchReceipt, Registration } from "./managed-launch.service.ts";

const pipe = { source: "pipe", generation: 1, child: 7 };
const registration: Registration = { ...pipe, episode: "first", scope: "scope" };
const request = {
  launchKey: "key",
  owner: "desk",
  session: "test",
  declaration: "isolated",
  argv: ["tool"],
  cwd: "/work",
};
const launch: LaunchReceipt = { request, status: "registered", registration };
const message: PipeAction = {
  source: "pipe",
  sender: "desk",
  id: "one",
  kind: "input",
  class: "ordinary",
  payload: "  run   this\n",
};
const prompt = { kind: "prompt", id: "card", expectedState: "open" } as const;
const permission = { ...prompt, promptType: "permission", state: "open", callFingerprint: "call" } as const;
const answer: PipeAction = {
  ...message,
  id: "allow",
  kind: "answer_prompt",
  class: "control",
  targetEntity: prompt,
  expectedGeneration: 1,
  payload: { callFingerprint: "call", behavior: "allow" },
};
function empty(): Ledger {
  return initialLedger(pipe, request.owner);
}
function enqueue(ledger: Ledger, action: PipeAction): Ledger {
  return admit(ledger, { action, fingerprint: JSON.stringify(action) }).ledger;
}
function rowAt(ledger: Ledger, position = 0): Ledger["rows"][number] {
  const row = ledger.rows[position];
  if (row === undefined) {
    throw new Error("expected a ledger entry");
  }
  return row;
}

export { answer, empty, enqueue, launch, message, permission, pipe, registration, request, rowAt };
