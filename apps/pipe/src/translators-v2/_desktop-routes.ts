import type { ActionReceipt } from "@seatd/protocol/pipe-actions.types";
import type { TranslatorAction, TranslatorOutput } from "@seatd/protocol/pipe-translators.types";
import { type InteractionScene, interactionScene } from "../acp/_acp-interaction-scene.ts";
import type { JsonRecord } from "../acp/acp.types.ts";
import { parseJsonRecordLine } from "../acp/acp-json.policy.ts";
import { claudeStreamAdapter } from "../adapters-v2/claude-stream-adapter.service.ts";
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
}

async function bridgeRoute(): Promise<DesktopRoute> {
  const shown: JsonRecord[] = [];
  const scene = await interactionScene({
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
  scene: InteractionScene | undefined;
  tail: Promise<void> = Promise.resolve();
  seq = 0;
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
    for (const fact of result.facts) {
      await this.take(await this.session.onStream({ kind: "fact", ...this.place(), fact }));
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
    await this.report(result);
    let outcome: ActionReceipt["outcome"] = "applied";
    if (result.outcome === "refused") {
      outcome = "refused";
    }
    const at = this.place();
    const receipt: ActionReceipt = {
      sender: OWNER,
      id: action.id,
      generation: GENERATION,
      seq: at.seq,
      outcome,
      ...(result.reason !== undefined && { detail: result.reason }),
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

  say(line: JsonRecord): Promise<void> {
    return this.inOrder(async () => {
      await this.take(await this.session.onClient(`${JSON.stringify(line)}\n`));
    });
  }
}

async function translatorRoute(): Promise<DesktopRoute> {
  const adapter = claudeStreamAdapter(OWNER, "agy");
  await adapter.driver.initialize(GENERATION);
  const opened = await openTranslator(desktopTranslator({ model: "claude-antigravity--gem-4-neon" }), {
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
  };
}

export type { DesktopRoute };
export { bridgeRoute, translatorRoute };
