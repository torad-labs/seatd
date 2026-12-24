import type { JsonRecord, WakeupTranscriptStep, WakeupWatcher } from "../../acp/acp.types.ts";
import { describeError } from "../../acp/acp-error.policy.ts";
import { stringField } from "../../acp/acp-json.policy.ts";
import type {
  AgentAnswer,
  AgyConnection,
  AgyNews,
  AgyOpened,
  AgyOpening,
  AgyPrompt,
} from "../../acp/agy-connection.types.ts";
import { AgyEndedEarly } from "./agy-ended-early.policy.ts";
import { answerOf, newsOf } from "./agy-news.policy.ts";
import { NewsQueue } from "./agy-news-queue.service.ts";
import { AgyPipe } from "./agy-pipe.service.ts";
import type { AgyEvent, AgyHookRun, AgyPipeDeps, AgySettings } from "./agy-pipe.types.ts";
import { isUnknownConversation } from "./agy-pipe-lines.policy.ts";

/* One session's `agy`, over the driver of its pipe: opened, spoken to, and heard as the session hears any agent. */

const BUSY_BEHIND =
  "agy changes its model or effort only by starting again, which would end the work it has running in the background. Stop that work or let it finish first.";

type EffortRefusal = Parameters<AgyPipeDeps["onEffortRefused"]>[0];

/** What the connection needs of the machine besides the process itself. */
interface AgyConnectionEdges extends Pick<AgyPipeDeps, "start" | "stopCommands" | "commandEnds" | "log"> {
  watch(conversation: string, onStep: (step: WakeupTranscriptStep) => void): WakeupWatcher;
  /** The marks of the instructions the conversation holds since `agy` last compacted it. */
  marksHeld(conversation: string): Promise<readonly string[]>;
  /** Puts an image where `agy` can read it; answers with its path. */
  saveImage(image: JsonRecord): string;
}

class AgySession {
  readonly edges: AgyConnectionEdges;
  readonly news = new NewsQueue();
  readonly pipe: AgyPipe;
  watcher: WakeupWatcher | undefined;

  constructor(edges: AgyConnectionEdges) {
    this.edges = edges;
    this.pipe = new AgyPipe(
      {
        ...edges,
        readTranscript: async (): Promise<void> => await this.watcher?.pollNow?.(),
        tell: (event: AgyEvent): void => this.news.push(newsOf(event)),
        onEffortRefused: (refusal: EffortRefusal): void =>
          this.news.push({ kind: "effort_refused", ...refusal }),
        onLost: (): void => this.end(),
      },
      {},
    );
  }

  async open(opening: AgyOpening): Promise<AgyOpened> {
    const { conversation, model, effort } = opening;
    this.pipe.configure({ model, effort });
    try {
      return await this.start(conversation);
    } catch (error: unknown) {
      if (error instanceof AgyEndedEarly) {
        return { kind: "failed", reason: undefined };
      }
      const reason = describeError(error);
      if (conversation === undefined || !isUnknownConversation(reason)) {
        return { kind: "failed", reason };
      }
    }
    return await this.open({ ...opening, conversation: undefined });
  }

  async start(asked: string | undefined): Promise<AgyOpened> {
    await this.pipe.open(asked);
    const { conversation, model } = this.pipe.runner;
    if (conversation === undefined) {
      throw new Error("agy named no conversation");
    }
    this.watcher = this.edges.watch(conversation, (step) => this.pipe.step(step));
    await this.watcher.resumeFromEnd();
    if (asked !== undefined) {
      this.pipe.intake.held = new Set(await this.edges.marksHeld(conversation));
    }
    return { kind: "opened", conversation, isResumed: asked !== undefined, model };
  }

  async prompt(prompt: AgyPrompt): Promise<AgentAnswer> {
    const text = prompt.blocks.map((block) => stringField(block, "text") ?? "").join("");
    return answerOf(await this.pipe.send({ ...prompt, text }));
  }

  configure(settings: AgySettings): AgentAnswer {
    if (this.pipe.configure(settings)) {
      return { kind: "result", result: {} };
    }
    return { kind: "refused", message: BUSY_BEHIND };
  }

  stop(): void {
    this.pipe.stop().catch((error: unknown): void => {
      this.edges.log(`seatd-pipe: could not stop agy's turn: ${describeError(error)}`);
    });
  }

  end(): void {
    this.watcher?.stop();
    this.news.end();
  }

  close(): void {
    this.end();
    this.pipe.close();
  }
}

/** What the session has of it, but for what the process's own edges add. */
type AgyLink = Omit<AgyConnection, "lastWords" | "images"> & { hook(run: AgyHookRun): void };

function linkAgy(edges: AgyConnectionEdges): AgyLink {
  const session = new AgySession(edges);
  const { pipe } = session;
  return {
    open: (opening: AgyOpening): Promise<AgyOpened> => session.open(opening),
    saveImage: (image: JsonRecord): string => edges.saveImage(image),
    prompt: (prompt: AgyPrompt): Promise<AgentAnswer> => session.prompt(prompt),
    stop: (): void => session.stop(),
    stopSubagent: (conversation: string): boolean => pipe.background.subagents.stop(conversation),
    configure: (settings: AgySettings): AgentAnswer => session.configure(settings),
    instruct: (brief: string | undefined): void => pipe.intake.instruct(brief),
    allow: (ask: string): void => pipe.decide(ask, { kind: "allow" }),
    refuse: (ask: string, text: string): void => pipe.decide(ask, { kind: "deny", text }),
    reply: (question: string, text: string): void => pipe.decide(question, { kind: "answer", text }),
    incoming: (): AsyncIterable<AgyNews> => session.news,
    hook: (run: AgyHookRun): void => pipe.hook(run),
    close: (): void => session.close(),
  };
}

export type { AgyConnectionEdges, AgyLink };
export { linkAgy };
