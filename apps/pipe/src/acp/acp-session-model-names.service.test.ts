import { expect, test } from "bun:test";
import { NEON } from "./_acp-adopt-helpers.ts";
import { askedOf, scriptedAgy, startingInTurn } from "./_acp-config-scene.ts";
import { controlLine, createLineStream, createSessionHarness, findControlReply } from "./_acp-fake.ts";
import { ROSTER } from "./_acp-fake-connection.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { AgyRoster, JsonRecord } from "./acp.types.ts";
import { recordField } from "./acp-json.policy.ts";
import { runAcpSession } from "./acp-session.service.ts";

/*
 * How a model may be named to a running session: by Desktop's name, by `agy`'s own id, or by no name for the default;
 * and a model `agy` began to serve after the session opened is taken, since `agy` is asked anew before one is refused.
 */

const LATER = "gemini-4-boron";

interface ModelWorld {
  readonly agy: ReturnType<typeof scriptedAgy>;
  /** What `agy` serves from now on. */
  serve(roster: AgyRoster): void;
  ask(id: string, request: JsonRecord): Promise<JsonRecord | undefined>;
}

async function inSession(
  body: (world: ModelWorld) => Promise<void>,
  args: readonly string[] = [],
): Promise<void> {
  const agy = scriptedAgy();
  const harness = createSessionHarness({ argv: args, agy });
  const stdin = createLineStream();
  let served: AgyRoster = ROSTER;
  let first: AgyRoster | undefined;
  const deps = {
    ...startingInTurn(harness, [agy]),
    readAgyRoster: (wanted?: { readonly isFresh: boolean }): Promise<AgyRoster> => {
      if (first === undefined || wanted?.isFresh === true) {
        first = served;
      }
      return Promise.resolve(first);
    },
  };
  const running = runAcpSession(deps, stdin.iterable);
  const ask = async (id: string, request: JsonRecord): Promise<JsonRecord | undefined> => {
    stdin.push(controlLine(id, request));
    await waitUntil(() => findControlReply(harness.emitted, id) !== undefined, `the answer to ${id}`);
    return recordField(findControlReply(harness.emitted, id), "response");
  };
  await ask("init", { subtype: "initialize" });
  await body({
    agy,
    serve: (roster: AgyRoster): void => {
      served = roster;
    },
    ask,
  });
  stdin.end();
  await running;
}

function modelIn(settings: JsonRecord | undefined): unknown {
  return recordField(recordField(settings, "response"), "applied")?.model;
}

test("a model named by agy's own id is the one Desktop names with the prefix", async () => {
  await inSession(async ({ agy, ask }) => {
    expect(await ask("own", { subtype: "set_model", model: "gemini-4-argon" })).toMatchObject({
      subtype: "success",
    });
    expect(modelIn(await ask("read", { subtype: "get_settings" }))).toBe("claude-antigravity--gem-4-argon");
    expect(askedOf(agy, "model").at(-1)).toBe("gemini-4-argon");
  });
});

test("a change that names no model goes back to the one the session was launched with", async () => {
  await inSession(
    async ({ agy, ask }) => {
      await ask("argon", { subtype: "set_model", model: "claude-antigravity--gem-4-argon" });
      expect(await ask("default", { subtype: "set_model" })).toMatchObject({ subtype: "success" });
      expect(modelIn(await ask("read", { subtype: "get_settings" }))).toBe(NEON);
      expect(askedOf(agy, "model").at(-1)).toBe("gemini-4-neon");
    },
    [`--model=${NEON}`],
  );
});

test("with no model at launch it goes back to agy's own default, and a blank name is an error", async () => {
  await inSession(async ({ agy, ask }) => {
    await ask("argon", { subtype: "set_model", model: "claude-antigravity--gem-4-argon" });
    expect(await ask("default", { subtype: "set_model" })).toMatchObject({ subtype: "success" });
    const changes = agy.calls.filter(({ method }) => method === "configure");
    expect(changes.at(-1)?.params).toEqual({ model: undefined });
    expect(await ask("blank", { subtype: "set_model", model: " " })).toMatchObject({ subtype: "error" });
  });
});

test("a model and a level agy began to serve after the session opened are taken, and one it never had is not", async () => {
  await inSession(
    async ({ agy, serve, ask }) => {
      const boron = { subtype: "set_model", model: "claude-antigravity--gem-4-boron" };
      expect(await ask("early", boron)).toMatchObject({
        subtype: "error",
        error: expect.stringContaining("does not offer"),
      });
      const added = { id: LATER, label: "Gemini 4 Boron", efforts: ["low", "max"], defaultEffort: "low" };
      serve({ ...ROSTER, models: [...ROSTER.models, added] });
      expect(await ask("later", boron)).toMatchObject({ subtype: "success" });
      expect(askedOf(agy, "model").at(-1)).toBe(LATER);
      serve({ ...ROSTER, models: [...ROSTER.models, { ...added, efforts: ["low", "max", "deep"] }] });
      const deep = { subtype: "apply_flag_settings", settings: { effortLevel: "deep" } };
      expect(await ask("deep", deep)).toMatchObject({ subtype: "success" });
      expect(await ask("unknown", { subtype: "set_model", model: "other-model" })).toMatchObject({
        subtype: "error",
        error: expect.stringContaining("not served"),
      });
      expect(askedOf(agy, "model").at(-1)).toBe(LATER);
    },
    [`--model=${NEON}`],
  );
});
