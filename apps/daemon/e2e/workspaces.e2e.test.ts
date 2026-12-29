import type { SeatdClient } from "@seatd/client/seatd-client";
import { afterEach, expect, test } from "@seatd/host/_seated-tests";
import type {
  Workspace,
  WorkspaceEdit,
  WorkspaceNode,
  WorkspaceSplit,
} from "@seatd/protocol/workspace.types";
import { WORKSPACE_LIMITS } from "@seatd/protocol/workspace.types";
import { createCleanups } from "./_cleanups.ts";
import {
  type BootedDaemon,
  bootDaemon,
  makeHome,
  recordingLauncher,
  refusalOf,
  scriptOf,
  unwrap,
} from "./_harness.ts";
import { createRecording, type Recording } from "./_recorded-process.ts";

const cleanups = createCleanups();
afterEach(cleanups.runAll);
async function edit(client: SeatdClient, workspace: Workspace, change: WorkspaceEdit): Promise<Workspace> {
  return unwrap(
    await client.workspaceEdit({
      workspaceId: workspace.id,
      expectedRevision: workspace.revision,
      edit: change,
    }),
  ).workspace;
}
function rootOf(workspace: Workspace): WorkspaceNode {
  const root = workspace.windows[0]?.root;
  if (root === undefined) {
    throw new Error("workspace has no root");
  }
  return root;
}
function splitOf(workspace: Workspace): WorkspaceSplit {
  const root = rootOf(workspace);
  if (root.kind !== "split") {
    throw new Error("split was not committed");
  }
  return root;
}
async function recordedDaemon(): Promise<{ readonly daemon: BootedDaemon; readonly recording: Recording }> {
  const recording = createRecording();
  const daemon = await cleanups.startDaemon({
    storage: "sqlite-in-memory",
    launcher: recordingLauncher(recording, { scriptFor: scriptOf(["ready\r\n"]) }),
  });
  return { daemon, recording };
}
test("simultaneous viewers get atomic revisions, durable layout restore and explicit independent seat input", async () => {
  const { daemon, recording } = await recordedDaemon();
  unwrap(await daemon.host.spawn({ seat: "shell", provider: "/bin/bash" }));
  unwrap(await daemon.host.spawn({ seat: "editor", provider: "/bin/cat" }));
  const other = await daemon.connect(daemon.hostToken);
  cleanups.add(() => other.close());
  expect(other.hasCapability("workspaces")).toBe(true);
  let { workspace } = unwrap(
    await daemon.host.workspaceCreate({ name: "tools", seat: "shell", windowName: "main" }),
  );
  const original = rootOf(workspace).id;
  const observed = unwrap(await other.workspaceGet(workspace.id)).workspace;
  workspace = await edit(daemon.host, workspace, {
    kind: "splitPane",
    paneId: original,
    seat: "editor",
    axis: "horizontal",
    ratio: 0.6,
  });
  expect(
    refusalOf(
      await other.workspaceEdit({
        workspaceId: workspace.id,
        expectedRevision: observed.revision,
        edit: { kind: "renameWorkspace", name: "stale" },
      }),
    ).reason,
  ).toContain("revision conflict");
  const split = splitOf(workspace);
  expect(split.first.id).toBe(original);
  unwrap(await daemon.host.write({ seat: "shell", bytes: "left" }));
  unwrap(await other.write({ seat: "editor", bytes: "right" }));
  expect(recording.typedInto("shell")).toEqual(["left"]);
  expect(recording.typedInto("editor")).toEqual(["right"]);
  workspace = await edit(daemon.host, workspace, { kind: "newWindow", name: "logs", seat: "shell" });
  workspace = await edit(other, workspace, { kind: "saveLayout", name: "daily" });
  const saved = workspace.windows;
  workspace = await edit(daemon.host, workspace, { kind: "closePane", paneId: split.second.id });
  workspace = await edit(other, workspace, { kind: "restoreLayout", name: "daily" });
  expect(workspace.windows).toEqual(saved);
  expect(unwrap(await daemon.host.workspaceList()).workspaces).toEqual([
    { id: workspace.id, name: "tools", revision: workspace.revision, windowCount: 2 },
  ]);
  expect(
    refusalOf(await other.workspaceDelete({ workspaceId: workspace.id, expectedRevision: observed.revision }))
      .reason,
  ).toContain("revision conflict");
  unwrap(
    await daemon.host.workspaceDelete({ workspaceId: workspace.id, expectedRevision: workspace.revision }),
  );
  expect(unwrap(await other.workspaceList()).workspaces).toEqual([]);
  expect(unwrap(await other.alive("shell")).isAlive).toBe(true);
  expect(unwrap(await other.alive("editor")).isAlive).toBe(true);
});
test("an attach token cannot expose or edit workspaces, while a seat's token and configured roles hold the host's authority", async () => {
  const daemon = await cleanups.startDaemon({ roles: ["operator"] });
  const started = unwrap(await daemon.host.spawn({ seat: "shell", provider: "/bin/bash" }));
  const seat = await daemon.connect(started.token);
  const attach = await daemon.connect(unwrap(await daemon.host.mintAttachToken("shell")).token);
  const role = await daemon.connect(await daemon.root.readRoleToken("operator"));
  cleanups.add(() => {
    seat.close();
    attach.close();
    role.close();
  });
  const { workspace } = unwrap(
    await role.workspaceCreate({ name: "tools", seat: "shell", windowName: "main" }),
  );
  expect(refusalOf(await attach.workspaceList()).error).toBe("PRINCIPAL_DENIED");
  expect(refusalOf(await attach.workspaceGet(workspace.id)).error).toBe("PRINCIPAL_DENIED");
  expect(
    refusalOf(await attach.workspaceCreate({ name: "bad", seat: "shell", windowName: "main" })).error,
  ).toBe("PRINCIPAL_DENIED");
  expect(
    refusalOf(
      await attach.workspaceEdit({
        workspaceId: workspace.id,
        expectedRevision: 1,
        edit: { kind: "renameWorkspace", name: "bad" },
      }),
    ).error,
  ).toBe("PRINCIPAL_DENIED");
  expect(
    refusalOf(await attach.workspaceDelete({ workspaceId: workspace.id, expectedRevision: 1 })).error,
  ).toBe("PRINCIPAL_DENIED");
  // A seat's token is refused nothing (November 11, 2026): it reads the workspaces as the host does, makes
  // one of its own and takes it away again.
  expect(unwrap(await seat.workspaceList()).workspaces.map((each) => each.id)).toEqual([workspace.id]);
  expect(unwrap(await seat.workspaceGet(workspace.id)).workspace.name).toBe("tools");
  const { workspace: own } = unwrap(
    await seat.workspaceCreate({ name: "of-the-seat", seat: "shell", windowName: "main" }),
  );
  unwrap(await seat.workspaceDelete({ workspaceId: own.id, expectedRevision: own.revision }));
  expect(
    refusalOf(await role.workspaceCreate({ name: "bad", seat: "unknown", windowName: "main" })).reason,
  ).toContain("unknown");
  expect(
    refusalOf(await role.workspaceCreate({ name: "tools", seat: "shell", windowName: "main" })).reason,
  ).toContain("name already exists");
  expect(unwrap(await role.workspaceGet(workspace.id)).workspace.name).toBe("tools");
});
test("daemon restart retains exact revisioned window trees and named layouts without starting their declared seats", async () => {
  const home = await makeHome();
  cleanups.add(home.remove);
  const first = await bootDaemon(home, { storage: "sqlite-file" });
  cleanups.add(async () => {
    await first.stop();
  });
  for (const seat of ["shell", "editor"]) {
    unwrap(await first.host.declare({ seat, provider: "/bin/bash", workDir: home.rootDir }));
  }
  let { workspace } = unwrap(
    await first.host.workspaceCreate({ name: "persistent", seat: "shell", windowName: "main" }),
  );
  workspace = await edit(first.host, workspace, {
    kind: "splitPane",
    paneId: rootOf(workspace).id,
    seat: "editor",
    axis: "vertical",
    ratio: 0.3,
  });
  workspace = await edit(first.host, workspace, { kind: "saveLayout", name: "daily" });
  expect(await first.stop()).toBe(0);
  const second = await bootDaemon(home, { storage: "sqlite-file" });
  cleanups.add(async () => {
    await second.stop();
  });
  expect(unwrap(await second.host.workspaceGet(workspace.id)).workspace).toEqual(workspace);
  expect(unwrap(await second.host.list()).seats).toEqual([]);
  const restored = await edit(second.host, workspace, { kind: "restoreLayout", name: "daily" });
  expect(restored.windows).toEqual(workspace.windows);
  expect(restored.revision).toBe(workspace.revision + 1);
  expect(unwrap(await second.host.list()).seats).toEqual([]);
});
test("restoring an obsolete saved reference fails atomically while cleanup edits remain available", async () => {
  const daemon = await cleanups.startDaemon();
  for (const seat of ["shell", "editor"]) {
    unwrap(await daemon.host.declare({ seat, provider: "/bin/bash", workDir: daemon.home.rootDir }));
  }
  let { workspace } = unwrap(
    await daemon.host.workspaceCreate({ name: "tools", seat: "shell", windowName: "main" }),
  );
  workspace = await edit(daemon.host, workspace, {
    kind: "splitPane",
    paneId: rootOf(workspace).id,
    seat: "editor",
    axis: "vertical",
    ratio: 0.5,
  });
  const split = splitOf(workspace);
  workspace = await edit(daemon.host, workspace, { kind: "saveLayout", name: "daily" });
  workspace = await edit(daemon.host, workspace, { kind: "closePane", paneId: split.second.id });
  unwrap(await daemon.host.undeclare("editor"));
  const restore = await daemon.host.workspaceEdit({
    workspaceId: workspace.id,
    expectedRevision: workspace.revision,
    edit: { kind: "restoreLayout", name: "daily" },
  });
  expect(refusalOf(restore).reason).toContain("unknown seat");
  expect(unwrap(await daemon.host.workspaceGet(workspace.id)).workspace).toEqual(workspace);
  workspace = await edit(daemon.host, workspace, { kind: "renameWorkspace", name: "still editable" });
  expect(workspace.name).toBe("still editable");
  unwrap(await daemon.host.declare({ seat: "editor", provider: "/bin/bash", workDir: daemon.home.rootDir }));
  const restored = await edit(daemon.host, workspace, { kind: "restoreLayout", name: "daily" });
  expect(rootOf(restored)).toEqual(split);
  expect(unwrap(await daemon.host.list()).seats).toEqual([]);
});
test("both workspace stores release exactly one capacity slot on deletion", async () => {
  for (const storage of ["memory", "sqlite-in-memory"] as const) {
    const daemon = await cleanups.startDaemon({ storage });
    unwrap(await daemon.host.declare({ seat: "shell", provider: "/bin/bash", workDir: daemon.home.rootDir }));
    const created: Workspace[] = [];
    for (let ordinal = 0; ordinal < WORKSPACE_LIMITS.workspaces; ordinal += 1) {
      created.push(
        unwrap(
          await daemon.host.workspaceCreate({ name: `work-${ordinal}`, seat: "shell", windowName: "main" }),
        ).workspace,
      );
    }
    const overflow = { name: "overflow", seat: "shell", windowName: "main" };
    expect(refusalOf(await daemon.host.workspaceCreate(overflow)).reason, storage).toContain("count limit");
    expect(unwrap(await daemon.host.workspaceList()).workspaces, storage).toHaveLength(
      WORKSPACE_LIMITS.workspaces,
    );
    const [first] = created;
    if (first === undefined) {
      throw new Error("no workspace created");
    }
    unwrap(await daemon.host.workspaceDelete({ workspaceId: first.id, expectedRevision: first.revision }));
    expect(
      unwrap(await daemon.host.workspaceCreate({ name: "replacement", seat: "shell", windowName: "main" }))
        .workspace.name,
      storage,
    ).toBe("replacement");
    expect(refusalOf(await daemon.host.workspaceCreate(overflow)).reason, storage).toContain("count limit");
  }
});
