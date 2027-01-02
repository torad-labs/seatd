import { expect, test } from "bun:test";
import {
  answerInitialize,
  CODEX,
  GEMINI,
  initOf,
  inputOf,
  launchArgsOn,
  OLD_ID,
  onSession,
  resultOf,
  typed,
} from "./_pipe-clear-scene.ts";
import { until } from "./_pipe-scene.ts";
import { resultFor } from "./_pipe-switch-queued-scene.ts";

test("an idle AGY session respawns onto the newly signed-in account on the next message, then stays on it", async () => {
  let stamp = "scope=u_account_one@1";
  await onSession(
    launchArgsOn(GEMINI),
    async (scene) => {
      const { first, host } = scene;
      first?.say(initOf(OLD_ID, GEMINI));
      answerInitialize(first);
      host.send(`${typed("first turn", "", "00000000-0000-4000-8000-000000000101")}\n`);
      await until(() => inputOf(first).includes("first turn"), "first child received first turn");
      first?.say(resultOf(OLD_ID));
      await until(
        () => scene.seen().some((line) => line.includes('"type":"result"')),
        "first turn completed",
      );

      stamp = "scope=u_account_two@2";
      host.send(`${typed("after login", "", "00000000-0000-4000-8000-000000000102")}\n`);
      await until(() => host.started.length === 2, "AGY child respawned for new account");
      const [, refreshed] = host.started;
      expect(inputOf(first)).not.toContain("after login");
      expect(refreshed?.argv).toContain("--agy");
      expect(refreshed?.argv).toContain(`--resume=${OLD_ID}`);
      await until(() => inputOf(refreshed).includes("after login"), "refreshed child received second turn");
      refreshed?.say(initOf(OLD_ID, GEMINI));
      answerInitialize(refreshed);
      refreshed?.say(resultOf(OLD_ID));

      host.send(`${typed("third turn", "", "00000000-0000-4000-8000-000000000103")}\n`);
      await until(() => inputOf(refreshed).includes("third turn"), "refreshed child received third turn");
      expect(host.started).toHaveLength(2);
      refreshed?.end({ code: 0, signal: undefined });
      expect(await scene.running).toBe(0);
    },
    { readAgyAuthStamp: () => stamp },
  );
});

test("an AGY account change never interrupts an active turn and refreshes once the session is idle", async () => {
  let stamp = "scope=u_account_one@1";
  const firstUuid = "00000000-0000-4000-8000-000000000201";
  const midUuid = "00000000-0000-4000-8000-000000000202";
  await onSession(
    launchArgsOn(GEMINI),
    async (scene) => {
      const { first, host } = scene;
      first?.say(initOf(OLD_ID, GEMINI));
      answerInitialize(first);
      host.send(`${typed("running turn", "", firstUuid)}\n`);
      await until(() => inputOf(first).includes("running turn"), "first turn delivered");

      stamp = "scope=u_account_two@2";
      host.send(`${typed("mid turn note", "", midUuid)}\n`);
      await until(() => inputOf(first).includes("mid turn note"), "mid-turn message went to running child");
      expect(host.started).toHaveLength(1);

      first?.say(resultFor(firstUuid));
      first?.say(resultFor(midUuid));
      await until(
        () => scene.seen().filter((line) => line.includes('"type":"result"')).length >= 2,
        "both in-flight turns finished",
      );
      host.send(`${typed("after idle", "", "00000000-0000-4000-8000-000000000203")}\n`);
      await until(() => host.started.length === 2, "AGY child respawned once idle");
      const [, refreshed] = host.started;
      await until(() => inputOf(refreshed).includes("after idle"), "refreshed child got idle turn");
      refreshed?.end({ code: 0, signal: undefined });
      expect(await scene.running).toBe(0);
    },
    { readAgyAuthStamp: () => stamp },
  );
});

test("an AGY account change never respawns a non-AGY translator", async () => {
  let stamp = "scope=u_account_one@1";
  await onSession(
    launchArgsOn(CODEX),
    async (scene) => {
      const { first, host } = scene;
      first?.say(initOf(OLD_ID, CODEX));
      answerInitialize(first);
      stamp = "scope=u_account_two@2";
      host.send(`${typed("codex message", "", "00000000-0000-4000-8000-000000000204")}\n`);
      await until(() => inputOf(first).includes("codex message"), "codex child received message directly");
      expect(host.started).toHaveLength(1);
      first?.end({ code: 0, signal: undefined });
      expect(await scene.running).toBe(0);
    },
    { readAgyAuthStamp: () => stamp },
  );
});
