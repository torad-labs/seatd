import type { ClientFailure } from "@seatd/client/client-failure";
import { managed, type SeatdClient } from "@seatd/client/seatd-client";
import type { Result } from "@seatd/protocol/protocol-result";
import type { TerminalTurnReading } from "@seatd/protocol/terminal-turn";
import type { Answer, TerminalDaemon, TerminalInput } from "./terminal-bridge.types.ts";

type Connect = () => Promise<Result<SeatdClient, { readonly reason: string }>>;

/** What the terminal runs, as the bridge was given it. */
interface TerminalProgram {
  readonly seat: string;
  readonly argv: readonly [string, ...string[]];
  readonly cwd: string;
  readonly env: Readonly<Record<string, string>>;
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
  readonly #seat: string;
  #client: SeatdClient | undefined;

  constructor(connect: Connect, seat: string) {
    this.#connect = connect;
    this.#seat = seat;
  }

  async #with<Value>(call: (client: SeatdClient) => Promise<Answer<Value>>): Promise<Answer<Value>> {
    if (this.#client === undefined || this.#client.failure !== undefined) {
      this.#client?.close();
      this.#client = undefined;
      const connected = await this.#connect();
      if (!connected.ok) {
        return { kind: "unanswered", reason: connected.error.reason };
      }
      this.#client = connected.value;
    }
    return await call(this.#client);
  }

  start(program: TerminalProgram): Promise<Answer<undefined>> {
    const [provider, ...extraArgs] = program.argv;
    return this.#with(async (client) => {
      const spawned = await client.spawn({
        seat: program.seat,
        provider,
        extraArgs,
        workDir: program.cwd,
        env: program.env,
      });
      return answerOf(spawned, () => undefined);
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

  async stop(): Promise<void> {
    await this.#with(async (client) => answerOf(await client.kill(this.#seat), () => undefined));
    this.#client?.close();
  }
}

export type { Connect, TerminalProgram };
export { ConnectedTerminal };
