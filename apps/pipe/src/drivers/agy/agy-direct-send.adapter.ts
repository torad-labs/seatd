import type { Command } from "../../stream/operation.types.ts";
import type { DirectOwner } from "./agy-direct-owner.types.ts";
import type { AgyHookRun } from "./agy-pipe.types.ts";
import { messageLineOf } from "./agy-pipe-lines.policy.ts";

type Input = Extract<Command, { kind: "submit" | "steer" | "defer" }>;
type Program = NonNullable<DirectOwner["owner"]>["program"];
type Status = Awaited<ReturnType<Program["sendFrame"]>>;
type Sent = "unavailable" | "transferring" | "isolated" | "answered" | "expired";

function submit(connection: DirectOwner, command: Input): Sent {
  const { identity, routes, owner } = connection;
  if (!(identity && routes) || routes.disconnected) {
    return "unavailable";
  }
  // A steer addressed to a native step needs that invocation's injection
  // channel. A Desktop UUID awaiting its result is not a native step.
  let hook: AgyHookRun | undefined;
  if (command.kind === "steer") {
    hook = routes.opportunity;
    if (!hook && connection.address?.root === identity.conversation) {
      return "unavailable";
    }
  }
  const { id } = command;
  const text = command.parts.join("");
  const cancelled = (): boolean => connection.identity !== identity || routes.disconnected;
  const deliver = (): Sent => {
    if (hook) {
      if (routes.opportunity !== hook || hook.root !== identity.conversation) {
        return "expired";
      }
      return routes.steer(command.parts);
    }
    const line = messageLineOf({ text });
    if ("capture" in connection.options) {
      connection.options.capture({ channel: "stdin", line });
      return "isolated";
    }
    if (owner === undefined || connection.owner !== owner || owner.program.isOver()) {
      return "unavailable";
    }
    send(connection, owner.program, id, line);
    return "transferring";
  };
  const review = routes.reviewPrompt(text, cancelled, id);
  if (!review) {
    return deliver();
  }
  // A callback holds only its own delivery. It never reserves stdin or
  // grants permission to answer a later hook.
  void review.then(
    (verdict): void => {
      if (verdict === "withdrawn" || cancelled()) {
        return;
      }
      if (verdict !== "approved") {
        routes.observe({ kind: "unavailable", id, isInput: true, reason: verdict });
        return;
      }
      const reason = deliver();
      if (reason === "unavailable" || reason === "expired") {
        routes.observe({ kind: "unavailable", id, isInput: true, reason });
      }
    },
    (error: unknown): void => {
      if (!(error instanceof Error)) {
        throw error;
      }
      if (!cancelled()) {
        routes.observe({ kind: "unavailable", id, isInput: true, reason: "io_error" });
      }
    },
  );
  return "transferring";
}

function send(connection: DirectOwner, program: Program, id: string, line: string): void {
  if (
    connection.owner?.program !== program ||
    !connection.identity ||
    connection.routes?.disconnected === true
  ) {
    return;
  }
  // Independent callbacks can resolve during another physical write. Only
  // the framing of that write has to finish first.
  if (connection.sending !== undefined) {
    void connection.sending.then(
      () => send(connection, program, id, line),
      (error: unknown): void => {
        if (!(error instanceof Error)) {
          throw error;
        }
        if (connection.owner?.program === program && connection.identity) {
          connection.routes?.observe({ kind: "unavailable", id, isInput: true, reason: "io_error" });
        }
      },
    );
    return;
  }
  if (connection.input === undefined) {
    if (connection.routes) {
      connection.releaseUnnumbered(connection.routes.observe);
    }
    connection.input = id;
    connection.submittedAt = performance.now();
  } else {
    connection.inFlightInputs.set(id, performance.now());
  }
  connection.sending = write(connection, program, line, id);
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
async function write(connection: DirectOwner, program: Program, line: string, id: string): Promise<void> {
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
