import { afterAll, expect, test } from "bun:test";
import {
  announcedCommand,
  CONVERSATION,
  commandCall,
  inScene,
  launchCall,
  launchesIn,
  type SceneOptions,
  STEP,
} from "./_acp-launch-witness-scene.ts";
import { endOwned } from "./_acp-owned-processes.ts";
import { recordedLaunchOf } from "./acp-launch-witness.adapter.ts";

afterAll(endOwned);

const PLAIN: SceneOptions = { isScheduleDenied: false };

test.each(["sh", "bash", "zsh"])(
  "the witness preserves %s availability and command arguments",
  async (shell) => {
    await inScene(PLAIN, async ({ witness, launch }) => {
      const available = Bun.which(shell) !== null;
      expect(await Bun.file(`${witness.binDir}/${shell}`).exists()).toBe(available);
      if (!available) {
        return;
      }
      const command = "printf '%s|%s\\n' \"$0\" \"$1\"; cat <<'END'\n  $HOME; 'ok'\nEND\n";
      const marked = await announcedCommand(witness, commandCall("call_bytes", command));
      const newline = marked.indexOf("\n");
      expect(marked.startsWith("#")).toBe(true);
      expect(marked.slice(newline + 1)).toBe(command);
      const child = launch(marked, { shell, args: ["original-zero", "a b"] });
      expect(await new Response(child.stdout).text()).toBe("original-zero|a b\n  $HOME; 'ok'\n");
      expect(await child.exited).toBe(0);
      expect(recordedLaunchOf(witness.dir, "call_bytes")?.identity).toMatchObject({
        kind: "one",
        pid: child.pid,
      });
    });
  },
);

test("the command's output is its own even when the witness is no longer available", async () => {
  await inScene(PLAIN, async ({ witness, launch }) => {
    const command = await announcedCommand(witness, commandCall("call_torn", "printf done"));
    await Bun.$`mv ${witness.dir}/launches ${witness.dir}/unavailable`;
    const child = launch(command);
    expect(await new Response(child.stdout).text()).toBe("done");
    expect(await new Response(child.stderr).text()).toBe("");
    expect(await child.exited).toBe(0);
  });
});

test("what the command starts never meets the shim, and a shell nobody announced records nothing", async () => {
  await inScene(PLAIN, async (scene) => {
    const command = 'printf %s "$PATH"; bash -c true';
    const child = await launchCall(scene, { callId: "call_path", command });
    expect(await new Response(child.stdout).text()).toBe(Bun.env.PATH ?? "");

    await scene.launch("true").exited;
    const task = `${CONVERSATION}/task-${STEP}`;
    expect(launchesIn(scene.witness, "call_path", task)).toEqual(["call_path", task]);
  });
});
