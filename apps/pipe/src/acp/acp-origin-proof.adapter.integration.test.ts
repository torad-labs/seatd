import { afterAll, expect, test } from "bun:test";
import { ofThisPlatform } from "@seatd/host/_platform-tests";
import { hostBootId, hostPidDomain } from "../composition/platform.ts";

import { at, BEFORE } from "./_acp-origin-proof-scene.ts";
import { endOwned } from "./_acp-owned-processes.ts";
import { originScopeOf } from "./acp-carried-launches.policy.ts";

import type { RecordScope } from "./acp-command-stop.policy.ts";

/*
 * What is concluded from a folder's records by where they were recorded, with its real parts
 * (`_acp-origin-proof-scene.ts`). A command is called gone, and its folder removed, only when the records are proven
 * to be this machine's. Records of another machine, of a machine nothing names, of a pid space whose name is no
 * machine's, and of a boot whose identity is none are kept exactly as they are, shown as of a state not known, and
 * their command is sent nothing: it may be running where this host cannot see it.
 */

afterAll(endOwned);

/** What another boot in this host's own pid space is: Linux names the machine by its id, and a Mac names none. */
const ANOTHER_BOOT_HERE = ofThisPlatform<RecordScope>({ linux: "rebooted", darwin: "unknown" });

test("the host these tests run on says its pid space as a real translator reads it: a reboot is proven on Linux alone", () => {
  const here = at(hostPidDomain(), hostBootId());
  expect(here.pidDomain).toBeDefined();
  expect(here.bootId).toBeDefined();
  expect(originScopeOf(here, here)).toBe("same");
  expect(originScopeOf(at(here.pidDomain, BEFORE), here)).toBe(ANOTHER_BOOT_HERE);
});
