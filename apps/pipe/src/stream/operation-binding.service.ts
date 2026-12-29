import { createPrivateJournalDir } from "../adapters/host-files/pipe-journal-dir.adapter.ts";
import { exchangeJournal } from "../adapters/sqlite/exchange.sqlite.ts";
import type { Observation, OperationAdapter, OperationTranslator } from "./operation.types.ts";

/** The only path between the endpoints. A write remains an attempt even after the OS accepts its bytes. */
function bindOperations(
  pair: { readonly translator: OperationTranslator; readonly adapter: OperationAdapter },
  root: string,
): {
  readonly path: string;
  readonly ended: Promise<void>;
  read(line: string): void;
  close(): Promise<void>;
} {
  const { translator, adapter } = pair;
  const dir = createPrivateJournalDir(`${root}/seatd-exchange-${crypto.randomUUID()}`).directory;
  const journal = exchangeJournal(dir);
  const tell = (event: Observation): void => {
    const direction = "to-translator";
    let phase: "outcome" | "observation" = "observation";
    if (event.kind === "terminal") {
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
  return {
    path: journal.path,
    ended: adapter.ended,
    read(line: string): void {
      const command = translator.read(line);
      const direction = "to-adapter";
      journal.write(command, { direction, phase: "attempt" });
      try {
        const phase = adapter.dispatch(command);
        journal.write(command, { direction, phase });
        // An expired answer terminates here. Sending a response to a response creates a reply loop.
        if (command.kind === "invalid" && command.isReply === true) {
          return;
        }
        if (command.kind === "decision" || command.kind === "hostReply" || command.kind === "cancel") {
          return;
        }
        if (phase === "transferring") {
          return;
        }
        if (phase !== "local" && phase !== "requested" && phase !== "written" && phase !== "answered") {
          const isInput =
            command.kind === "submit" ||
            command.kind === "steer" ||
            ("isInput" in command && command.isInput === true);
          tell({ kind: "unavailable", id: command.id, reason: phase, isInput });
        }
      } catch (error: unknown) {
        journal.write(command, { direction, phase: "failure" });
        throw error;
      }
    },
    async close(): Promise<void> {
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
