import type { AcpSessionDeps, JsonRecord } from "../acp/acp.types.ts";
import { translatorInput } from "../acp/acp-input-admission.service.ts";
import { parseJsonRecordLine, recordField, stringField } from "../acp/acp-json.policy.ts";
import { recordWireOf } from "../acp/acp-record-wire.service.ts";
import { runAcpSession } from "../acp/acp-session.service.ts";
import { agyAdapter } from "../adapters-v2/agy/agy-adapter.service.ts";
import { answerIn } from "../adapters-v2/agy/agy-record.policy.ts";
import { TRANSLATOR_DRAIN } from "../translator-drain.policy.ts";
import { desktopTranslator } from "../translators-v2/desktop-translator.service.ts";
import { openTranslator } from "../translators-v2/pipe-translator.service.ts";
import { AgentSession } from "./pipe-agent-session.service.ts";

const OWNER = "desktop";
type Options = Parameters<typeof runAcpSession>[2];
type TakeLine = (line: string, original?: JsonRecord) => void;

/** Only the launcher's private replacement handshake is outside the client protocol. */
class DesktopConnection {
  readonly link: AgentSession;
  readonly drains = new Set<string>();
  readonly deps: AcpSessionDeps;
  readonly wire: ReturnType<typeof recordWireOf<AcpSessionDeps>>;
  dispatch: TakeLine | undefined;
  identifyNext: string | undefined;

  constructor(deps: AcpSessionDeps, program: Pick<AgentSession["link"], "adapter" | "session">) {
    this.deps = deps;
    this.link = new AgentSession({
      ...program,
      owner: OWNER,
      now: deps.now,
      tell(text: string): void {
        const frame = parseJsonRecordLine(text);
        if (frame === undefined) {
          throw new Error("the Desktop translator wrote an invalid frame");
        }
        deps.writeLine(frame);
      },
      give: (text: string): void => {
        const line = this.wire.lineOf(text);
        if (line !== undefined) {
          if (this.dispatch === undefined) {
            throw new Error("the agent session is not taking commands");
          }
          this.dispatch(line);
        }
      },
    });
    this.wire = recordWireOf({
      ...deps,
      writeLine: (record: JsonRecord): void => {
        this.link.receive(`${JSON.stringify(record)}\n`);
        // Accepted is not stopped. Wait for the session's answer about this exact target.
        const answer = answerIn(record);
        if (answer !== undefined && this.link.stops.delete(answer.action)) {
          this.link.settle(answer.action, answer.refusal);
        }
      },
    });
  }

  write(frame: JsonRecord): void {
    const id = stringField(recordField(frame, "response"), "request_id");
    const isDrain = frame.type === "control_response" && id !== undefined && this.drains.delete(id);
    if (isDrain || (frame.type === "system" && frame.subtype === "seatd_told")) {
      this.deps.writeLine(frame);
    } else {
      this.wire.deps.writeLine(frame);
    }
  }

  bindInput(dispatch: TakeLine): TakeLine {
    this.dispatch = dispatch;
    return (line: string): void => {
      // The launcher's private marker belongs to the next physical line, not an adapter-generated command.
      const frame = translatorInput(this, line);
      if (frame === undefined) {
        return;
      }
      if (frame.type === "control_request" && recordField(frame, "request")?.subtype === TRANSLATOR_DRAIN) {
        const id = stringField(frame, "request_id");
        if (id !== undefined) {
          this.drains.add(id);
          dispatch(line);
          return;
        }
      }
      this.dispatch = (command: string): void => dispatch(command, frame);
      try {
        this.link.client(JSON.stringify(frame));
      } finally {
        this.dispatch = dispatch;
      }
    };
  }

  async run(lines: AsyncIterable<string>, options: Options): Promise<void> {
    const backend = { ...this.wire.deps, writeLine: (frame: JsonRecord): void => this.write(frame) };
    await runAcpSession(backend, lines, { ...options, bindInput: this.bindInput.bind(this) });
    this.link.receive("", true);
  }
}

async function runAgyDesktop(
  deps: AcpSessionDeps,
  lines: AsyncIterable<string>,
  options: Options = {},
): Promise<void> {
  const { launch } = deps;
  const sessionId = launch.resume ?? launch.sessionId ?? deps.uuid();
  const adapter = agyAdapter(OWNER, { isSessionOwner: true });
  const generation = 1;
  const translator = desktopTranslator({
    uuid: deps.uuid,
    ...(launch.model !== undefined && { model: launch.model }),
    ...(launch.effort !== undefined && { effort: launch.effort }),
    permissionMode: launch.permissionMode,
  });
  const opened = await openTranslator(translator, {
    source: sessionId,
    sessionId,
    actor: OWNER,
    generation,
    catalog: adapter.catalog,
  });
  if (!opened.ok) {
    throw new Error(opened.negotiation.reason);
  }
  const { session } = opened;
  const connection = new DesktopConnection(
    { ...deps, launch: { ...launch, sessionId } },
    { adapter, session },
  );
  try {
    connection.link.report(await adapter.driver.initialize(generation));
    connection.link.deliver(opened.initial);
    await connection.run(lines, options);
    connection.link.deliver(await session.close());
  } finally {
    await adapter.driver.close();
    if (!session.isClosed) {
      await session.close();
    }
  }
}

export { runAgyDesktop };
