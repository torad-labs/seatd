import type { JsonObject, JsonValue } from "@seatd/protocol/json-value.types";
import { readWorkspaceResult } from "@seatd/protocol/verb-workspace";
import {
  WORKSPACE_LIMITS,
  type Workspace,
  type WorkspaceEdit,
  type WorkspaceNode,
} from "@seatd/protocol/workspace.types";
import type { terminalReceipts } from "./_browser-lifecycle.adapter.ts";
import { typeMarker, visibleText } from "./_terminal-journey.adapter.ts";
import { waitUntil } from "./_workspace-journey.adapter.ts";

type Gateway = (verb: string, args: JsonObject) => Promise<JsonValue>;
type Page = Parameters<typeof terminalReceipts>[0];

function workspaceOf(reply: JsonValue): Workspace {
  const parsed = readWorkspaceResult(reply);
  if (!parsed.ok) {
    throw new Error("Capacity fixture received an invalid public workspace.");
  }
  return parsed.value.workspace;
}

function shallowPane(root: WorkspaceNode): string {
  const pending = [root];
  while (pending.length > 0) {
    const next = pending.shift();
    if (next?.kind === "pane") {
      return next.id;
    }
    if (next?.kind === "split") {
      pending.push(next.first, next.second);
    }
  }
  throw new Error("Capacity fixture has no pane.");
}

async function editWorkspace(
  request: Gateway,
  options: { readonly workspace: Workspace; readonly edit: WorkspaceEdit },
): Promise<Workspace> {
  return workspaceOf(
    await request("workspaceEdit", {
      workspaceId: options.workspace.id,
      expectedRevision: options.workspace.revision,
      edit: options.edit,
    }),
  );
}

/** Build supported maximum layouts through public revisions, without launching more programs. */
async function createCapacityWorkspaces(
  request: Gateway,
  seat: string,
): Promise<{ readonly panes: Workspace; readonly windows: Workspace }> {
  let panes = workspaceOf(
    await request("workspaceCreate", { name: "Capacity panes", seat, windowName: "All panes" }),
  );
  for (let count = 1; count < WORKSPACE_LIMITS.panes; count += 1) {
    const [window] = panes.windows;
    if (window === undefined) {
      throw new Error("Capacity fixture lost its window.");
    }
    panes = await editWorkspace(request, {
      workspace: panes,
      edit: { kind: "splitPane", paneId: shallowPane(window.root), seat, axis: "horizontal", ratio: 0.5 },
    });
  }
  let windows = workspaceOf(
    await request("workspaceCreate", { name: "Capacity windows", seat, windowName: "Window 1" }),
  );
  for (let count = 1; count < WORKSPACE_LIMITS.windows; count += 1) {
    windows = await editWorkspace(request, {
      workspace: windows,
      edit: { kind: "newWindow", name: `Window ${count + 1}`, seat },
    });
  }
  return { panes, windows };
}

export async function exerciseWorkspaceCapacity(
  page: Page,
  options: {
    readonly request: Gateway;
    readonly seat: string;
    readonly receipts: Awaited<ReturnType<typeof terminalReceipts>>;
  },
): Promise<{ readonly panes: number; readonly windows: number; readonly hasMarker: boolean }> {
  const { receipts } = options;
  const layouts = await createCapacityWorkspaces(options.request, options.seat);
  await page
    .locator("#workspace-select")
    .getByRole("option", { name: layouts.panes.name, exact: true })
    .waitFor({ state: "attached" });
  let accepted = receipts.accepted("watch");
  await page.locator("#workspace-select").selectOption(layouts.panes.id);
  await waitUntil(
    async () => receipts.accepted("watch") === accepted + WORKSPACE_LIMITS.panes,
    "every pane in a maximum layout acknowledged by the real daemon",
  );
  const panes = receipts.accepted("watch") - accepted;
  accepted = receipts.accepted("watch");
  await page.locator("#workspace-select").selectOption(layouts.windows.id);
  for (const [index, window] of layouts.windows.windows.entries()) {
    await page.getByRole("tab", { name: window.name, exact: true }).click();
    await waitUntil(
      async () => receipts.accepted("watch") === accepted + index + 1,
      `healthy retained stream for ${window.name}`,
    );
  }
  const windows = receipts.accepted("watch") - accepted;
  await page.getByRole("tab", { name: "Window 1", exact: true }).click();
  await page.getByRole("button", { name: "Keyboard", exact: true }).click();
  const marker = await typeMarker(page);
  await waitUntil(
    async () => (await visibleText(page)).includes(marker),
    "input after visiting every window",
  );
  return { panes, windows, hasMarker: (await visibleText(page)).includes(marker) };
}
