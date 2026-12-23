import type { AdapterFact } from "@seatd/protocol/pipe-interfaces.types";
import { controlLine, findControlReply } from "../acp/_acp-fake.ts";
import { type InteractionScene, interactionScene } from "../acp/_acp-interaction-scene.ts";
import { waitUntil } from "../acp/_acp-wait.ts";
import type { JsonRecord } from "../acp/acp.types.ts";
import { parseJsonRecordLine } from "../acp/acp-json.policy.ts";
import { agyAdapter } from "../adapters-v2/agy/agy-adapter.service.ts";
import { answerIn } from "../adapters-v2/agy/agy-record.policy.ts";
import { holdTogether } from "../adapters-v2/pipe-adapter.contract.ts";
import type { DriverResult } from "../adapters-v2/pipe-adapter.types.ts";
import { AgentSession } from "../stream-v2/pipe-agent-session.service.ts";
import { desktopTranslator } from "./desktop-translator.service.ts";
import { openTranslator } from "./pipe-translator.service.ts";

/*
 * The two ways a Claude Desktop client can reach one `agy`, over the same real session (`runAcpSession`) and the same
 * scripted fake `agy`: the session contract as a reference, and the `desktop` translator over the `agy` adapter.
 * Desktop says the same lines on both, and what each shows it is kept, so a test can set one beside the other.
 */

const OWNER = "desktop";
const GENERATION = 1;

interface DesktopRoute {
  readonly scene: InteractionScene;
  /** Everything Desktop was shown since the session opened, in order. */
  readonly shown: JsonRecord[];
  /** Desktop writes a line. Settles once this route has passed it on. */
  say(line: JsonRecord): Promise<void>;
  /** Settles once everything written so far has been taken in. */
  settled(): Promise<void>;
  /** The program is gone. Throws when what its adapter told of it, if it has one, does not hold together. */
  gone?(): Promise<void>;
}

/** How many `agy`s the bridge may start, one after another, how many of its starts work, and how the others fail. */
type RouteOptions = Pick<
  NonNullable<Parameters<typeof interactionScene>[0]>,
  "agyCount" | "workingStarts" | "isFailureThrown"
>;

async function bridgeRoute(options: RouteOptions = {}): Promise<DesktopRoute> {
  const shown: JsonRecord[] = [];
  const scene = await interactionScene({
    ...options,
    alsoWrite: (line: JsonRecord): void => {
      shown.push(line);
    },
  });
  return {
    scene,
    shown,
    say: (line: JsonRecord): Promise<void> => {
      scene.stdin.push(line);
      return Promise.resolve();
    },
    settled: (): Promise<void> => Promise.resolve(),
  };
}

/** The adapter and the translator joined as the launcher joins them, one event or client line at a time. */
class TranslatedDesktop {
  readonly adapter: AgentSession["link"]["adapter"];
  readonly session: AgentSession["link"]["session"];
  readonly shown: JsonRecord[] = [];
  readonly facts: AdapterFact[] = [];
  stdin: InteractionScene["stdin"] | undefined;
  readonly link: AgentSession;
  /** Why a line of the bridge's could not be taken in, for the test to fail with. */
  failure: unknown;

  constructor(adapter: AgentSession["link"]["adapter"], session: AgentSession["link"]["session"]) {
    this.adapter = adapter;
    this.session = session;
    this.link = new AgentSession({
      adapter,
      session,
      owner: OWNER,
      now: (): number => this.link.sequence,
      give: (line: string): void => this.stdin?.pushText(line),
      tell: (frame: string): void => {
        const line = parseJsonRecordLine(frame);
        if (line === undefined) {
          throw new Error(`the translator wrote no JSON: ${frame}`);
        }
        this.shown.push(line);
      },
    });
  }

  report(result: DriverResult): void {
    this.facts.push(...result.facts);
    this.link.report(result);
  }

  /** A line the bridge wrote, as the adapter reads it. */
  receive(line: JsonRecord): void {
    try {
      this.report(
        this.adapter.driver.receiveNow({ generation: GENERATION, chunk: `${JSON.stringify(line)}\n` }),
      );
      const answer = answerIn(line);
      if (answer !== undefined && this.link.stops.delete(answer.action)) {
        this.link.settle(answer.action, answer.refusal);
      }
    } catch (error) {
      this.failure ??= error;
    }
  }

  settled(): Promise<void> {
    if (this.failure !== undefined) {
      return Promise.reject(this.failure);
    }
    return Promise.resolve();
  }

  async gone(): Promise<void> {
    await this.settled();
    this.report(await this.adapter.driver.replace(GENERATION + 1));
    holdTogether(this.adapter, this.facts);
  }

  say(line: JsonRecord): Promise<void> {
    this.link.client(`${JSON.stringify(line)}\n`);
    return this.settled();
  }
}

async function translatedDesktop(): Promise<TranslatedDesktop> {
  const adapter = agyAdapter(OWNER);
  await adapter.driver.initialize(GENERATION);
  const opened = await openTranslator(desktopTranslator(), {
    source: "agy",
    sessionId: "desktop-session",
    actor: OWNER,
    generation: GENERATION,
    catalog: adapter.catalog,
  });
  if (!opened.ok) {
    throw new Error(opened.negotiation.reason);
  }
  return new TranslatedDesktop(adapter, opened.session);
}

async function translatorRoute(options: RouteOptions = {}): Promise<DesktopRoute> {
  const desktop = await translatedDesktop();
  const scene = await interactionScene({
    ...options,
    isRecorded: true,
    alsoWrite: (line: JsonRecord): void => {
      desktop.receive(line);
    },
  });
  desktop.stdin = scene.stdin;
  await desktop.say(controlLine("init-1", { subtype: "initialize" }));
  await waitUntil(() => findControlReply(desktop.shown, "init-1") !== undefined, "the session initialized");
  await desktop.settled();
  return {
    scene,
    shown: desktop.shown,
    say: (line: JsonRecord): Promise<void> => desktop.say(line),
    settled: (): Promise<void> => desktop.settled(),
    gone: (): Promise<void> => desktop.gone(),
  };
}

export type { DesktopRoute, RouteOptions };
export { bridgeRoute, translatedDesktop, translatorRoute };
