import { expect, test } from "bun:test";
import { createTranslatorAgyState } from "../../acp/acp-agy-state.adapter.ts";
import { agyFixturePathOf, agyFixtureRootOf, fixtureBrainOf } from "./_agy-state-fixture.ts";
import { createAgyState } from "./agy-state.adapter.ts";

const TRANSCRIPT_DIR = "conv/.system_generated/logs";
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

test("session mode reads only its designated transcripts, catalog, config and memory", async () => {
  await withFixture(async (home) => {
    const agy = createTranslatorAgyState(home, "session");
    expect(await agy.listTranscriptIds()).toEqual(["conv"]);
    expect(textOf(await agy.readTranscript("conv", { head: 4 }))).toBe("head");
    expect(textOf(await agy.readTranscript("conv", { tail: 5 }))).toBe("tail\n");
    expect(textOf(await agy.readFullTranscriptTail("conv", "whole\n".length))).toBe("whole\n");
    expect((await agy.statTranscript("conv"))?.size).toBe("head\ntail\n".length);
    expect(await agy.listCatalogServers()).toEqual(["caps"]);
    expect((await agy.readCatalog("caps", true))?.tools.map(({ text }) => text)).toEqual([
      '{"description":"read"}',
    ]);
    expect(await agy.readMcpConfig()).toBe('{"mcpServers":{}}');
    expect((await agy.ruleRealPath("GEMINI.md"))?.endsWith("/GEMINI.md")).toBe(true);
    expect((await agy.readRule("GEMINI.md"))?.text).toBe("User rules");
  });
});

test("session reads follow a linked Gemini root and refuse a credential path in its target", async () => {
  await withFixture(async (home) => {
    const target = await linkFixtureRoot(home);
    const credentials = `${target}/oauth_creds.json`;
    await Bun.write(credentials, '{"synthetic":"test only"}');
    const agy = createTranslatorAgyState(home, "session");
    expect(textOf(await agy.readTranscript("conv", { head: 4 }))).toBe("head");
    expect(await agy.readMcpConfig()).toBe('{"mcpServers":{}}');
    expect(await agy.readMcpConfig(`${target}/config/mcp_config.json`)).toBe('{"mcpServers":{}}');
    expect((await agy.readRule("GEMINI.md"))?.text).toBe("User rules");
    expect(await agy.readMcpConfig(credentials)).toBeUndefined();
  });
});

test("a linked Gemini root at the filesystem root has no outside config paths", async () => {
  await withFixture(async (home) => {
    const root = agyFixtureRootOf(home);
    await Bun.$`mv ${root} ${home}/original && ln -s / ${root}`.quiet();
    const agy = createTranslatorAgyState(home, "off");
    expect(await agy.readMcpConfig(`${home}/explicit.json`)).toBeUndefined();
  });
});

test("off does not resolve, read or watch session state even with a linked Gemini root", async () => {
  await withFixture(async (home) => {
    await linkFixtureRoot(home);
    const unexpectedIo = (): never => {
      throw new Error("off mode consulted the filesystem for a session read");
    };
    const agy = createAgyState({
      home,
      mode: "off",
      resolvePath: unexpectedIo,
      statFile: unexpectedIo,
      watchFile: unexpectedIo,
    });
    expect(await agy.readTranscript("conv", { head: 4 })).toBeUndefined();
    expect(await agy.statTranscript("conv")).toBeUndefined();
    expect(
      await agy.watchTranscript("conv", { onEvent: unexpectedIo, onError: unexpectedIo }),
    ).toBeUndefined();
    expect(await agy.readFullTranscriptTail("conv", Number.MAX_SAFE_INTEGER)).toBeUndefined();
    expect(await agy.listCatalogServers()).toEqual([]);
    expect(await agy.readMcpConfig()).toBeUndefined();
    expect(await agy.ruleRealPath("AGENTS.md")).toBeUndefined();
    expect(await agy.readRule("GEMINI.md")).toBeUndefined();
  });
});

test("off mode returns no Gemini state but honors a config explicitly outside the tree", async () => {
  await withFixture(async (home) => {
    const agy = createTranslatorAgyState(home, "off");
    expect(agy.canRead).toBe(false);
    expect(await agy.listTranscriptIds()).toEqual([]);
    expect(await agy.readTranscript("conv", { head: 3 })).toBeUndefined();
    expect(await agy.readFullTranscriptTail("conv", Number.MAX_SAFE_INTEGER)).toBeUndefined();
    expect(await agy.statTranscript("conv")).toBeUndefined();
    const noop = (): undefined => undefined;
    expect(await agy.watchTranscript("conv", { onEvent: noop, onError: noop })).toBeUndefined();
    expect(await agy.listCatalogServers()).toEqual([]);
    expect(await agy.readCatalog("caps", true)).toBeUndefined();
    expect(await agy.readMcpConfig()).toBeUndefined();
    expect(await agy.readMcpConfig(`${home}/explicit.json`)).toBe('{"mcpServers":{"local":{}}}');
    expect(await agy.ruleRealPath("GEMINI.md")).toBeUndefined();
    expect(await agy.readRule("GEMINI.md")).toBeUndefined();
  });
});

test("escaping symlinks and aliases to other Gemini entries are refused", async () => {
  await withFixture(async (home) => {
    const agy = createTranslatorAgyState(home, "session");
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
    expect(await agy.readFullTranscriptTail("conv", Number.MAX_SAFE_INTEGER)).toBeUndefined();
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
      mode: "session",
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
    // Awaited plainly, not through `.rejects`, which can leave an exited child unreaped (oven-sh/bun#45365).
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
