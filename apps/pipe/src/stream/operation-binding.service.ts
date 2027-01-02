import { createPrivateJournalDir } from "../adapters/host-files/pipe-journal-dir.adapter.ts";
import { exchangeJournal } from "../adapters/sqlite/exchange.sqlite.ts";
import type {
  Command,
  Dispatch,
  Observation,
  OperationAdapter,
  OperationTranslator,
} from "./operation.types.ts";
import type { ReturnedMessage } from "./operation-intents.types.ts";

interface Channel {
  readonly adapter: OperationAdapter;
  readonly journal: ReturnType<typeof exchangeJournal>;
  readonly signal: AbortSignal;
  tell(event: Observation): void;
}
/**
 * A Stop on its way out. Each message that still waits behind the answer it stops gets on it, and goes back to its
 * sender with the Stop's own answer. Nothing is kept: a message that waits listens, and one that was written does not.
 */
function takingBack(signal: AbortSignal, command: Command): Command {
  if (command.kind !== "interrupt" || command.target !== undefined) {
    return command;
  }
  const returned: ReturnedMessage[] = [];
  signal.dispatchEvent(new CustomEvent("stop", { detail: returned }));
  return { ...command, returned };
}

function relay(translator: OperationTranslator, journal: Channel["journal"]): (event: Observation) => void {
  return (event: Observation): void => {
    const inbound = "to-translator";
    let phase: "outcome" | "observation" = "observation";
    if (event.kind === "terminal" || event.kind === "withdrawal") {
      phase = "outcome";
    }
    journal.write(event, { direction: inbound, phase });
    try {
      translator.tell(event);
    } catch (error: unknown) {
      journal.write(event, { direction: inbound, phase: "failure" });
      throw error;
    }
  };
}
const direction = "to-adapter";
function deliver(channel: Channel, command: Command): Dispatch {
  const { adapter, tell, journal } = channel;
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
function attempt(channel: Channel, command: Command): Dispatch | Promise<Dispatch> {
  const { journal, tell } = channel;
  journal.write(command, { direction, phase: "attempt" });
  const failed = (reason: "handoff_closed" | "io_error"): "unavailable" => {
    journal.write(command, { direction, phase: "failure" });
    if (
      command.kind !== "decision" &&
      command.kind !== "hostReply" &&
      command.kind !== "cancel" &&
      !(command.kind === "invalid" && command.isReply === true)
    ) {
      const isInput = ["submit", "steer", "defer"].includes(command.kind);
      tell({ kind: "unavailable", id: command.id, reason, isInput });
    }
    return "unavailable";
  };
  return handoff(channel, command, failed);
}
type Failure = (reason: "io_error" | "handoff_closed") => "unavailable";
function handoff(
  channel: Channel,
  command: Command,
  failed: Failure,
  last?: Promise<void>,
): Dispatch | Promise<Dispatch> {
  const { adapter, signal } = channel;
  // The connection is gone. Whoever still sends on it hears that nothing was handed over.
  if (signal.aborted) {
    return failed("handoff_closed");
  }
  let waiting: Promise<void> | undefined;
  try {
    waiting = adapter.writable?.(command);
  } catch (error: unknown) {
    if (!(error instanceof Error)) {
      throw error;
    }
    return failed("io_error");
  }
  if (!waiting || waiting === last) {
    return deliver(channel, command);
  }
  // The same readiness event can wake several senders. Recheck the
  // writer, never replay an operation that entered dispatch().
  return new Promise<Dispatch>((resolve, reject) => {
    const abort = (): void => {
      try {
        resolve(failed("handoff_closed"));
      } catch (e) {
        reject(e);
      }
    };
    signal.addEventListener("abort", abort, { once: true });
    let isTaken = false;
    const takeBack = (stop: Event): void => {
      if (stop instanceof CustomEvent && command.kind === "defer") {
        isTaken = true;
        const { id, isForeign } = command;
        stop.detail.push({ id, text: command.parts.join(""), ...(isForeign === true && { isForeign }) });
        signal.removeEventListener("abort", abort);
        resolve("local");
      }
    };
    signal.addEventListener("stop", takeBack, { once: true });
    const ready = (isReady: boolean): void => {
      if (signal.aborted || isTaken) {
        return;
      }
      signal.removeEventListener("abort", abort);
      signal.removeEventListener("stop", takeBack);
      try {
        let selectedResult: Dispatch | Promise<Dispatch>;
        if (isReady) {
          selectedResult = handoff(channel, command, failed, waiting);
        } else {
          selectedResult = failed("io_error");
        }
        resolve(selectedResult);
      } catch (e) {
        reject(e);
      }
    };

    const failedWrite = (): void => ready(false);
    waiting.then(() => ready(true), failedWrite);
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
  const { signal } = lifetime;
  let closed: Promise<void> | undefined;
  const tell = relay(translator, journal);
  try {
    adapter.bind(tell);
  } catch (error: unknown) {
    journal.close();
    throw error;
  }
  const channel = { adapter, tell, journal, signal };
  const send = (command: Command): Dispatch | Promise<Dispatch> =>
    attempt(channel, takingBack(signal, command));
  const end = (): void => lifetime.abort();
  void adapter.ended.then(end, end);
  async function close(): Promise<void> {
    lifetime.abort();
    try {
      adapter.close();
      await adapter.ended;
    } finally {
      journal.close();
    }
  }
  return {
    path: journal.path,
    ended: adapter.ended,
    send,
    read(line: string): Dispatch | Promise<Dispatch> {
      return send(translator.read(line));
    },
    close(): Promise<void> {
      closed ??= close();
      return closed;
    },
  };
}

export { bindOperations };
