import type { ProgramClient } from "@seatd/client/program-types";
import { isObject } from "@seatd/protocol/pipe-interfaces-catalog";
import { type Command, IDENTIFIER } from "../composition/program-router.ts";
import {
  freesItself,
  heldNotices,
  stillHeldMessage,
  waitingNotice,
  waitingOn,
} from "./cleanup-notice.policy.ts";
import { fieldsOf } from "./client-remote.adapter.ts";

/** What a suggested command needs after it to reach the same store. */
function rootSuffix(path: string | undefined): string {
  if (path === undefined) {
    return "";
  }
  return ` --root ${Bun.$.escape(path)}`;
}

async function announceRun(id: string, path: string | undefined): Promise<void> {
  if (!IDENTIFIER.test(id)) {
    throw new Error("invalid run id");
  }
  const root = rootSuffix(path);
  await Bun.stderr.write(
    `Run ID: ${id}\nStatus: seatd inspect ${id}${root}\nRecovery: seatd reconcile ${id}${root}\n`,
  );
}

/** With no explicit choice, explain the hold before waiting. A take that leaves a hold fails. */
async function callThroughHolds(
  programs: ProgramClient,
  path: string | undefined,
  command: Command,
): Promise<unknown> {
  const { id, action, receipt: _receipt, ...fields } = command;
  const suffix = rootSuffix(path);
  const request = fieldsOf({ id, ...fields, objective: command.plan?.objective });
  let reply = await programs.call(action, request);
  let holders = waitingOn(reply);
  if (command.onHeld === undefined && freesItself(holders)) {
    await Bun.stderr.write(waitingNotice(id, holders, { suffix, isWaiting: true }));
    reply = await programs.call(action, { ...request, onHeld: "wait" });
    holders = waitingOn(reply);
  }
  if (command.onHeld === "take" && holders.length > 0) {
    throw new Error(stillHeldMessage(id, holders));
  }
  const waiting = waitingNotice(id, holders, { suffix, isWaiting: false });
  await Bun.stderr.write(`${waiting}${heldNotices(id, reply, suffix)}`);
  return reply;
}

async function sendProgram(
  programs: ProgramClient,
  path: string | undefined,
  command: Command,
): Promise<unknown> {
  const { id, action, receipt } = command;
  if (receipt) {
    const { request, ...result } = receipt;
    const requestDigest = Bun.CryptoHasher.hash("sha256", JSON.stringify(request), "hex");
    const answer = { id, receipt: fieldsOf(result), requestDigest, operation: request.operation };
    return programs.call(action, answer);
  }
  if (action === "run") {
    await announceRun(id, path);
  }
  const reply = await callThroughHolds(programs, path, command);
  if (action === "run" && isObject(reply)) {
    return { ...reply, id };
  }
  return reply;
}

export { announceRun, sendProgram };
