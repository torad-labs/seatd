import { afterAll, expect, test } from "bun:test";
import { CONVERSATION, commandCall, STEP } from "./_acp-launch-witness-scene.ts";
import { endOwned, ownChild, ownFolder } from "./_acp-owned-processes.ts";
import { parseJsonRecordLine, stringField } from "./acp-json.policy.ts";

// A translator already running before a fixed-path update invokes the new executable with the old hook argv.
// These are its two on-disk protocols. No processes are selected or signalled in these tests; the hook each call
// starts and the folder it is given are owned before the test can be suspended, and ended with the file if Bun times it out.

afterAll(endOwned);

const PIPE_ENTRY: string = new URL("../main.ts", import.meta.url).pathname;
const CALL_ID = "call_upgrade";
const COMMAND = "printf '%s\\n' ready";
const NAMES: readonly string[] = [CALL_ID, `${CONVERSATION}-task-${STEP}`];

async function callHook(dir: string, flags: readonly string[]): Promise<string | undefined> {
  const hook = Bun.spawn([process.execPath, PIPE_ENTRY, "--acp-launch-hook", dir, ...flags], {
    stdin: new Blob([JSON.stringify(commandCall(CALL_ID, COMMAND))]),
    stdout: "pipe",
    stderr: "pipe",
  });
  const endHook = ownChild(hook);
  try {
    const reply = parseJsonRecordLine(await new Response(hook.stdout).text());
    if ((await hook.exited) !== 0) {
      throw new Error("launch hook failed");
    }
    return stringField(reply, "decision");
  } finally {
    endHook();
  }
}

interface Layout {
  readonly layout: string;
  /** The suffixes of the announcement's files, and what each holds. */
  readonly files: string[];
  readonly contents: string[];
}

const LAYOUTS: readonly Layout[] = [
  { layout: "separate names", files: [".id", ".cmd"], contents: [`${NAMES.join("\n")}\n`, COMMAND] },
  { layout: "single announcement", files: [""], contents: [`${NAMES.join(" ")}\n${COMMAND}`] },
];

test.each(LAYOUTS)(
  "an old $layout shim can read the upgraded hook's announcement",
  async ({ layout, files, contents }) => {
    const dir = `/tmp/seatd-hook-upgrade-${crypto.randomUUID()}`;
    const endDir = ownFolder(dir);
    try {
      await Bun.$`mkdir ${dir}/calls ${dir}/launches`.quiet();
      if (layout === "single announcement") {
        await Bun.$`mkdir ${dir}/doubt`.quiet();
      }
      expect(await callHook(dir, [])).toBe("allow");
      const base = `${dir}/calls/${CONVERSATION}.${CALL_ID}`;
      expect(await Promise.all(files.map((suffix) => Bun.file(base + suffix).text()))).toEqual(contents);
    } finally {
      endDir();
    }
  },
);

test("a command is refused when its hook cannot create the invocation binding", async () => {
  const absent = `/tmp/seatd-missing-witness-${crypto.randomUUID()}`;
  expect(await callHook(absent, ["--bound-launch"])).toBe("deny");
});
