import type { ActionReceipt } from "@seatd/protocol/pipe-actions.types";
import type { AdapterFact } from "@seatd/protocol/pipe-interfaces.types";
import { isName } from "@seatd/protocol/pipe-interfaces-core";
import type { TranslatorAction, TranslatorOutput } from "@seatd/protocol/pipe-translators.types";
import { type InteractionScene, interactionScene } from "../acp/_acp-interaction-scene.ts";
import type { JsonRecord } from "../acp/acp.types.ts";
import { parseJsonRecordLine } from "../acp/acp-json.policy.ts";
import { agyAdapter } from "../adapters-v2/agy/agy-adapter.service.ts";
import { holdTogether } from "../adapters-v2/pipe-adapter.contract.ts";
import type { PipeAdapter } from "../adapters-v2/pipe-adapter.port.ts";
import type { DriverResult } from "../adapters-v2/pipe-adapter.types.ts";
import { driverAction } from "../stream-v2/pipe-driver-action.policy.ts";
import { desktopTranslator } from "./desktop-translator.service.ts";
import type { TranslatorSession } from "./pipe-translator.port.ts";
import { openTranslator } from "./pipe-translator.service.ts";

/*
 * The two ways a Claude Desktop client can reach one `agy`, over the same real session (`runAcpSession`) and the same
 * scripted fake `agy`: the bridge Desktop's sessions run today, and the `desktop` translator over the `agy` adapter.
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
  shown.length = 0;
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
  readonly adapter: PipeAdapter;
  readonly session: TranslatorSession;
  readonly shown: JsonRecord[] = [];
  readonly facts: AdapterFact[] = [];
  scene: InteractionScene | undefined;
  tail: Promise<void> = Promise.resolve();
  seq = 0;
  /** The setting the bridge was asked for and has not answered, as the launcher waits for one. */
  setting: string | undefined;
  /** Why a line of the bridge's could not be taken in, for the test to fail with. */
  failure: unknown;

  constructor(adapter: PipeAdapter, session: TranslatorSession) {
    this.adapter = adapter;
    this.session = session;
  }

  place(): { readonly child: number; readonly seq: number; readonly at: number } {
    this.seq += 1;
    return { child: GENERATION, seq: this.seq, at: this.seq };
  }

  inOrder(next: () => Promise<void>): Promise<void> {
    this.tail = this.tail.then(next);
    return this.tail;
  }

  async report(result: DriverResult): Promise<void> {
    if (result.unread !== undefined) {
      throw new Error(result.unread);
    }
    this.facts.push(...result.facts);
    for (const fact of result.facts) {
      await this.take(await this.session.onStream({ kind: "fact", ...this.place(), fact }));
      const { setting: id } = this;
      if (fact.name === "session" && id !== undefined) {
        this.setting = undefined;
        await this.settle(id, { isRefused: fact.payload.status === "failed", reason: fact.payload.detail });
      }
    }
  }

  /** What the translator gave: frames for Desktop, and actions for the program behind the adapter. */
  async take(output: TranslatorOutput): Promise<void> {
    for (const frame of output.frames) {
      const line = parseJsonRecordLine(frame);
      if (line === undefined) {
        throw new Error(`the translator wrote no JSON: ${frame}`);
      }
      this.shown.push(line);
    }
    for (const action of output.actions) {
      await this.act(action);
    }
  }

  async act(action: TranslatorAction): Promise<void> {
    const request = driverAction(action.pipeAction, GENERATION, OWNER);
    let result: DriverResult = { facts: [], input: [], outcome: "refused", reason: "it does not fit" };
    if (request !== undefined) {
      result = await this.adapter.driver.act(request);
    }
    for (const line of result.input) {
      this.scene?.stdin.pushText(line);
    }
    const isRefused = result.outcome === "refused";
    if (action.name.startsWith("set_") && !isRefused) {
      this.setting = action.id;
    }
    await this.report(result);
    if (this.setting !== action.id) {
      await this.settle(action.id, { isRefused, reason: result.reason });
    }
  }

  /** Tells the translator what became of an action. */
  async settle(id: string, end: { readonly isRefused: boolean; readonly reason: unknown }): Promise<void> {
    const at = this.place();
    let outcome: ActionReceipt["outcome"] = "applied";
    if (end.isRefused) {
      outcome = "refused";
    }
    const receipt: ActionReceipt = {
      sender: OWNER,
      id,
      generation: GENERATION,
      seq: at.seq,
      outcome,
      ...(isName(end.reason) && { detail: end.reason }),
    };
    await this.take(await this.session.onStream({ kind: "outcome", ...at, receipt }));
  }

  /** A line the bridge wrote, as the adapter reads it. */
  receive(line: JsonRecord): void {
    this.inOrder(async () => {
      await this.report(
        await this.adapter.driver.receive({ generation: GENERATION, chunk: `${JSON.stringify(line)}\n` }),
      );
    }).catch((error: unknown) => {
      this.failure ??= error;
    });
  }

  async settled(): Promise<void> {
    await this.tail;
    if (this.failure !== undefined) {
      throw this.failure;
    }
  }

  async gone(): Promise<void> {
    await this.settled();
    await this.report(await this.adapter.driver.replace(GENERATION + 1));
    holdTogether(this.adapter, this.facts);
  }

  say(line: JsonRecord): Promise<void> {
    return this.inOrder(async () => {
      await this.take(await this.session.onClient(`${JSON.stringify(line)}\n`));
    });
  }
}

async function translatorRoute(options: RouteOptions = {}): Promise<DesktopRoute> {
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
  const desktop = new TranslatedDesktop(adapter, opened.session);
  const scene = await interactionScene({
    ...options,
    isRecorded: true,
    alsoWrite: (line: JsonRecord): void => {
      desktop.receive(line);
    },
  });
  desktop.scene = scene;
  await desktop.settled();
  desktop.shown.length = 0;
  return {
    scene,
    shown: desktop.shown,
    say: (line: JsonRecord): Promise<void> => desktop.say(line),
    settled: (): Promise<void> => desktop.settled(),
    gone: (): Promise<void> => desktop.gone(),
  };
}

export type { DesktopRoute, RouteOptions };
export { bridgeRoute, translatorRoute };
