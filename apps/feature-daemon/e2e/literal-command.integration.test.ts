import { afterEach, expect, test } from "@seatd/host/_seated-tests";
import { createCleanups } from "./_cleanups.ts";
import { createRecording, lastSpecOf, recordingLauncher, scriptOf, unwrap } from "./_harness.ts";

const cleanups = createCleanups();
afterEach(cleanups.runAll);

test("local and shell are literal PATH commands, and openclaw needs no declared endpoint", async () => {
  const recording = createRecording();
  const daemon = await cleanups.startDaemon({
    launcher: recordingLauncher(recording, { scriptFor: scriptOf([]) }),
  });
  const { home } = daemon;
  const commands = ["local", "shell", "openclaw"];
  const args = ["first line\nsecond line", "$(cat brief.md); > < & `", '{"setting":"value"}'];
  for (const command of commands) {
    const path = `${home.providerBinDir}/${command}`;
    await Bun.write(path, "");
    await Bun.spawn(["chmod", "755", path]).exited;
  }
  for (const command of commands) {
    const seat = `literal-${command}`;
    const started = unwrap(
      await daemon.host.start({
        seat,
        provider: command,
        workDir: home.rootDir,
        extraArgs: args,
        env: Object.fromEntries([["PATH", `${home.providerBinDir}:/usr/bin:/bin`]]),
      }),
    );
    const spec = lastSpecOf(recording, seat);
    expect<string>(spec.executable).toBe(`${home.providerBinDir}/${command}`);
    expect(spec.args).toEqual(args);
    expect(spec.env.OPENAI_BASE_URL).toBeUndefined();
    expect(started.isWakeSent).toBe(false);
  }
});
