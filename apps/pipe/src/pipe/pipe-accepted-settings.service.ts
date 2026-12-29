import { createLatestAccepted } from "./pipe-latest-accepted.policy.ts";
import { isMoveLine, modelOfArgs, modelOfControlLine } from "./pipe-model-switch.policy.ts";
import type { RequestAnswer } from "./pipe-open-turn.policy.ts";
import { effortOfControlLine } from "./pipe-start-call.policy.ts";
import { effortOfArgs } from "./pipe-start-model.policy.ts";

/*
 * The model and effort a pipe seat's session runs on: its launch's, then whatever Desktop set and a program accepted;
 * and the folder Desktop moved it to. The model switch starts a replacement or goes back on this model in this folder,
 * and the start gate tells the sessions this one starts what it runs on; both read this one record.
 */

interface AcceptedSettings {
  /** Desktop's control `line` goes to a program: what it sets holds once that program accepts it. */
  noteAsked(line: string): void;
  /** A program was started on `model` and no answer of its is awaited: the model holds as it is. */
  startedOn(model: string): void;
  /** The running program relocated its working folder internally (such as `EnterWorktree`). */
  movedTo(nextFolder: string): void;
  model(): string | undefined;
  effort(): string | undefined;
  /** Where Desktop moved the session, as the program that moved it says; none while it is where it was launched. */
  folder(): string | undefined;
}

interface SettingsEdges {
  /** Tells how the program answered Desktop's request; absent where nobody reads the answers, and then asking counts. */
  onAccepted?: ((line: string, answer: RequestAnswer) => void) | undefined;
  /** The model or effort that holds may have changed. */
  onHeld?: (() => void) | undefined;
}

interface LaunchSettings {
  readonly model: string | undefined;
  readonly effort: string | undefined;
}

/** What a launch's own arguments start its program on. */
function launchSettings(plainArgs: readonly string[]): LaunchSettings {
  return { model: modelOfArgs(plainArgs), effort: effortOfArgs(plainArgs) };
}

function createAcceptedSettings(launched: LaunchSettings, edges: SettingsEdges): AcceptedSettings {
  const models = createLatestAccepted(launched.model);
  const efforts = createLatestAccepted(launched.effort);
  let folder: string | undefined;
  /** `hold` is what the program's acceptance of `line` does. */
  const onceAccepted = (line: string, hold: () => boolean): void => {
    const accept = (): void => {
      if (hold()) {
        edges.onHeld?.();
      }
    };
    if (edges.onAccepted === undefined) {
      accept();
      return;
    }
    edges.onAccepted(line, { accept });
  };
  return {
    noteAsked: (line: string): void => {
      const model = modelOfControlLine(line);
      const effort = effortOfControlLine(line);
      if (model !== undefined) {
        onceAccepted(line, models.ask(model));
      } else if (effort !== undefined) {
        onceAccepted(line, efforts.ask(effort));
      } else if (isMoveLine(line)) {
        // A program moves the session in the order it was asked, so its latest answer names where it is.
        edges.onAccepted?.(line, {
          accept: (movedTo?: string): void => {
            folder = movedTo ?? folder;
          },
        });
      }
    },
    startedOn: (model: string): void => {
      models.ask(model)();
      edges.onHeld?.();
    },
    movedTo: (nextFolder: string): void => {
      folder = nextFolder;
    },
    model: (): string | undefined => models.current(),
    effort: (): string | undefined => efforts.current(),
    folder: (): string | undefined => folder,
  };
}

export type { AcceptedSettings };
export { createAcceptedSettings, launchSettings };
