import { createPrivateJournalDir } from "../adapters/host-files/pipe-journal-dir.adapter.ts";
import { exchangeJournal } from "../adapters/sqlite/exchange.sqlite.ts";
import type { Command, Dispatch, Observation, OperationAdapter, OperationTranslator } from "./operation.types.ts";

/** The only path between the endpoints. A write remains an attempt even after the OS accepts its bytes. */
function bindOperations(
  pair: { readonly translator: OperationTranslator; readonly adapter: OperationAdapter },
  root: string,
): {
  readonly path: string;
  readonly ended: Promise<void>;
  send(command: Command): Dispatch | Promise<Dispatch>;
  read(line: string): Dispatch | Promise<Dispatch>;
  close(): Promise<void>;
} {
  const { translator, adapter } = pair;
  const dir = createPrivateJournalDir(`${root}/seatd-exchange-${crypto.randomUUID()}`).directory;
  const journal = exchangeJournal(dir);
  let closing = false;
  const tell = (event: Observation): void => {
    const direction = "to-translator";
    let phase: "outcome" | "observation" = "observation";
    if (event.kind === "terminal" || event.kind === "withdrawal") {
      phase = "outcome";
    }
    journal.write(event, { direction, phase });
    try {
      translator.tell(event);
    } catch (error: unknown) {
      journal.write(event, { direction, phase: "failure" });
      throw error;
    }
  };
  try {
    adapter.bind(tell);
  } catch (error: unknown) {
    journal.close();
    throw error;
  }
  function deliver(command: Command): Dispatch {
    if (closing) return "unavailable";
    const direction = "to-adapter";
    journal.write(command, { direction, phase: "attempt" });
    try {
      const phase = adapter.dispatch(command);
      journal.write(command, { direction, phase });
      // An expired answer terminates here. Sending a response to a response creates a reply loop.
      if (command.kind === "invalid" && command.isReply === true) {
        return phase;
      }
      if (command.kind === "decision" || command.kind === "hostReply" || command.kind === "cancel") {
        return phase;
      }
      if (phase === "transferring") {
        return phase;
      }
      if (phase !== "local" && phase !== "requested" && phase !== "written" && phase !== "answered") {
        const isInput =
          command.kind === "submit" ||
          command.kind === "steer" ||
          ("isInput" in command && command.isInput === true);
        tell({ kind: "unavailable", id: command.id, reason: phase, isInput });
      }
      return phase;
    } catch (error: unknown) {
      journal.write(command, { direction, phase: "failure" });
      throw error;
    }
  }
  // One call, one complete operation. Native output can arrive independently of
  // handoff. A transport's backpressure applies only to commands that share it.
  function send(command: Command): Dispatch | Promise<Dispatch> {
    if (closing) return "unavailable";
    const pending = adapter.writable?.(command);
    if (!pending) return deliver(command);
    // Several callers may observe the same occupied writer. Recheck the
    // handoff address after it settles. A preceding caller may already have
    // acquired the writer. Never invoke dispatch twice for the same command.
    const after = (waiting: Promise<void>): Promise<Dispatch> => waiting.then(() => {
      if (closing) return "unavailable";
      const next = adapter.writable?.(command);
      return next && next !== waiting ? after(next) : deliver(command);
    });
    return after(pending);
  }
  return {
    path: journal.path,
    ended: adapter.ended,
    send,
    read(line: string): Dispatch | Promise<Dispatch> {
      return send(translator.read(line));
    },
    async close(): Promise<void> {
      closing = true;
      try {
        adapter.close();
        await adapter.ended;
      } finally {
        journal.close();
      }
    },
  };
}

export { bindOperations };
