import type { ProgramClient } from "@seatd/client/program-types";
import { type Command, IDENTIFIER } from "../composition/program-router.ts";
import { freesItself, heldNotices, stillHeldMessage, waitingNotice } from "./cleanup-notice.policy.ts";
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

/**
 * Sends one command. When it answers that something stands in its way and the person gave no
 * choice, says so with the choices; if any of it comes free by itself, it then waits, which loses
 * nothing. Says on stderr what the final answer reports of failed cleanups. A `take` that could not
 * free everything is an error.
 */
async function callThroughHolds(
  programs: ProgramClient,
  path: string | undefined,
  command: Command,
): Promise<unknown> {
  const { id, action, receipt: _receipt, ...fields } = command;
  const suffix = rootSuffix(path);
  const request = (onHeld: Command["onHeld"]): ReturnType<typeof fieldsOf> =>
    fieldsOf({ id, ...fields, ...(onHeld && { onHeld }), objective: command.plan?.objective });
  let reply = await programs.call(action, request(command.onHeld));
  if (command.onHeld === undefined && freesItself(reply)) {
    await Bun.stderr.write(waitingNotice(id, reply, { suffix, isWaiting: true }));
    reply = await programs.call(action, request("wait"));
  }
  if (command.onHeld === "take") {
    const stillHeld = stillHeldMessage(id, reply);
    if (stillHeld !== "") {
      throw new Error(stillHeld);
    }
  }
  const waiting = waitingNotice(id, reply, { suffix, isWaiting: false });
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
  if (action === "run" && typeof reply === "object" && reply !== null && !Array.isArray(reply)) {
    return { ...reply, id };
  }
  return reply;
}

export { announceRun, sendProgram };
