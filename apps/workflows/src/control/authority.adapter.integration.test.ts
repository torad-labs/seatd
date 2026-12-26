import { expect, test } from "bun:test";
import { MANAGED_CAPABILITY } from "@seatd/protocol/managed-pipes";
import { replayDirectory } from "../adapters/host-files/workflow-files.adapter.ts";
import { standIn } from "../run/_daemon-stand-in.ts";
import { requireWorkflowPeer, WorkflowRealmError } from "./authority.adapter.ts";

test("requireWorkflowPeer refuses a scoped peer with structured RealmRefusal and howToGrant", async () => {
  using dir = replayDirectory();
  using _daemon = standIn(dir.path, [MANAGED_CAPABILITY.peerAuthority], {
    peerAuthority: () => ({
      ok: true,
      result: {
        isAllowed: false,
        realmRefusal: {
          heldRealm: "scoped:pid:4242",
          requiredMode: "host",
          target: "workflows.sock",
          howToGrant: "Run this control operation from the owner's Root Realm outside the scoped child.",
        },
      },
    }),
  });
  let caught: unknown;
  try {
    await requireWorkflowPeer(dir.path, { pid: process.pid, start: "1" });
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(WorkflowRealmError);
  expect(caught).toMatchObject({
    message: expect.stringContaining("Root Realm"),
    realmRefusal: {
      heldRealm: "scoped:pid:4242",
      requiredMode: "host",
      target: "workflows.sock",
      howToGrant: "Run this control operation from the owner's Root Realm outside the scoped child.",
    },
  });
});
