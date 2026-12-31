import { createPrivateJournalDir } from "../adapters/host-files/pipe-journal-dir.adapter.ts";
import { exchangeJournal } from "../adapters/sqlite/exchange.sqlite.ts";
import type { Command, Dispatch, Observation, OperationAdapter, OperationTranslator } from "./operation.types.ts";

// A writer that never drains must not hold a command, its payload or the journal.
function handoff(waiting: Promise<void>, signal: AbortSignal): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const ready = (): void => {
      signal.removeEventListener("abort", ready);
      resolve();
    };
    if (signal.aborted) {
      ready();
    } else {
      signal.addEventListener("abort", ready, { once: true });
    }
    void waiting.then(ready, (error: unknown) => {
      signal.removeEventListener("abort", ready);
      reject(error);
    });
  });
}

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
  const lifetime = new AbortController();
  const tell = (event: Observation): void => {
    const direction = "to-translator";
    let phase: "outcome" | "observation" = "observation";
    if (
      event.kind === "terminal" ||
      event.kind === "withdrawal" ||
      (event.kind === "transport" && event.status === "unwritten")
    ) {
      phase = "outcome";
    }
    journal.write(event, { direction, phase });
    try {
      translator.tell(event);
    } catch (error: unknown) {
      journal.write(event, { direction, phase: "failure" });
      if (lifetime.signal.aborted && event.kind === "unavailable" && event.reason === "io_error") {
        return;
      }
      throw error;
    }
  };
  try {
    adapter.bind(tell);
  } catch (error: unknown) {
    journal.close();
    throw error;
  }
  function unavailable(
    command: Command,
    reason: Extract<Observation, { kind: "unavailable" }>["reason"],
  ): void {
    // Sending a response to a response creates a reply loop.
    if (
      (command.kind === "invalid" && command.isReply === true) ||
      command.kind === "decision" ||
      command.kind === "hostReply" ||
      command.kind === "cancel"
    ) {
      return;
    }
    const isInput =
      command.kind === "submit" ||
      command.kind === "steer" ||
      ("isInput" in command && command.isInput === true);
    tell({ kind: "unavailable", id: command.id, reason, isInput });
  }
  function deliver(command: Command, previous?: Promise<void>): Dispatch | Promise<Dispatch> {
    // A caller sharing the last drain may already own the next writer.
    const pending = adapter.writable?.(command);
    if (pending !== undefined && pending !== previous) {
      return afterDrain(command, pending);
    }
    const direction = "to-adapter";
    try {
      const phase = adapter.dispatch(command);
      journal.write(command, { direction, phase });
      if (
        phase !== "transferring" &&
        phase !== "local" &&
        phase !== "requested" &&
        phase !== "written" &&
        phase !== "answered"
      ) {
        unavailable(command, phase);
      }
      return phase;
    } catch (error: unknown) {
      journal.write(command, { direction, phase: "failure" });
      throw error;
    }
  }
  async function afterDrain(command: Command, pending: Promise<void>): Promise<Dispatch> {
    const { signal } = lifetime;
    try {
      await handoff(pending, signal);
    } catch (error: unknown) {
      if (!signal.aborted) {
        throw error;
      }
    }
    if (signal.aborted) {
      tell({ kind: "transport", id: command.id, status: "unwritten" });
      unavailable(command, "io_error");
      return "unavailable";
    }
    return deliver(command, pending);
  }
  function send(command: Command): Dispatch | Promise<Dispatch> {
    if (lifetime.signal.aborted) {
      return "unavailable";
    }
    journal.write(command, { direction: "to-adapter", phase: "attempt" });
    return deliver(command);
  }
  return {
    path: journal.path,
    ended: adapter.ended,
    send,
    read(line: string): Dispatch | Promise<Dispatch> {
      return send(translator.read(line));
    },
    async close(): Promise<void> {
      lifetime.abort();
      // Let the directly awakened handoffs report before even a throwing close can end the journal.
      await Promise.resolve();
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
