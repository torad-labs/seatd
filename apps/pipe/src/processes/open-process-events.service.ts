import type { SeatdClient } from "@seatd/client/seatd-client";
import type { ProcessEvents } from "@seatd/host/process-events.port";
import {
  PROCESS_EVENTS_CAPABILITY,
  PROCESS_EVENTS_VERB,
  type ProcessEventsReply,
  type ProcessEventsRequest,
  readProcessEventsReply,
} from "@seatd/protocol/process-events";
import type { Result } from "@seatd/protocol/protocol-result";
import { WAIT_TIMEOUT_ARGUMENT } from "@seatd/protocol/waits";
import type { PipeTimer } from "../pipe/pipe-timer.service.ts";
import { daemonProcessEvents } from "./daemon-process-events.service.ts";

/** Well inside the time a reply may take, so an answer with no news comes before the connection is given up. */
const WAIT_MS = 20_000;

interface OpenDeps {
  connect(): Promise<Result<SeatdClient, unknown>>;
  /** The host's own events, for a launcher no daemon tells. Each listener hears the whole machine. */
  own(): ProcessEvents | undefined;
  readonly timer: PipeTimer;
  readonly launcher: number;
  err(line: string): void;
}

/** A connection of its own, since a wait holds up every later reply on the one it is made on. */
class EventsConnection {
  readonly #connect: OpenDeps["connect"];
  #client: SeatdClient;

  constructor(connect: OpenDeps["connect"], client: SeatdClient) {
    this.#connect = connect;
    this.#client = client;
  }

  readonly ask = async (request: ProcessEventsRequest): Promise<ProcessEventsReply | undefined> => {
    if (this.#client.failure !== undefined) {
      const connected = await this.#connect();
      if (!connected.ok) {
        return undefined;
      }
      this.#client = connected.value;
    }
    const reply = await this.#client.call(PROCESS_EVENTS_VERB, {
      args: { ...request, [WAIT_TIMEOUT_ARGUMENT]: WAIT_MS },
      read: readProcessEventsReply,
    });
    if (reply.ok) {
      return reply.value;
    }
    return undefined;
  };

  close(): void {
    this.#client.close();
  }
}

/** The events of what runs below this launcher, from the daemon, or from the host itself where no daemon runs. */
async function openProcessEvents(deps: OpenDeps): Promise<ProcessEvents | undefined> {
  const connected = await deps.connect();
  if (!connected.ok) {
    return deps.own();
  }
  if (!connected.value.hasCapability(PROCESS_EVENTS_CAPABILITY)) {
    connected.value.close();
    return undefined;
  }
  const connection = new EventsConnection(deps.connect, connected.value);
  const events = await daemonProcessEvents({
    ask: connection.ask,
    root: deps.launcher,
    timer: deps.timer,
    closed: () => connection.close(),
    failed: () => deps.err("seatd-pipe: what the program starts is no longer recorded"),
  });
  if (events === undefined) {
    connection.close();
  }
  return events;
}

export { openProcessEvents };
