import type { Command } from "../../stream/operation.types.ts";
import type { DirectHooks } from "./agy-direct-hooks.service.ts";
import type { DirectOwner } from "./agy-direct-owner.types.ts";
import { messageLineOf } from "./agy-pipe-lines.policy.ts";

type Input = Extract<Command, { kind: "submit" | "steer" | "defer" }>;
type Program = NonNullable<DirectOwner["owner"]>["program"];
type Status = Awaited<ReturnType<Program["sendFrame"]>>;
function submit(
  connection: DirectOwner,
  command: Input,
): "unavailable" | "transferring" | "isolated" | "busy" {
  if (connection.identity === undefined) {
    return "unavailable";
  }
  const pending = connection.input !== undefined;
  if (connection.input === command.id || connection.inFlightInputs.has(command.id)) {
    return "transferring";
  }
  const line = messageLineOf({ text: command.parts.join("") });
  if ("capture" in connection.options) {
    connection.options.capture({ channel: "stdin", line });
    return "isolated";
  }
  if (connection.owner === undefined) {
    return "unavailable";
  }
  const { program } = connection.owner;
  const { id } = command;
  if (connection.sending !== undefined) {
    return "busy";
  }
  if (pending) {
    connection.inFlightInputs.set(id, performance.now());
  } else {
    connection.input = id;
    connection.submittedAt = performance.now();
  }
  const review = { id, isWithdrawn: false };
  const check = connection.routes?.reviewPrompt(command.parts.join(""), () => review.isWithdrawn);
  if (check !== undefined) {
    connection.reviewPending = review;
  }
  connection.sending = write(connection, program, line, { review, check });
  return "transferring";
}
function finish(connection: DirectOwner, program: Program, id: string, status: Status): void {
  connection.sending = undefined;
  if (!connection.identity || connection.owner?.program !== program) {
    return;
  }
  connection.routes?.observe({ kind: "transport", id, status });
  if (status === "flushed") {
    return;
  }
  if (!connection.inFlightInputs.delete(id)) {
    if (connection.input !== id || connection.reading === id) {
      return;
    }
    connection.input = undefined;
    connection.submittedAt = undefined;
  }
  if (status === "unknown" || status === "partial") {
    connection.routes?.observe({ kind: "lost", id });
  } else {
    connection.routes?.observe({ kind: "unavailable", id, isInput: true, reason: "io_error" });
  }
}
interface Transfer {
  review: { id: string; isWithdrawn: boolean };
  check: ReturnType<DirectHooks["reviewPrompt"]>;
}
async function write(
  connection: DirectOwner,
  program: Program,
  line: string,
  { review, check }: Transfer,
): Promise<void> {
  const { id } = review;
  if (check !== undefined) {
    const verdict = await check.catch((error: unknown): "io_error" => {
      if (!(error instanceof Error)) {
        throw error;
      }
      return "io_error";
    });
    connection.reviewPending = undefined;
    if (review.isWithdrawn || !connection.identity || connection.owner?.program !== program) {
      connection.sending = undefined;
      return;
    }
    if (verdict !== "approved") {
      connection.sending = undefined;
      if (connection.input === id) {
        connection.input = undefined;
        connection.submittedAt = undefined;
      }
      connection.inFlightInputs.delete(id);
      connection.routes?.observe({ kind: "unavailable", id, isInput: true, reason: verdict });
      return;
    }
  }
  let status: Status;
  try {
    status = await program.sendFrame(line);
  } catch (error: unknown) {
    if (!(error instanceof Error)) {
      throw error;
    }
    status = "unknown";
  }
  finish(connection, program, id, status);
}

export { submit };
