import { describe, expect, test } from "bun:test";
import type { ParseResult } from "@seatd/protocol/protocol-result";
import type { Workspace } from "@seatd/protocol/workspace.types";
import { workspaceSeats } from "@seatd/protocol/workspace-reader";
import { createWorkspaceRepositoryMemory } from "#features/workspaces/workspace.repository.memory.ts";
import type { WorkspaceRepository } from "#features/workspaces/workspace.repository.ts";
import type { WorkspacesService } from "#features/workspaces/workspaces.service.ts";
import { seatNamed } from "#kernel/_seat-names.ts";
import { createMemoryFeatures } from "./server-world/feature-ports.memory.ts";
import { createCountingIdSource } from "./server-world/memory-doubles.memory.ts";
import { workspaceServiceOf } from "./workspaces.ts";

/*
 * A workspace calls a seat what `list` and every event call it, whichever of a renamed seat's names it was given or
 * stored with, so a viewer finds the events of the panes it shows.
 */

const LAUNCHED = "api";
const RENAMED = "api-review";

interface RenamedSeatWorld {
  readonly workspaces: WorkspacesService;
  readonly repository: WorkspaceRepository;
}
/** `api` running and called `api-review`, with a workspace service over its seats. */
async function renamedSeatWorld(): Promise<RenamedSeatWorld> {
  const { spawnSeat, seats, declarations } = createMemoryFeatures();
  await spawnSeat(LAUNCHED);
  const renamed = seats.rename(seatNamed(LAUNCHED), seatNamed(RENAMED));
  if (!renamed.ok) {
    throw new Error(`rename refused: ${JSON.stringify(renamed.error)}`);
  }
  const repository = createWorkspaceRepositoryMemory();
  const workspaces = workspaceServiceOf({ repository, ids: createCountingIdSource(), seats, declarations });
  return { workspaces, repository };
}
function seatsOf(result: ParseResult<Workspace>): readonly string[] {
  if (!result.ok) {
    throw new Error(result.error.reason);
  }
  const { windows, layouts } = result.value;
  return workspaceSeats([...windows, ...layouts.flatMap((layout) => layout.windows)]);
}

describe("a running seat renamed, then shown in a workspace", () => {
  test.each([LAUNCHED, RENAMED])("given as %s, its pane is stored under its new name", async (seat) => {
    const { workspaces, repository } = await renamedSeatWorld();
    const created = workspaces.create({ name: "review", seat, windowName: "main" });
    expect(seatsOf(created)).toEqual([RENAMED]);
    const [stored] = repository.list();
    if (stored === undefined) {
      throw new Error("no workspace was stored");
    }
    const edited = workspaces.edit({
      workspaceId: stored.id,
      expectedRevision: stored.revision,
      edit: { kind: "newWindow", name: "logs", seat },
    });
    expect(seatsOf(edited)).toEqual([RENAMED]);
    expect(repository.list().map((row) => workspaceSeats(row.windows))).toEqual([[RENAMED]]);
  });

  test("a workspace stored earlier under its launch name is read under its new name", async () => {
    const { workspaces, repository } = await renamedSeatWorld();
    const root = { kind: "pane", id: "p1", seat: LAUNCHED } as const;
    const windows = [{ id: "w1", name: "main", root }];
    repository.put({
      workspace: { id: "ws", name: "review", revision: 1, windows, layouts: [{ name: "daily", windows }] },
      expectedRevision: null,
    });
    expect(seatsOf(workspaces.get("ws"))).toEqual([RENAMED]);
  });
});
