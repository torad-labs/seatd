import { appendFileTextSync } from "../adapters/host-files/append-file.adapter.ts";
import type { TranscriptStore } from "./acp.types.ts";
import { describeError, errorCode } from "./acp-error.policy.ts";
import { currentTranscriptOf } from "./acp-transcript-rewind.policy.ts";
import { mendTranscriptBeforeRead, type TranscriptMendPlaces } from "./acp-transcript-repair.adapter.ts";

/* One session's Claude-format JSONL transcript: read and mended as it is first opened, and added to a line at a time.
 * What a rewind took back is read no more. */

const TRANSIENT_APPEND_CODES = new Set(["EINTR", "EBUSY", "EAGAIN"]);

function appendTextWithRetry(
  path: string,
  text: string,
  appendText: (filePath: string, content: string) => void,
): void {
  try {
    appendText(path, text);
  } catch (error: unknown) {
    const code = errorCode(error);
    if (code !== undefined && TRANSIENT_APPEND_CODES.has(code)) {
      appendText(path, text);
      return;
    }
    throw error;
  }
}

/** The transcript at the path `pathOf` gives when it is read or added to: it moves with its session. */
function createTranscriptStore(
  pathOf: () => string | undefined,
  mend: TranscriptMendPlaces,
  storeOptions?: { appendText?(filePath: string, text: string): void },
): TranscriptStore {
  let writeChain: Promise<void> = Promise.resolve();
  let isMended = false;
  const appendText = storeOptions?.appendText ?? appendFileTextSync;
  return {
    readExisting: async (): Promise<string | undefined> => {
      const path = pathOf();
      if (path === undefined) {
        return undefined;
      }
      if (!isMended) {
        isMended = true;
        await mendTranscriptBeforeRead(path, mend);
      }
      const file = Bun.file(path);
      if (!(await file.exists())) {
        return undefined;
      }
      try {
        return currentTranscriptOf(await file.text());
      } catch (error: unknown) {
        if (errorCode(error) !== "ENOENT") {
          mend.log(`seatd-pipe: could not read transcript ${path}: ${describeError(error)}`);
        }
        return undefined;
      }
    },
    appendLine: (line: string, options?: { readonly isRequired?: boolean }): Promise<void> => {
      const placed = pathOf();
      if (placed === undefined) {
        if (options?.isRequired === true) {
          return Promise.reject(new Error("no transcript path for a required record"));
        }
        return Promise.resolve();
      }
      const previous = writeChain;
      const done = Promise.withResolvers<void>();
      writeChain = done.promise;
      return previous.then(() => {
        // The session may have moved while the lines before this one were written.
        const path = pathOf() ?? placed;
        try {
          appendTextWithRetry(path, `${line}\n`, appendText);
        } catch (error: unknown) {
          mend.log(`seatd-pipe: could not append transcript line to ${path}: ${describeError(error)}`);
          throw error;
        } finally {
          done.resolve();
        }
      });
    },
  };
}

export { createTranscriptStore };
