import { expect, test } from "bun:test";
import { CATALOG, inFolder, ofKind, pipe, RUNNER } from "./_driven-scene.ts";
import { framesOf } from "./_managed-launch.ts";

/* What goes wrong between a program, its adapter and its client costs what went wrong, and never the program. */

const EXIT = 5;
const PICTURE_CHARS = 1_000_000;
const PICTURE = "A".repeat(PICTURE_CHARS);
const REWARD = 0.5;
test("each message that does nothing is refused with its reason, and the good one goes through", async () => {
  await inFolder(async (root) => {
    const say = { name: "say", id: "good", payload: { text: "hello there" } };
    const input = [
      "nonsense",
      JSON.stringify({ name: "nope", id: "unknown" }),
      JSON.stringify({ ...say, id: "target", targetEntity: 7 }),
      JSON.stringify(say),
      JSON.stringify({ ...say, payload: { text: "another" } }),
      "",
    ].join("\n");
    const script = `read -r word; echo "got $word"; exit ${EXIT}`;
    const args = [
      "--stream-v2",
      `${root}/run`,
      "--adapter",
      JSON.stringify(RUNNER),
      "--translator",
      "filter",
    ];
    const ran = await pipe([...args, "--", "/bin/sh", "-c", script], input);
    expect(ran.code).toBe(EXIT);
    expect(ofKind(ran, "refused")).toMatchObject([
      { reason: expect.stringContaining("one JSON object") },
      { id: "unknown", name: "nope" },
      { id: "target", reason: expect.stringContaining("targetEntity") },
      { id: "good", reason: expect.stringContaining("another action") },
    ]);
    const words = framesOf(`${root}/run`).flatMap((frame) => {
      if (frame.kind === "output" && "text" in frame) {
        return [frame.text];
      }
      return [];
    });
    expect(words.join("")).toBe("got hello there\n");
  });
});

test("lines an adapter cannot read are said and passed over, whatever bytes are in them", async () => {
  await inFolder(async (root) => {
    const script = `printf 'reward=${REWARD}\\nbad \\377 byte\\nloss=NaN\\nstep=2\\n'; exit ${EXIT}`;
    const args = [
      "--stream-v2",
      `${root}/run`,
      "--adapter",
      JSON.stringify(RUNNER),
      "--translator",
      "filter",
    ];
    const ran = await pipe([...args, "--", "/bin/sh", "-c", script]);
    expect(ran.code).toBe(EXIT);
    expect(ofKind(ran, "fact")).toMatchObject([
      { fact: { payload: { metric: "reward", value: REWARD } } },
      { fact: { payload: { metric: "step", value: 2 } } },
    ]);
    expect(ofKind(ran, "gap")).toMatchObject([
      { reason: "unreadable", detail: expect.stringContaining("loss") },
    ]);
    expect(ofKind(ran, "process")).toMatchObject([{ event: "started" }, { event: "exited", code: EXIT }]);

    // What was recorded reads the same through a translator afterwards.
    const reading = JSON.stringify({ kind: "filter", interfaces: ["progress@1"] });
    const read = await pipe(["--read-v2", `${root}/run`, "--translator", reading]);
    expect(read.code).toBe(0);
    expect(ofKind(read, "fact")).toEqual(ofKind(ran, "fact"));
    expect(ofKind(read, "process")).toEqual([]);
  });
});

test("an adapter that stops answering is given up on, and the program runs to its own end", async () => {
  await inFolder(async (root) => {
    const helper = `echo '${JSON.stringify({ ...CATALOG, actions: {} })}'
      read -r first; echo '{"sequence":1,"facts":[],"input":[],"outcome":"accepted"}'
      echo "I am stuck" >&2; sleep 5`;
    const adapter = { kind: "executable", argv: ["/bin/sh", "-c", helper], timeoutMs: 100 };
    const args = [
      "--stream-v2",
      `${root}/run`,
      "--adapter",
      JSON.stringify(adapter),
      "--translator",
      "filter",
    ];
    const ran = await pipe([...args, "--", "/bin/sh", "-c", `echo one; echo two; exit ${EXIT}`]);
    expect(ran.code).toBe(EXIT);
    expect(ofKind(ran, "gap")).toMatchObject([
      { reason: "adapter-stopped", detail: expect.stringContaining("I am stuck") },
    ]);
    const frames = framesOf(`${root}/run`);
    expect(frames.at(-1)).toMatchObject({ kind: "closed", code: EXIT, isSealed: true });
  });
});

test("a message with a picture in it goes in as it came, however large it is", async () => {
  await inFolder(async (root) => {
    const content = [
      { type: "text", text: "look" },
      { type: "image", source: { type: "base64", data: PICTURE } },
    ];
    const line = JSON.stringify({ type: "user", uuid: "picture", message: { role: "user", content } });
    const args = ["--stream-v2", `${root}/run`, "--adapter", "claude-stream", "--translator", "desktop"];
    const script = `read -r line; printf '%s\\n' "$line"; exit ${EXIT}`;
    const ran = await pipe([...args, "--", "/bin/sh", "-c", script], `${line}\n`);
    expect(ran.code).toBe(EXIT);
    expect(ran.stderr).not.toContain("seatd-pipe:");
    expect(ran.said).toEqual([JSON.parse(line)]);
    const entered = framesOf(`${root}/run`).find((frame) => frame.kind === "fact" && frame.fact === "input");
    expect(entered).toMatchObject({ payload: { input: "picture" } });
  });
});

test("a program under an adapter runs though the user's folder for journals takes none", async () => {
  await inFolder(async (root) => {
    await Bun.write(`${root}/.seatd-pipes`, "not a folder");
    const args = ["--adapter", JSON.stringify(RUNNER), "--translator", "filter", "--", "/bin/sh", "-c"];
    const ran = await pipe([...args, `echo step=1; exit ${EXIT}`], "", root);
    expect(ran.code).toBe(EXIT);
    expect(ofKind(ran, "fact")).toMatchObject([{ fact: { payload: { metric: "step", value: 1 } } }]);
    expect(ran.stderr).toContain("no folder for a journal");
  });
});
