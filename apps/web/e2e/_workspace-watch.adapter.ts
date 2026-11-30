import type { Workspace } from "@seatd/protocol/workspace.types";
import type { Page } from "playwright";
import { observeConnections } from "./_browser-reconnect.adapter.ts";
import { callGateway } from "./_inspector-world.adapter.ts";
import { pairWorkspaceViewer, WorkspaceEvidence, workspacePane } from "./_workspace-journey.adapter.ts";

async function inspectWatchPane(phone: Page, catSeat: string): Promise<boolean> {
  await phone.getByRole("button", { name: "Inspect", exact: true }).click();
  await phone.getByRole("heading", { name: `Inspect ${catSeat}`, exact: true }).waitFor();
  await phone.locator("#inspector-activity").filter({ hasText: "coverage" }).waitFor();
  const isBindingDisabled = await phone.locator("#inspector-bind").isDisabled();
  await phone.locator("#inspector-close").click();
  return isBindingDisabled;
}

async function isWatchMutationRefused(
  origin: string,
  credential: string,
  bench: Workspace,
): Promise<boolean> {
  try {
    await callGateway({
      origin,
      credential,
      verb: "workspaceEdit",
      args: {
        workspaceId: bench.id,
        expectedRevision: bench.revision,
        edit: { kind: "renameWorkspace", name: "Forbidden" },
      },
    });
    return false;
  } catch (error: unknown) {
    if (error instanceof Error && error.message.includes("Request refused by browser access mode")) {
      return true;
    }
    throw error;
  }
}

async function exerciseWatch(options: {
  readonly control: Page;
  readonly phone: Page;
  readonly bench: Workspace;
  readonly origin: string;
  invitation(): Promise<string>;
  readonly shell: string;
  readonly catSeat: string;
}): Promise<readonly string[]> {
  const observed = new WorkspaceEvidence();
  const { control, phone, bench, catSeat } = options;
  const transport = await observeConnections(phone);
  const watchCredential = await pairWorkspaceViewer(phone, await options.invitation());
  await phone.locator("#workspace-select option").filter({ hasText: "Bench" }).waitFor({ state: "attached" });
  await phone.locator("#workspace-select").selectOption(bench.id);
  await phone.locator("#pane-navigation").waitFor();
  await phone.locator("#pane-select").selectOption({ label: `2 · ${catSeat}` });
  await workspacePane(phone, catSeat).waitFor();
  observed.check((await phone.locator("[data-pane]").count()) === 1, "Phone shows one useful pane");
  observed.check(
    !(await phone.getByRole("button", { name: "Keyboard", exact: true }).isVisible()),
    "Watch has no keyboard action",
  );
  await phone.locator("#pane-menu summary").click();
  observed.check(
    !(await phone.getByRole("button", { name: "Stop program", exact: true }).isVisible()),
    "Watch has no stop action",
  );
  await phone.locator("#pane-menu summary").click();
  observed.check(
    (await control.locator("#seat-name").textContent()) === options.shell,
    "Watch focus does not move Control focus",
  );
  observed.check(await inspectWatchPane(phone, catSeat), "Watch inspection remains read only");
  observed.check(
    await isWatchMutationRefused(options.origin, watchCredential, bench),
    "Gateway refuses Watch layout mutation",
  );
  await transport.disconnect();
  await phone.locator("#reconnect").click();
  await workspacePane(phone, catSeat).waitFor();
  observed.check(
    (await phone.locator("#workspace-select").inputValue()) === bench.id,
    "Reconnect restores the chosen workspace",
  );
  observed.check(
    (await phone.locator("#seat-name").textContent()) === catSeat,
    "Reconnect retains local pane focus",
  );
  return observed.failures;
}

export { exerciseWatch };
