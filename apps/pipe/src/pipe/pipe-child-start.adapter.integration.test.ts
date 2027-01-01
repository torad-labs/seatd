import { expect, test } from "bun:test";
import { openPipeJournalReader } from "../adapters/host-files/pipe-journal-reader.adapter.ts";
import { realPathOf } from "../adapters/host-files/real-path.adapter.ts";
import { untilSeenToEnd } from "./_pipe-launcher-scene.adapter.ts";

/*
 * How the launcher starts its program, as its caller sees it: on pipes, or on a terminal the launcher holds when the
 * launch asks for one. Each launch is a real `seatd-pipe` with the system's own programs behind it, since a program
 * only does what it does on a terminal when the terminal is one.
 */

const ENTRY = Bun.fileURLToPath(new URL("../main.ts", import.meta.url));
const EXIT = 7;
const USAGE_EXIT = 2;
const NOT_STARTED_EXIT = 127;
const SHELL = "/bin/sh";
/** How often a line shows on a terminal that a program says back: once as it is typed, once as it is said. */
const TYPED_AND_SAID = 2;
/** Long enough to be there when it is looked for, and gone by itself before the test gives up. */
const LEFT_BEHIND_SECONDS = 20;

interface Ask {
  readonly root: string;
  /** The launcher's own words, before the program. */
  readonly options?: readonly string[];
  readonly program: readonly string[];
  /** What the caller writes before it ends its input. A caller that writes nothing leaves its input open. */
  readonly typed?: string;
  /** The kind of terminal the caller says it has. */
  readonly term?: string;
}
interface Told {
  readonly code: number;
  readonly out: string;
  readonly err: string;
}

/** A folder of the test's own for the launcher's root and the program's files, removed afterwards. */
async function inRoot<Result>(use: (root: string) => Promise<Result>): Promise<Result> {
  const root = (await Bun.$`mktemp -d ${await realPathOf("/tmp")}/pt-XXXXXX`.text()).trim();
  try {
    return await use(root);
  } finally {
    await Bun.$`rm -r ${root}`.quiet();
  }
}

async function launch(ask: Ask): Promise<Told> {
  const env: Record<string, string> = {};
  env.HOME = ask.root;
  env.PATH = "/usr/bin:/bin";
  if (ask.term !== undefined) {
    env.TERM = ask.term;
  }
  const argv = [process.execPath, ENTRY, "--root", ask.root, ...(ask.options ?? []), "--", ...ask.program];
  const launcher = Bun.spawn(argv, { env, stdin: "pipe", stdout: "pipe", stderr: "pipe" });
  try {
    if (ask.typed !== undefined) {
      launcher.stdin.write(ask.typed);
      await launcher.stdin.end();
    }
    const [out, err, code] = await Promise.all([
      new Response(launcher.stdout).text(),
      new Response(launcher.stderr).text(),
      launcher.exited,
    ]);
    return { code, out, err };
  } finally {
    launcher.kill();
  }
}

test("a program is on pipes, its two outputs apart, unless the launch asks for a terminal before the program", async () => {
  const script = `test -t 0 || test -t 1 || test -t 2 || echo "no terminal $1"; echo to-stderr >&2; exit ${EXIT}`;
  // The last word is the program's own: the launcher's words end where the program begins.
  const told = await inRoot((root) => launch({ root, program: [SHELL, "-c", script, "sh", "--tty"] }));

  expect(told.out).toBe("no terminal --tty\n");
  expect(told.err).toContain("to-stderr\n");
  expect(told.code).toBe(EXIT);
});

test.each([
  [["--tty"], "24 80"],
  [["--tty-size", "112x35"], "35 112"],
  [["--tty-size", "112x35", "--tty"], "35 112"],
  [["--tty", "--tty-size", "112x35"], "35 112"],
])(
  "%p runs the program on a terminal of that size, on all three descriptors, with one stream out",
  async (options, size) => {
    const script = `test -t 0 && test -t 1 && test -t 2 && stty size && echo "$TERM" && echo to-stderr >&2; exit ${EXIT}`;
    const told = await inRoot((root) => launch({ root, options, program: [SHELL, "-c", script] }));

    // A terminal ends each line with a return and a line feed, and shows what went to either descriptor.
    expect(told.out).toBe(`${size}\r\nxterm-256color\r\nto-stderr\r\n`);
    expect(told.err).not.toContain("to-stderr");
    expect(told.code).toBe(EXIT);
  },
);

test("the program is told the caller's kind of terminal when the caller has one", async () => {
  const told = await inRoot((root) =>
    launch({ root, options: ["--tty"], program: [SHELL, "-c", 'echo "$TERM"'], term: "vt100" }),
  );

  expect(told.out).toBe("vt100\r\n");
});

test("what the caller writes is typed, and the end of its input ends a program that reads lines", async () => {
  const told = await inRoot((root) =>
    launch({ root, options: ["--tty"], program: ["/bin/cat"], typed: "hello\n" }),
  );

  expect(told.code).toBe(0);
  // The terminal shows the line as it is typed, and the program then says it again. Between the two, some systems
  // show the end of the input as well.
  expect(told.out.split("hello\r\n").length - 1).toBe(TYPED_AND_SAID);
});

test.each(["0x24", "80x0", "80", "80x24x2", "1000x24", "-80x24", "80X24", " 80x24", ""])(
  "a terminal of size %p is refused, and nothing is started",
  async (size) => {
    await inRoot(async (root) => {
      const mark = `${root}/started`;
      const told = await launch({
        root,
        options: ["--tty-size", size],
        program: [SHELL, "-c", `: > ${mark}`],
      });

      expect(told.code).toBe(USAGE_EXIT);
      expect(told.err).toContain("--tty-size COLSxROWS");
      expect(await Bun.file(mark).exists()).toBe(false);
    });
  },
);

test("what a program leaves on its terminal is hung up when it ends, and the launch ends as the program did", async () => {
  await inRoot(async (root) => {
    const directory = `${root}/journal`;
    const script = `sleep ${LEFT_BEHIND_SECONDS} & echo $!; exit ${EXIT}`;
    const told = await launch({
      root,
      options: ["--tty", "--stream-v2", directory],
      program: [SHELL, "-c", script],
    });

    expect(told.code).toBe(EXIT);
    const left = Number.parseInt(told.out, 10);
    expect(left).toBeGreaterThan(1);
    // The program led the terminal's session, so the system hangs up what it left there, as when a window closes.
    await untilSeenToEnd(left);
    const frames = openPipeJournalReader(directory).reader.after(0);
    expect(frames.filter((frame) => frame.kind === "gap")).toEqual([]);
    expect(frames.at(-1)).toMatchObject({ kind: "closed", code: EXIT });
  });
});

test("an executable file the system calls no program is run by the shell, and no other refusal is", async () => {
  await inRoot(async (root) => {
    const script = `${root}/no-first-line`;
    const unmarked = `${root}/not-executable`;
    await Bun.write(script, 'echo ran "$1"\n');
    await Bun.write(unmarked, `#!${SHELL}\necho never\n`);
    await Bun.$`chmod 755 ${script}`.quiet();
    await Bun.$`chmod 644 ${unmarked}`.quiet();

    for (const options of [[], ["--tty"]]) {
      const on = options.join(" ");
      const ran = await launch({ root, options, program: [script, "once"] });
      expect(ran.out.trim(), on).toBe("ran once");
      expect(ran.code, on).toBe(0);

      // The system refused this one for another reason, and the shell is not tried in its place.
      const refused = await launch({ root, options, program: [unmarked] });
      expect(refused.out, on).toBe("");
      expect(refused.err, on).toContain("EACCES");
      expect(refused.code, on).toBe(NOT_STARTED_EXIT);
    }
  });
});
