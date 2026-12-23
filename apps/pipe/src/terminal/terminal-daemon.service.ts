import type { ClientFailure } from "@seatd/client/client-failure";
import { managed, type SeatdClient } from "@seatd/client/seatd-client";
import { err, type Result } from "@seatd/protocol/protocol-result";
import type { TerminalTurnReading } from "@seatd/protocol/terminal-turn";
import type { Answer, TerminalDaemon, TerminalInput } from "./terminal-bridge.types.ts";

type Connect = () => Promise<Result<SeatdClient, { readonly reason: string }>>;

/** What the terminal runs, as the bridge was given it. */
interface TerminalProgram {
  readonly seat: string;
  readonly argv: readonly [string, ...string[]];
  readonly cwd: string;
  readonly env: Readonly<Record<string, string>>;
  /** The session it is of, which its seat carries: the daemon ends it by that, as a name can be another's later. */
  readonly source: string | undefined;
  /** The group its session runs in, so that the terminal does not run outside the session's caps. */
  readonly group: string | undefined;
}

function answerOf<Value, Read>(
  result: Result<Value, ClientFailure>,
  read: (value: Value) => Read,
): Answer<Read> {
  if (result.ok) {
    return { kind: "answered", value: read(result.value) };
  }
  if (result.error.kind === "refused") {
    return { kind: "refused", reason: result.error.reason };
  }
  return { kind: "unanswered", reason: result.error.reason };
}

/** The daemon over the shared client, connected again whenever the connection is gone. */
class ConnectedTerminal implements TerminalDaemon {
  readonly #connect: Connect;
  /** The terminal's seat: by its name until it has started, and then by that run of it, which no other has. */
  #seat: string;
  #client: SeatdClient | undefined;
  /** The one connection being made, for everybody who asks meanwhile. */
  #connecting: ReturnType<Connect> | undefined;
  #isStopped: boolean;
  /** What its seat carries, once it was started: the session it is of. */
  #source: string | undefined;

  constructor(connect: Connect, seat: string) {
    this.#connect = connect;
    this.#seat = seat;
    this.#isStopped = false;
  }

  async #connected(): ReturnType<Connect> {
    try {
      const connected = await this.#connect();
      if (!connected.ok) {
        return connected;
      }
      if (this.#isStopped) {
        connected.value.close();
        return err({ reason: "the terminal has been stopped" });
      }
      this.#client = connected.value;
      return connected;
    } finally {
      this.#connecting = undefined;
    }
  }

  async #with<Value>(call: (client: SeatdClient) => Promise<Answer<Value>>): Promise<Answer<Value>> {
    let client = this.#client;
    if (client === undefined || client.failure !== undefined) {
      client?.close();
      this.#client = undefined;
      this.#connecting ??= this.#connected();
      const connected = await this.#connecting;
      if (!connected.ok) {
        return { kind: "unanswered", reason: connected.error.reason };
      }
      client = connected.value;
    }
    return await call(client);
  }

  /** Starts it, and answers what it is known by from then on. */
  start(program: TerminalProgram): Promise<Answer<string>> {
    const [provider, ...extraArgs] = program.argv;
    return this.#with(async (client) => {
      const spawned = await client.spawn({
        seat: program.seat,
        provider,
        extraArgs,
        workDir: program.cwd,
        env: program.env,
        ...(program.source !== undefined && { episodeLabel: program.source }),
        ...(program.group !== undefined && { group: program.group }),
      });
      const started = answerOf(spawned, ({ episode }) => episode ?? program.seat);
      if (started.kind === "answered") {
        this.#source = program.source;
        this.#seat = started.value;
      }
      return started;
    });
  }

  send(input: TerminalInput): Promise<Answer<string>> {
    return this.#with(async (client) => {
      const sent = await client.sendMessage({
        seat: this.#seat,
        text: input.text,
        idempotencyKey: input.id,
        delivery: "terminal",
        verbatim: true,
      });
      return answerOf(sent, ({ messageId }) => messageId);
    });
  }

  turn(messageId: string): Promise<Answer<TerminalTurnReading>> {
    return this.#with(async (client) =>
      answerOf(await managed(client, { op: "terminalTurn", messageId }), (turn) => turn),
    );
  }

  isAlive(): Promise<Answer<boolean>> {
    return this.#with(async (client) => answerOf(await client.alive(this.#seat), ({ isAlive }) => isAlive));
  }

  /** Ends it as its session does, which the source says: without one, somebody would be stopping the session itself. */
  async stop(): Promise<void> {
    await this.#with(async (client) =>
      answerOf(await client.kill(this.#seat, this.#source), () => undefined),
    );
    this.#isStopped = true;
    this.#client?.close();
  }
}

export type { Connect, TerminalProgram };
export { ConnectedTerminal };
