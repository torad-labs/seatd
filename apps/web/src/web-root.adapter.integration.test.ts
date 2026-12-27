import { afterAll, expect, test } from "bun:test";
import { resolveRuntimeRoot } from "@seatd/client/root-finder";
import { describeRootRefusal } from "@seatd/protocol/root-folder";
import { webRoot } from "./web-root.adapter.ts";

/**
 * The gateway places its root as the CLI does, by the one ordering in @seatd/client: the same root from the same
 * environment and client.json, and the same words when the config is wrong.
 */

const homes: string[] = [];

afterAll(async () => {
  await Promise.all(homes.splice(0).map((home) => Bun.spawn(["rm", "-rf", home]).exited));
});

async function homeWith(config: string): Promise<Record<string, string>> {
  const home = `/tmp/seatd-web-root-${crypto.randomUUID()}`;
  homes.push(home);
  await Bun.write(`${home}/.config/seatd/client.json`, config);
  return Object.fromEntries([["HOME", home]]);
}

test("a placed root yields to the environment and flags; an invalid placement reports the original refusal", async () => {
  const installed = await homeWith(JSON.stringify({ root: "/installed/seatd" }));
  expect(await webRoot(undefined, installed)).toBe("/installed/seatd");
  expect(
    await webRoot(undefined, { ...installed, ...Object.fromEntries([["SEATD_ROOT", "/from-env"]]) }),
  ).toBe("/from-env");
  expect(await webRoot("/flag", installed)).toBe("/flag");
  for (const config of ['{"root":"relative"}', '{"root":7}', "{not json"]) {
    const env = await homeWith(config);
    const placed = await resolveRuntimeRoot({ rootFlag: undefined, env });
    if (placed.ok) {
      throw new Error("the root was placed");
    }
    await expect(webRoot(undefined, env)).rejects.toThrow(describeRootRefusal(placed.error));
  }
});
