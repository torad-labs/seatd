import { expect, test } from "bun:test";
import manifest from "../../package.json" with { type: "json" };
import { bridgeClientInfoOf } from "./acp-client-info.policy.ts";

/*
 * The bridge names itself honestly when it opens an agent: its own program name and the version in
 * `apps/pipe/package.json`, never another client's name or a made-up version (doc 37 §7.1).
 */

test("an agent is told the bridge's name and package version", () => {
  expect(bridgeClientInfoOf({ hasTitle: false })).toEqual({ name: "seatd-pipe", version: manifest.version });
});
