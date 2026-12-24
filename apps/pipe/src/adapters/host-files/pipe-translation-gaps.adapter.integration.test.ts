import { expect, test } from "bun:test";
import type { AdapterCatalog } from "@seatd/protocol/pipe-interfaces.types";
import type { TranslatorOutput, TranslatorStreamEvent } from "@seatd/protocol/pipe-translators.types";
import { Translation } from "../../stream-v2/pipe-translate.service.ts";
import type { TranslatorSession } from "../../translators-v2/pipe-translator.port.ts";
import { CATALOG, CHILD, inFolder, TEXT } from "./_journal-scene.ts";
import { openPipeJournalFiles } from "./pipe-journal-store.adapter.ts";

const SEGMENT_BYTES = 262_144;
const MANY = 8000;
const RAW: AdapterCatalog = { ...CATALOG, revision: "1", evidenceKinds: [] };
const NOTHING: TranslatorOutput = { frames: [], actions: [] };

/** A translator that only listens. */
function listener(heard: TranslatorStreamEvent[]): TranslatorSession {
  const answer = (): Promise<TranslatorOutput> => Promise.resolve(NOTHING);
  return {
    hasEnded: false,
    name: "listener",
    negotiation: {
      ok: true,
      translator: "listener",
      adapter: "raw",
      revision: "1",
      available: { interfaces: [], actions: [] },
      unavailable: { interfaces: [], actions: [] },
    },
    generation: 1,
    isClosed: false,
    onStream(event: TranslatorStreamEvent): Promise<TranslatorOutput> {
      heard.push(event);
      return answer();
    },
    onClient: answer,
    onRefused: () => undefined,
    replace: answer,
    close: answer,
  };
}

/** What a translator hears of a program that printed far more than is kept before the translator got to it. */
async function heardLate(
  root: string,
  options: {
    readonly descriptor: "stdout" | "stderr";
    readonly keptBytes?: number;
    readonly isDiskFull?: boolean;
  },
): Promise<TranslatorStreamEvent[]> {
  const opened = openPipeJournalFiles({
    directory: `${root}/journal`,
    segmentBytes: SEGMENT_BYTES,
    isRequired: false,
    ...(options.keptBytes !== undefined && { keptBytes: async () => options.keptBytes ?? 0 }),
    failAppend: () => {
      if (options.isDiskFull === true) {
        return { reason: "ENOSPC", isPersistent: true };
      }
    },
  });
  const { journal } = opened;
  const heard: TranslatorStreamEvent[] = [];
  const problems: string[] = [];
  const destination = (): never => {
    throw new Error("nothing is asked of the program");
  };
  const translation = new Translation(
    listener(heard),
    { journal, actions: { destination } },
    {
      err: (line: string): void => {
        problems.push(line);
      },
      stopped: (error: unknown): void => {
        problems.push(String(error));
      },
    },
  );
  translation.start(RAW, NOTHING);
  journal.append(CATALOG);
  for (let index = 0; index < MANY; index += 1) {
    journal.append({ kind: "output", descriptor: options.descriptor, text: `${index} ${TEXT}\n` }, CHILD);
  }
  await Bun.sleep(0);
  journal.seal(0);
  await translation.close();
  opened.close();
  if (problems.length > 0) {
    throw new Error(problems.join("; "));
  }
  return heard;
}

test("a translator that comes too late for part of a journal is told which part, and that it is not all", async () => {
  await inFolder(async (root) => {
    const heard = await heardLate(root, { descriptor: "stderr", keptBytes: SEGMENT_BYTES });
    const [gap, next] = heard;
    expect(gap).toMatchObject({
      kind: "gap",
      reason: "dropped",
      detail: expect.stringContaining("keeps 1 to"),
    });
    expect(next?.seq).toBe((gap?.seq ?? 0) + 1);
    expect(heard.filter((event) => event.kind === "gap")).toHaveLength(1);
    expect(heard.at(-1)).toMatchObject({ kind: "closed", isComplete: false });
  });
});

test("a full disk costs a translator nothing of what the program says", async () => {
  await inFolder(async (root) => {
    const heard = await heardLate(root, { descriptor: "stderr", isDiskFull: true });
    expect(heard.filter((event) => event.kind === "gap")).toEqual([]);
    expect(heard.filter((event) => event.kind === "output")).toHaveLength(MANY);
  });
});

test("what a program says on stdout reaches its translator whatever is kept of its journal", async () => {
  await inFolder(async (root) => {
    const heard = await heardLate(root, { descriptor: "stdout", keptBytes: SEGMENT_BYTES });
    const said = heard.flatMap((event) => {
      if (event.kind === "output" && event.text !== undefined) {
        return [event.text];
      }
      return [];
    });
    expect(said).toEqual(Array.from({ length: MANY }, (_, index) => `${index} ${TEXT}\n`));
  });
});
