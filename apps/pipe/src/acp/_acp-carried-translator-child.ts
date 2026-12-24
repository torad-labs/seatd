import { dieAtSignal } from "./_acp-carried-crash.adapter.ts";
import type { AskedSession } from "./acp-carried-launches.policy.ts";
import type { FolderSession } from "./acp-carried-records.policy.ts";
import { type ConnectionWitnesses, createConnectionWitnesses } from "./acp-connection-witnesses.adapter.ts";
import { createGenerations, type LaunchWitness } from "./acp-launch-witness.adapter.ts";
import type { WitnessedRow } from "./acp-task-lifecycle.types.ts";

/*
 * Another process of `seatd-pipe --agy`, as far as its launch witnesses go, for the carried-launch tests
 * (`_acp-carried-scene.ts`): a translator with the real witnesses and the host's own lease, which does what it is
 * asked on its standard input, one JSON line each, answers each with one line, and holds what it holds until it is
 * killed. Two of these and the test's own process are three real contenders for one folder.
 *
 * It can also be made to die in the middle of a Stop (`stop`), as a translator that crashes there does: at the
 * system's own edge, where the stop's signal is handed to the host, either just before the signal is sent or just
 * after, and before anything more of the stop is written. Nothing of seatd-pipe's own is replaced for that.
 */

/** How long a take-over is tried again for, so that contenders started together really meet. */
const POLL_MS = 5;

type Asked =
  | { readonly do: "connect" }
  | { readonly do: "row"; readonly dir: string; readonly row: WitnessedRow }
  | { readonly do: "close"; readonly dir: string }
  | { readonly do: "takeOver"; readonly asked: AskedSession; readonly forMs: number }
  | { readonly do: "rows" }
  | { readonly do: "stop"; readonly rowId: string; readonly dieAt: "beforeSignal" | "afterSignal" }
  | { readonly do: "closeAll" };

/** The program itself, for whoever starts it. */
const CARRIED_TRANSLATOR_PROGRAM: string = import.meta.path;

interface Translator {
  readonly witnesses: ConnectionWitnesses;
  readonly open: Map<string, LaunchWitness>;
}

function translatorOf(root: string, session: FolderSession): Translator {
  const witnesses = createConnectionWitnesses({
    env: Object.fromEntries([
      ["HOME", root],
      ["XDG_RUNTIME_DIR", root],
      ["PATH", Bun.env.PATH],
    ]),
    isScheduleDenied: false,
    session,
    generations: createGenerations(),
    log: (): void => undefined,
  });
  return { witnesses, open: new Map<string, LaunchWitness>() };
}

function rows(translator: Translator): readonly string[] {
  return translator.witnesses.carried.rows().map((row) => row.rowId);
}

/** Takes over what `asked`'s session left, again and again until it holds a row or `forMs` has passed. */
async function takeOver(
  translator: Translator,
  how: { readonly asked: AskedSession; readonly forMs: number },
): Promise<readonly string[]> {
  const until = Date.now() + how.forMs;
  for (;;) {
    await translator.witnesses.takeOver(how.asked).swept;
    if (rows(translator).length > 0 || Date.now() >= until) {
      return rows(translator);
    }
    await Bun.sleep(POLL_MS);
  }
}

async function answer(translator: Translator, asked: Asked): Promise<unknown> {
  const { witnesses, open } = translator;
  if (asked.do === "stop") {
    dieAtSignal(asked.dieAt);
    // Answered only by a stop that signalled nothing: one that reaches its signal ends this process there.
    return { stopped: await witnesses.carried.stop(asked.rowId) };
  }
  if (asked.do === "connect") {
    const witness = witnesses.start();
    if (witness === undefined) {
      return { failure: "no launch witness could be made" };
    }
    open.set(witness.dir, witness);
    return { dir: witness.dir, binDir: witness.binDir, generation: witness.generation };
  }
  if (asked.do === "row") {
    open.get(asked.dir)?.noteRow?.(asked.row);
    return {};
  }
  if (asked.do === "close") {
    open.get(asked.dir)?.close();
    return {};
  }
  if (asked.do === "takeOver") {
    return { rows: await takeOver(translator, asked) };
  }
  if (asked.do === "closeAll") {
    witnesses.closeAll();
    return {};
  }
  return { rows: rows(translator) };
}

async function runTranslator(): Promise<void> {
  const [root = "", sessionText = "{}"]: readonly string[] = Bun.argv.slice(2);
  const session: FolderSession = JSON.parse(sessionText);
  const translator = translatorOf(root, session);
  for await (const line of console) {
    const asked: Asked = JSON.parse(line);
    await Bun.write(Bun.stdout, `${JSON.stringify(await answer(translator, asked))}\n`);
  }
}

if (Bun.main === import.meta.path) {
  await runTranslator();
}

export { CARRIED_TRANSLATOR_PROGRAM };
