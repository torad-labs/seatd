import { afterEach, expect, test } from "@seatd/host/_seated-tests";
import { createCleanups } from "./_cleanups.ts";
import { childEnvironment } from "./_cli.ts";

const cleanups = createCleanups();
afterEach(cleanups.runAll);
const entry = Bun.fileURLToPath(new URL("../../pipe/src/main.ts", import.meta.url));
const contract = new URL("../../../fixtures/desktop-cli-protocol/protocol-contract.json", import.meta.url);

test("native Desktop notifications leave the real launcher byte for byte, including the last frame at EOF", async () => {
  const daemon = await cleanups.startDaemon({
    harnessProfiles: JSON.stringify([{ provider: "echo", executable: "cat", pipeUsage: "turn" }]),
  });
  const desktop = ["CLAUDE_CODE_HOST_SESSION_ID", "local_2c9c7404-6835-4311-8fff-b11ab2550f01"] as const;
  const child = Bun.spawn([process.execPath, entry, "--name", "native", "--", "/bin/cat"], {
    env: childEnvironment({ env: [desktop] }, daemon.home.rootDir),
    cwd: daemon.home.dir,
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
  try {
    const frames: readonly string[] = (await Bun.file(contract).json()).cli_to_app_frames;
    const notifications = frames
      .filter((type) => !type.startsWith("control_"))
      .map((name) => {
        const [type, subtype] = name.split("/");
        return JSON.stringify({ type, subtype, uuid: crypto.randomUUID(), content: "π 🍂" });
      });
    notifications.push(
      '{"type":"system","subtype":"background_tasks_changed","session_id":"s","tasks":[]}',
      '{"type":"control_response","response":{"subtype":"success","request_id":"seatd-pipe-model-native"}}',
      '{"type":"system","subtype":"new_event","payload":{"test":true}}',
    );
    const stream = `${notifications.join("\n")}\n`;
    const output = new Response(child.stdout).text();
    child.stdin.write(stream);
    await child.stdin.end();
    expect(await child.exited).toBe(0);
    expect(await output).toBe(stream);
  } finally {
    child.kill();
  }
});
