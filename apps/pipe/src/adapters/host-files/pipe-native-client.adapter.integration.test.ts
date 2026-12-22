import { expect, test } from "bun:test";
import { inFolder } from "./_driven-scene.ts";
import { ENTRY, env, framesOf } from "./_managed-launch.ts";

/* A client that speaks the program's own protocol is not to notice that anybody is between them. */

const MORE_THAN_IS_HELD = 40_000_000;

function message(uuid: string, text: string): string {
  return `${JSON.stringify({ type: "user", uuid, message: { role: "user", content: text } })}\n`;
}

/** What the program got, which never says a word of any message until all of them are in. */
async function given(root: string, input: string): Promise<{ code: number; got: string }> {
  const args = ["--stream-v2", `${root}/run`, "--adapter", "claude-stream", "--translator", "passthrough"];
  const proc = Bun.spawn([process.execPath, ENTRY, ...args, "--", "/bin/sh", "-c", `cat > "${root}/got"`], {
    env,
    stdin: new Blob([input]),
    stdout: "ignore",
    stderr: "ignore",
  });
  return { code: await proc.exited, got: await Bun.file(`${root}/got`).text() };
}

test("all a client writes goes in as it wrote it, in order, though the program confirms none of it", async () => {
  await inFolder(async (root) => {
    const input = [
      message("a", "one"),
      message("b", "two"),
      '{"type":"control_request","request_id":"r","request":{"subtype":"interrupt"}}\r\n',
      // The same again, no message at all, and a last line without its end.
      message("a", "one"),
      "not json\n",
      message("c", "three").trimEnd(),
    ].join("");
    expect(await given(root, input)).toEqual({ code: 0, got: input });
    const actions = framesOf(`${root}/run`).filter((frame) => frame.kind === "action");
    expect(actions).toMatchObject([{ actionId: "a" }, { actionId: "b" }, { actionId: "c" }]);
  });
});

test("a line that is too long to look at goes in whole, between the ones around it", async () => {
  await inFolder(async (root) => {
    const input = message("a", "one") + message("long", "x".repeat(MORE_THAN_IS_HELD)) + message("b", "two");
    const { code, got } = await given(root, input);
    expect(code).toBe(0);
    expect(got.length).toBe(input.length);
    expect(got === input).toBe(true);
  });
});
