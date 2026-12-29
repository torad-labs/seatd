import { expect, test } from "bun:test";
import { createTranslatorAgyState } from "../../acp/acp-agy-state.adapter.ts";
import { readAgyTaskLog } from "../../acp/acp-context.adapter.ts";
import { agyFixturePathOf, agyFixtureRootOf, fixtureBrainOf } from "./_agy-state-fixture.ts";
import { statOf } from "./agy-file.adapter.ts";
import { createAgyState } from "./agy-state.adapter.ts";

const TRANSCRIPT_DIR = "conv/.system_generated/logs";
/** How much of a task's log is given. */
const TASK_TAIL = 8192;
const decoder = new TextDecoder();

function textOf(slice: { readonly bytes: Uint8Array } | undefined): string | undefined {
  if (slice !== undefined) {
    return decoder.decode(slice.bytes);
  }
  return undefined;
}

async function withFixture(run: (home: string) => Promise<void>): Promise<void> {
  const home = `/tmp/seatd-agy-state-${crypto.randomUUID()}`;
  try {
    await Bun.write(`${fixtureBrainOf(home)}/${TRANSCRIPT_DIR}/transcript.jsonl`, "head\ntail\n");
    await Bun.write(`${fixtureBrainOf(home)}/${TRANSCRIPT_DIR}/transcript_full.jsonl`, "whole\n");
    await Bun.write(agyFixturePathOf(home, "antigravity-cli/mcp/caps/read.json"), '{"description":"read"}');
    await Bun.write(agyFixturePathOf(home, "config/mcp_config.json"), '{"mcpServers":{}}');
    await Bun.write(agyFixturePathOf(home, "GEMINI.md"), "User rules");
    await Bun.write(`${home}/explicit.json`, '{"mcpServers":{"local":{}}}');
    await run(home);
  } finally {
    await Bun.$`rm -rf ${home}`.quiet();
  }
}

async function linkFixtureRoot(home: string): Promise<string> {
  const root = agyFixtureRootOf(home);
  const target = `${home}/dotfiles/gemini`;
  await Bun.$`mkdir -p ${home}/dotfiles && mv ${root} ${target} && ln -s ${target} ${root}`.quiet();
  return target;
}

test("a task's log is read by its end alone, whole characters of it, and never through a link or another name", async () => {
  await withFixture(async (home) => {
    const agy = createTranslatorAgyState(home);
    const tasks = `${fixtureBrainOf(home)}/conv/.system_generated/tasks`;
    expect(await readAgyTaskLog(agy, "conv/task-7")).toBeUndefined();
    const text = `€${"x".repeat(TASK_TAIL - 1)}`;
    await Bun.write(`${tasks}/task-7.log`, text);
    expect(await readAgyTaskLog(agy, "conv/task-7")).toEqual({
      tail: "x".repeat(TASK_TAIL - 1),
      bytes: TASK_TAIL + 2,
    });
    // `agy` goes on writing it: the next look has what came since.
    await Bun.write(`${tasks}/task-7.log`, "3 pass\n");
    expect((await readAgyTaskLog(agy, "conv/task-7"))?.tail).toBe("3 pass\n");
    await Bun.$`ln -s ${home}/explicit.json ${tasks}/task-8.log`.quiet();
    expect(await readAgyTaskLog(agy, "conv/task-8")).toBeUndefined();
    expect(await readAgyTaskLog(agy, "../conv/task-7")).toBeUndefined();
  });
});

test("agy's files are read only at the designated transcripts, catalog, config and memory", async () => {
  await withFixture(async (home) => {
    const agy = createTranslatorAgyState(home);
    expect(await agy.listTranscriptIds()).toEqual(["conv"]);
    expect(textOf(await agy.readTranscript("conv", { head: 4 }))).toBe("head");
    expect(textOf(await agy.readTranscript("conv", { tail: 5 }))).toBe("tail\n");
    expect(textOf(await agy.whole.readTranscript("conv", { tail: "whole\n".length }))).toBe("whole\n");
    expect((await agy.statTranscript("conv"))?.size).toBe("head\ntail\n".length);
    expect(await agy.listCatalogServers()).toEqual(["caps"]);
    expect((await agy.readCatalog("caps", true))?.tools.map(({ text }) => text)).toEqual([
      '{"description":"read"}',
    ]);
    expect(await agy.readMcpConfig()).toBe('{"mcpServers":{}}');
    expect((await agy.ruleRealPath("GEMINI.md"))?.endsWith("/GEMINI.md")).toBe(true);
    expect((await agy.readRule("GEMINI.md"))?.text).toBe("User rules");

    const path = `${fixtureBrainOf(home)}/${TRANSCRIPT_DIR}/transcript.jsonl`;
    await Bun.file(path).delete();
    expect(await statOf(path)).toBeUndefined();
    expect(await agy.statTranscript("conv")).toBeUndefined();
  });
});

test("a linked Gemini root is read through, and no other file in it: an explicit config outside it is read too", async () => {
  await withFixture(async (home) => {
    const target = await linkFixtureRoot(home);
    const credentials = `${target}/oauth_creds.json`;
    await Bun.write(credentials, '{"synthetic":"test only"}');
    const agy = createTranslatorAgyState(home);
    expect(textOf(await agy.readTranscript("conv", { head: 4 }))).toBe("head");
    expect(await agy.readMcpConfig()).toBe('{"mcpServers":{}}');
    expect(await agy.readMcpConfig(`${target}/config/mcp_config.json`)).toBe('{"mcpServers":{}}');
    expect((await agy.readRule("GEMINI.md"))?.text).toBe("User rules");
    expect(await agy.readMcpConfig(credentials)).toBeUndefined();
    expect(await agy.readMcpConfig(`${home}/explicit.json`)).toBe('{"mcpServers":{"local":{}}}');
  });
});

test("a linked Gemini root at the filesystem root has no outside config paths", async () => {
  await withFixture(async (home) => {
    const root = agyFixtureRootOf(home);
    await Bun.$`mv ${root} ${home}/original && ln -s / ${root}`.quiet();
    const agy = createTranslatorAgyState(home);
    expect(await agy.readMcpConfig(`${home}/explicit.json`)).toBeUndefined();
  });
});

test("escaping symlinks and aliases to other Gemini entries are refused", async () => {
  await withFixture(async (home) => {
    const agy = createTranslatorAgyState(home);
    const outside = `${home}/explicit.json`;
    const file = agyFixturePathOf(home, "AGENTS.md");
    const config = agyFixturePathOf(home, "config/mcp_config.json");
    const logs = `${fixtureBrainOf(home)}/${TRANSCRIPT_DIR}`;
    await Bun.$`ln -s ${outside} ${file}`.quiet();
    const full = `${logs}/transcript_full.jsonl`;
    await Bun.$`rm ${full} && ln -s ${config} ${full}`.quiet();
    await Bun.$`mv ${logs}/transcript.jsonl ${home}/transcript.jsonl`.quiet();
    await Bun.$`ln -s ${home}/transcript.jsonl ${logs}/transcript.jsonl`.quiet();
    const alias = `${home}/alias.json`;
    await Bun.$`ln -s ${config} ${alias}`.quiet();
    expect(await agy.ruleRealPath("AGENTS.md")).toBeUndefined();
    expect(await agy.readRule("AGENTS.md")).toBeUndefined();
    expect(await agy.readTranscript("conv", { head: 8 })).toBeUndefined();
    expect(await agy.statTranscript("conv")).toBeUndefined();
    const noop = (): undefined => undefined;
    expect(await agy.watchTranscript("conv", { onEvent: noop, onError: noop })).toBeUndefined();
    expect(await agy.whole.readTranscript("conv", { from: 0 })).toBeUndefined();
    expect(await agy.resolveOutside(alias)).toBeUndefined();
    expect(await agy.readMcpConfig(file)).toBeUndefined();
  });
});

test("homeRootTask recovers after a transient rejection and after a transient undefined lookup", async () => {
  await withFixture(async (home) => {
    const realGeminiRoot = agyFixtureRootOf(home);
    const linkedHome = `${home}/home-alias`;
    const linkedGeminiRoot = agyFixtureRootOf(linkedHome);
    let homeAttempts = 0;

    const agy = createAgyState({
      home: linkedHome,
      resolvePath(path: string): Promise<string | undefined> {
        if (path === linkedGeminiRoot || path.startsWith(`${linkedGeminiRoot}/`)) {
          return Promise.resolve(undefined);
        }
        if (path === linkedHome) {
          homeAttempts += 1;
          if (homeAttempts === 1) {
            return Promise.reject(new Error("transient mount failure"));
          }
          if (homeAttempts === 2) {
            return Promise.resolve(undefined);
          }
          return Promise.resolve(home);
        }
        return Promise.resolve(path);
      },
      statFile: (): undefined => undefined,
      watchFile: (): undefined => undefined,
    });

    // First call hits the transient rejection and must not cache the rejected promise.
    // Not through `.rejects`, which can hang the run silently (oven-sh/bun#45365); remove when Bun > 1.4.5.
    const failure = await agy.ruleRealPath("GEMINI.md").then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(failure).toBeInstanceOf(Error);
    expect(failure).toMatchObject({ message: expect.stringContaining("transient mount failure") });
    // Second call hits a transient undefined resolution and must clear homeRootTask for retry.
    expect(await agy.ruleRealPath("GEMINI.md")).toBeUndefined();
    // Third call retries, resolves home, and recovers cleanly.
    expect(await agy.ruleRealPath("GEMINI.md")).toBe(`${realGeminiRoot}/GEMINI.md`);
    expect(await agy.resolveOutside(`${realGeminiRoot}/oauth_creds.json`)).toBeUndefined();
  });
});

test("sign-in stamp reflects unified-session and credential-user-scope metadata without exposing contents or following links", async () => {
  await withFixture(async (home) => {
    const agy = createTranslatorAgyState(home);
    const initial = await agy.readSignInStamp?.();
    expect(initial).toBe("u=-;c=-");

    const unified = agyFixturePathOf(home, "antigravity-unified-session");
    const scope = `${home}/.config/antigravity/credential-user-scope`;
    await Bun.write(unified, "");
    await Bun.write(scope, "account-one-scope");
    const signedIn = await agy.readSignInStamp?.();
    expect(signedIn).not.toBe(initial);
    expect(signedIn).not.toContain("account-one-scope");

    await Bun.write(scope, "account-two-longer-scope");
    const switched = await agy.readSignInStamp?.();
    expect(switched).not.toBe(signedIn);
    expect(switched).not.toContain("account-two-longer-scope");

    await Bun.$`rm ${scope} && ln -s ${home}/explicit.json ${scope}`.quiet();
    const linked = await agy.readSignInStamp?.();
    expect(linked?.endsWith(";c=-")).toBe(true);
  });
});
