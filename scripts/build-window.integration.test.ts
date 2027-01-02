import { expect, setDefaultTimeout } from "bun:test";
import { testsFor } from "../packages/host/src/_platform-tests.ts";
import { RUNNING_BUN_ENV, runToEnd, setUp, withTree } from "./_temp-tree.ts";

/*
 * The real recorder, built from its source and held by a real `seatd-pipe`. Recording a screen needs a permission only a
 * person gives: GitHub's runners have it, and a developer's Mac may not. Where it is missing the launch has to start
 * nothing and say what to allow, so each machine holds the half it can. Nothing here makes macOS ask for it.
 */

const { beforeAll, test } = testsFor("darwin");
const BUILD_TIMEOUT_MS = 240_000;
setDefaultTimeout(BUILD_TIMEOUT_MS);

const CHECKOUT = Bun.fileURLToPath(new URL("..", import.meta.url));
const LAUNCHER = `${CHECKOUT}apps/pipe/src/main.ts`;
const RECORDER = `${CHECKOUT}apps/pipe/native/target/seatd-window`;
const NOT_ALLOWED = 77;
const USAGE = 2;
const NOT_STARTED = 127;
const TERMINATED = 143;
const LOOK_MS = 200;
/** How long one thing may take to be seen. Each has its own limit, so a test that ends says which one it was. */
const SEEN_MS = 30_000;
const LAST_SEEN_LENGTH = 3000;
const HALF = 2;
/** How every JPEG begins, in base64. */
const JPEG_START = "/9j/";
const TITLE = "seatd window test";
const SHOWN: object = {
  exit: TERMINATED,
  isStarted: true,
  isPermissionNamed: false,
  isPictured: true,
  answers: ["done", "done", "done", "refused", "done", "done", "done"],
};
const NOT_SHOWN: object = {
  exit: NOT_STARTED,
  isStarted: false,
  isPermissionNamed: true,
  isPictured: false,
  answers: [],
};
/** What to expect, by what the recorder's own check says of this machine. */
const EXPECTED: ReadonlyMap<number, object> = new Map([
  [0, SHOWN],
  [NOT_ALLOWED, NOT_SHOWN],
]);
const TYPED = "typed by seatd";
const MORE = "é!";
/** As many points as the page is scrolled, towards its beginning. */
const UP = -300;

/** A program with one window: a box to tick, a field to type in, and a tall page that shows its end. */
const WINDOW = `
ObjC.import("Cocoa");
const app = $.NSApplication.sharedApplication;
app.setActivationPolicy(0);
const win = $.NSWindow.alloc.initWithContentRectStyleMaskBackingDefer($.NSMakeRect(200, 200, 320, 320), 3, 2, false);
win.title = "${TITLE}";
ObjC.registerSubclass({ name: "SeatdTestTarget", methods: { "ticked:": { types: ["void", ["id"]], implementation: () => {} } } });
const box = $.NSButton.checkboxWithTitleTargetAction("Ready", $.SeatdTestTarget.alloc.init, "ticked:");
box.frame = $.NSMakeRect(20, 100, 120, 24);
const field = $.NSTextField.textFieldWithString("");
field.frame = $.NSMakeRect(20, 40, 200, 24);
win.contentView.addSubview(box);
win.contentView.addSubview(field);
const page = $.NSScrollView.alloc.initWithFrame($.NSMakeRect(20, 140, 280, 160));
page.scrollerStyle = 0;
page.hasVerticalScroller = true;
page.documentView = $.NSView.alloc.initWithFrame($.NSMakeRect(0, 0, 200, 2000));
win.contentView.addSubview(page);
win.makeKeyAndOrderFront(null);
app.activateIgnoringOtherApps(true);
app.run;
`;

interface Element {
  readonly element: number;
  readonly role?: string;
  readonly title?: string;
  readonly value?: string | number;
  readonly frame?: readonly [number, number, number, number];
  readonly children?: readonly Element[];
}

interface Line {
  readonly type: string;
  readonly id?: number;
  readonly tree?: number;
  readonly windows?: readonly Element[];
  readonly jpeg?: string;
  readonly width?: number;
  readonly height?: number;
  readonly reason?: string;
}

beforeAll(async () => {
  await setUp(["bun", "scripts/build-window.ts"], { cwd: CHECKOUT });
}, BUILD_TIMEOUT_MS);

/** What the recorder says, one line at a time, and what it is asked. */
class Shown {
  private readonly lines: AsyncIterator<Line>;
  private readonly input: Bun.FileSink;
  private asked = 0;
  /** The last line but for its picture, for the error of a wait that took too long. */
  private last = "nothing";
  private readonly answers: string[] = [];

  constructor(launcher: Bun.Subprocess<"pipe", "pipe", "pipe">) {
    this.lines = linesOf(launcher.stdout);
    this.input = launcher.stdin;
  }

  async next(what: string, isWanted: (line: Line) => boolean): Promise<Line> {
    const late = Promise.withResolvers<never>();
    const limit = setTimeout(() => late.reject(this.tooLong(what)), SEEN_MS);
    try {
      return await Promise.race([this.read(what, isWanted), late.promise]);
    } finally {
      clearTimeout(limit);
    }
  }

  private tooLong(what: string): Error {
    const answers = this.answers.join(", ");
    return new Error(
      `never saw ${what}; asked: ${answers}; the last it said: ${this.last.slice(0, LAST_SEEN_LENGTH)}`,
    );
  }

  private async read(what: string, isWanted: (line: Line) => boolean): Promise<Line> {
    for (;;) {
      const { value, done } = await this.lines.next();
      if (done === true) {
        throw new Error(`the recorder ended before ${what}; the last it said: ${this.last}`);
      }
      const { jpeg, ...rest } = value;
      this.last = JSON.stringify({ ...rest, ...(jpeg !== undefined && { jpeg: jpeg.length }) });
      if (isWanted(value)) {
        return value;
      }
    }
  }

  async ask(request: Record<string, unknown>): Promise<Line> {
    this.asked += 1;
    const id = this.asked;
    this.input.write(`${JSON.stringify({ ...request, id })}\n`);
    await this.input.flush();
    const answer = await this.next(`an answer to ${String(request.type)}`, (line) => line.id === id);
    if (answer.type !== "tree") {
      this.answers.push(`${String(request.type)} ${answer.type} ${answer.reason ?? ""}`.trimEnd());
    }
    return answer;
  }

  /**
   * The element of a role in the program's window, once it is as wanted, and the tree that names it. While a window is
   * recorded macOS gives the program a second one, with its own button for sharing.
   */
  async element(
    what: string,
    role: string,
    isWanted: (element: Element) => boolean,
  ): Promise<{ readonly tree: number | undefined; readonly found: Element }> {
    const end = performance.now() + SEEN_MS;
    for (;;) {
      const { tree, windows = [] } = await this.ask({ type: "tree" });
      const own = windows.filter(({ title }) => title === TITLE);
      const found = all(own).find((element) => element.role === role && isWanted(element));
      if (found !== undefined) {
        return { tree, found };
      }
      if (performance.now() > end) {
        throw this.tooLong(what);
      }
      await Bun.sleep(LOOK_MS);
    }
  }
}

function all(elements: readonly Element[]): readonly Element[] {
  return elements.flatMap((element) => [element, ...all(element.children ?? [])]);
}

async function* linesOf(stream: ReadableStream<Uint8Array>): AsyncGenerator<Line, void> {
  const decoder = new TextDecoder();
  let held = "";
  for await (const part of stream) {
    const lines = (held + decoder.decode(part, { stream: true })).split("\n");
    held = lines.pop() ?? "";
    for (const line of lines) {
      yield JSON.parse(line);
    }
  }
}

interface Acted {
  readonly picture?: Line;
  readonly answers: readonly Line[];
}

function middleOf({ frame }: Element): { readonly x: number; readonly y: number } {
  const [x, y, width, height] = frame ?? [0, 0, 0, 0];
  return { x: x + width / HALF, y: y + height / HALF };
}

/** Each thing asked is seen done in the window before the next, so a request that did nothing never ends the test. */
async function actIn(shown: Shown): Promise<Acted> {
  const picture = await shown.next("a picture", ({ type }) => type === "picture");
  const box = await shown.element("the box", "AXCheckBox", ({ value }) => value === 0);
  const pressed = await shown.ask({ type: "press", tree: box.tree, element: box.found.element });
  const ticked = await shown.element("the box ticked", "AXCheckBox", ({ value }) => value === 1);
  const clicked = await shown.ask({ type: "click", ...middleOf(ticked.found) });
  await shown.element("the box clear again", "AXCheckBox", ({ value }) => value === 0);

  const field = await shown.element("the field", "AXTextField", () => true);
  const setting = { type: "set", tree: field.tree, element: field.found.element, value: TYPED };
  const set = await shown.ask(setting);
  await shown.element("the text that was set", "AXTextField", ({ value }) => value === TYPED);
  // The elements of a tree are gone with the next one.
  const late = await shown.ask(setting);
  await shown.ask({ type: "click", ...middleOf(field.found) });
  const typed = await shown.ask({ type: "text", text: MORE });
  await shown.element("the text that was typed", "AXTextField", ({ value }) => String(value).includes(MORE));
  const erased = await shown.ask({ type: "key", key: "delete" });
  await shown.element("the typed text erased", "AXTextField", ({ value }) => value === TYPED);

  const page = await shown.element("the page", "AXScrollArea", () => true);
  const end = await shown.element("its scroll bar", "AXScrollBar", () => true);
  const scrolled = await shown.ask({ type: "scroll", ...middleOf(page.found), down: UP });
  await shown.element("the page scrolled", "AXScrollBar", ({ value }) => value !== end.found.value);
  return { picture, answers: [pressed, clicked, set, late, typed, erased, scrolled] };
}

/** What a launch does here: shows its window until it is stopped, or ends by itself where nobody allowed it. */
async function seenOf(launcher: Bun.Subprocess<"pipe", "pipe", "pipe">, allowed: number): Promise<Acted> {
  if (allowed === NOT_ALLOWED) {
    return { answers: [] };
  }
  const acted = await actIn(new Shown(launcher));
  // The whole group, since what the program left running would be heard to its end.
  process.kill(-launcher.pid, "SIGTERM");
  return acted;
}

test("a launch shows its program's window and acts in it, or starts nothing and says what to allow", async () => {
  const { exit: allowed } = await runToEnd([RECORDER, "--check", "--accessibility"], { cwd: "/" });
  await withTree({ "pipes/.keep": "" }, async (tree) => {
    const ran = `${tree}/ran`;
    const launcher = Bun.spawn(
      [
        ...["bun", LAUNCHER, "--no-seat", "--journals", `${tree}/pipes`, "--window", "--accessibility", "--"],
        ...["/bin/sh", "-c", ': > "$1"; osascript -l JavaScript -e "$2" & wait', "sh", ran, WINDOW],
      ],
      { cwd: tree, env: { ...RUNNING_BUN_ENV }, stdio: ["pipe", "pipe", "pipe"], detached: true },
    );
    const said = new Response(launcher.stderr).text();
    try {
      const { picture, answers } = await seenOf(launcher, allowed);
      const exit = await launcher.exited;
      const seen = {
        exit,
        isStarted: await Bun.file(ran).exists(),
        isPermissionNamed: (await said).includes("in System Settings"),
        isPictured: picture?.jpeg?.startsWith(JPEG_START) === true && (picture.width ?? 0) > 0,
        answers: answers.map(({ type }) => type),
      };
      expect<object | undefined>(seen).toEqual(EXPECTED.get(allowed));
    } catch (error: unknown) {
      Bun.spawnSync(["kill", "-KILL", "--", `-${launcher.pid}`]);
      throw new Error(`the launcher said: ${await said}`, { cause: error });
    } finally {
      Bun.spawnSync(["kill", "-KILL", "--", `-${launcher.pid}`]);
    }
  });
});

test.each([[["--fps", "0", "--check"]], [["--of", "1"]], [["--of", "me"]], [["--check", "--allow"]], [[]]])(
  "the recorder given %p says how it is used",
  async (args) => {
    const { stdout, stderr, exit } = await runToEnd([RECORDER, ...args], { cwd: "/" });
    expect({ stdout, exit }).toEqual({ stdout: "", exit: USAGE });
    expect(stderr).toStartWith("usage: seatd-window");
  },
);
