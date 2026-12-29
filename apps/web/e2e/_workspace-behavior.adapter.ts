import type { JsonObject, JsonValue } from "@seatd/protocol/json-value.types";
import { readCaptureResult } from "@seatd/protocol/verb-capture";
import { readStatusResult } from "@seatd/protocol/verb-results-status";
import { readWorkspaceListResult, readWorkspaceResult } from "@seatd/protocol/verb-workspace";
import type { Workspace } from "@seatd/protocol/workspace.types";
import type { Page } from "playwright";
import { typeMarker, visibleText } from "./_terminal-journey.adapter.ts";
import {
  applyWorkspaceAction,
  enterProgram,
  focusWorkspacePane,
  WorkspaceEvidence,
  waitForPane,
  waitUntil,
  workspaceAction,
  workspacePane,
} from "./_workspace-journey.adapter.ts";
import { exerciseWatch } from "./_workspace-watch.adapter.ts";

const ENDED = /ended|dead/u;

type Gateway = (verb: string, args: JsonObject) => Promise<JsonValue>;
async function workspaceOf(request: Gateway, name: string): Promise<Workspace> {
  const list = readWorkspaceListResult(await request("workspaceList", {}));
  if (!list.ok) {
    throw new Error("Malformed public workspace list.");
  }
  const summary = list.value.workspaces.find((entry) => entry.name === name);
  if (summary === undefined) {
    throw new Error(`Missing public workspace ${name}.`);
  }
  const result = readWorkspaceResult(await request("workspaceGet", { workspaceId: summary.id }));
  if (!result.ok) {
    throw new Error("Malformed public workspace.");
  }
  return result.value.workspace;
}

async function pidOf(request: Gateway, seat: string): Promise<number | undefined> {
  const result = readStatusResult(await request("status", { seat }));
  if (!result.ok) {
    throw new Error("Malformed public seat status.");
  }
  return result.value.process.pid;
}

async function programHistory(request: Gateway, seat: string): Promise<string> {
  let text = "";
  await waitUntil(async () => {
    const capture = readCaptureResult(await request("capture", { seat, lines: 100 }));
    if (!capture.ok) {
      throw new Error("Cannot read program history.");
    }
    ({ text } = capture.value);
    return text.includes("line two; $(printf unexpected)");
  }, "literal program output");
  return text;
}

async function independentCtrl(
  page: Page,
  options: { readonly shell: string; readonly catSeat: string },
): Promise<boolean> {
  const ctrl = page.getByRole("button", { name: "Ctrl", exact: true });
  await focusWorkspacePane(page, options.shell);
  await ctrl.click();
  await focusWorkspacePane(page, options.catSeat);
  const isOtherPressed = (await ctrl.getAttribute("aria-pressed")) === "true";
  await focusWorkspacePane(page, options.shell);
  const isSourcePressed = (await ctrl.getAttribute("aria-pressed")) === "true";
  await ctrl.click();
  return !isOtherPressed && isSourcePressed;
}

async function exerciseControlLayout(
  control: Page,
  options: { readonly shell: string; readonly catSeat: string },
): Promise<readonly string[]> {
  const observed = new WorkspaceEvidence();
  await workspaceAction(control, "New workspace");
  await control.getByLabel("Name", { exact: true }).fill("Bench");
  await control.getByRole("combobox", { name: "Existing seat", exact: true }).selectOption(options.shell);
  await applyWorkspaceAction(control);
  await workspaceAction(control, "Split right", { menu: "pane-menu" });
  await control.getByRole("combobox", { name: "Existing seat", exact: true }).selectOption(options.catSeat);
  await applyWorkspaceAction(control);
  await waitUntil(async () => (await control.locator("[data-pane]").count()) === 2, "two desktop panes");
  await focusWorkspacePane(control, options.shell);
  observed.check(await independentCtrl(control, options), "Ctrl state follows its own focused terminal");
  const marker = await typeMarker(control);
  await waitForPane(control, options.shell, { marker });
  await focusWorkspacePane(control, options.catSeat);
  observed.check(!(await visibleText(control)).includes(marker), "Shell output stays out of cat history");
  await control.getByRole("button", { name: "Keyboard", exact: true }).click();
  await control.keyboard.type("ONLY_CAT_RECEIVES_THIS");
  await control.getByRole("button", { name: "Enter", exact: true }).click();
  await waitForPane(control, options.catSeat, { marker: "ONLY_CAT_RECEIVES_THIS" });
  await focusWorkspacePane(control, options.shell);
  observed.check(
    !(await visibleText(control)).includes("ONLY_CAT_RECEIVES_THIS"),
    "Cat input stays out of shell history",
  );
  await workspaceAction(control, "Resize pane", { menu: "pane-menu" });
  await control.getByLabel("First side of the split (%)").fill("70");
  await applyWorkspaceAction(control);
  const left = await workspacePane(control, options.shell).boundingBox();
  const right = await workspacePane(control, options.catSeat).boundingBox();
  observed.check((left?.width ?? 0) > (right?.width ?? 0), "Resizing makes the first pane wider");
  await workspaceAction(control, "Save layout");
  await control.getByLabel("Name", { exact: true }).fill("Paired");
  await applyWorkspaceAction(control);
  await workspaceAction(control, "New window");
  await control.getByLabel("Name", { exact: true }).fill("Logs");
  await control.getByRole("combobox", { name: "Existing seat", exact: true }).selectOption(options.catSeat);
  await applyWorkspaceAction(control);
  await control.getByRole("tab", { name: "Logs", exact: true }).click();
  observed.check((await control.locator("[data-pane]").count()) === 1, "The new window shows its own pane");
  await control.getByRole("tab", { name: "main", exact: true }).click();
  await focusWorkspacePane(control, options.catSeat);
  await workspaceAction(control, "Remove pane", { menu: "pane-menu" });
  observed.check(
    (await control.locator("#workspace-form-state").textContent())?.includes("keep running") === true,
    "Removal explains that the program keeps running",
  );
  await applyWorkspaceAction(control);
  return observed.failures;
}

async function exerciseLiteralConflict(
  page: Page,
  options: { readonly request: Gateway; readonly seat: string },
): Promise<readonly string[]> {
  const observed = new WorkspaceEvidence();
  await workspaceAction(page, "New workspace");
  await page.getByLabel("Name", { exact: true }).fill("Conflicts");
  await applyWorkspaceAction(page);
  const { request, seat } = options;
  const initial = await workspaceOf(request, "Conflicts");
  await workspaceAction(page, "Split below", { menu: "pane-menu" });
  const literal = "line one\nline two; $(printf unexpected) 'quoted'";
  const environment = "literal environment\nsecond line";
  await enterProgram(page, {
    seat,
    argv: [
      "/bin/bash",
      "--noprofile",
      "--norc",
      "-c",
      'printf \'<%s>\\n\' "$1" "$WORKSPACE_LITERAL" "$PWD"; exec /bin/cat',
      "probe",
      literal,
    ],
    workDir: "/tmp",
    environment: { name: "WORKSPACE_LITERAL", value: environment },
  });
  const dialog = page.locator("#workspace-dialog");
  await dialog.getByRole("button", { name: "Add environment variable", exact: true }).click();
  await dialog.getByLabel("Variable name", { exact: true }).last().fill("WORKSPACE_LITERAL");
  await page.locator("#workspace-submit").click();
  await page.locator("#workspace-form-state").filter({ hasText: "must be present and unique" }).waitFor();
  await dialog.getByRole("button", { name: "Remove variable" }).last().click();
  observed.check(
    (await page.locator("#workspace-submit").isEnabled()) &&
      (await dialog.getByLabel("Seat name", { exact: true }).inputValue()) === seat &&
      (await dialog.getByLabel("Value", { exact: true }).inputValue()) === environment,
    "A local validation error keeps the program editable and ready to submit",
  );
  await request("workspaceEdit", {
    workspaceId: initial.id,
    expectedRevision: initial.revision,
    edit: { kind: "renameWorkspace", name: "Changed elsewhere" },
  });
  await page.locator("#workspace-submit").click();
  await page
    .locator("#workspace-form-state")
    .filter({ hasText: `Program ${seat} was started` })
    .waitFor();
  observed.check(
    (await page.locator("#workspace-form-state").textContent())?.includes("revision conflict") === true,
    "Stale layout reports a revision conflict",
  );
  observed.check(await page.locator("#workspace-submit").isDisabled(), "A stale action cannot be replayed");
  observed.check((await page.locator("[data-pane]").count()) === 1, "Conflict does not add a pane");
  return observed.failures;
}

async function exerciseRestoreAndWatch(options: {
  readonly control: Page;
  readonly phone: Page;
  readonly request: Gateway;
  readonly origin: string;
  invitation(): Promise<string>;
  readonly shell: string;
  readonly catSeat: string;
  readonly catPid: number | undefined;
}): Promise<readonly string[]> {
  const observed = new WorkspaceEvidence();
  const { control, phone, request, catSeat, catPid } = options;
  await workspaceAction(control, "Restore layout");
  await control.getByLabel("Saved layout", { exact: true }).selectOption("Paired");
  await applyWorkspaceAction(control);
  observed.check(
    (await workspaceOf(request, "Bench")).windows.length === 1,
    "Restore returns the saved window structure",
  );
  observed.check((await pidOf(request, catSeat)) === catPid, "Restore does not restart the program");
  const bench = await workspaceOf(request, "Bench");
  observed.failures.push(
    ...(await exerciseWatch({
      control,
      phone,
      bench,
      origin: options.origin,
      invitation: options.invitation,
      shell: options.shell,
      catSeat,
    })),
  );
  await control.reload();
  await Promise.all([
    workspacePane(control, options.shell).waitFor(),
    workspacePane(control, catSeat).waitFor(),
  ]);
  observed.check((await control.locator("[data-pane]").count()) === 2, "Reload restores both panes");
  return observed.failures;
}

async function exerciseStop(options: {
  readonly control: Page;
  readonly request: Gateway;
  readonly shell: string;
  readonly catSeat: string;
  readonly originalPid: number | undefined;
}): Promise<readonly string[]> {
  const observed = new WorkspaceEvidence();
  const { control, request, catSeat, originalPid } = options;
  await focusWorkspacePane(control, catSeat);
  await workspaceAction(control, "Stop program", { menu: "pane-menu" });
  observed.check(
    (await control.locator("#workspace-form-state").textContent())?.includes("every viewer") === true,
    "Stop explains its scope",
  );
  await applyWorkspaceAction(control);
  await workspacePane(control, catSeat).locator("[data-pane-state]").filter({ hasText: ENDED }).waitFor();
  await focusWorkspacePane(control, options.shell);
  const healthy = await typeMarker(control);
  await waitForPane(control, options.shell, { marker: healthy });
  await workspaceAction(control, "Delete workspace");
  await applyWorkspaceAction(control);
  observed.check((await control.locator("[data-pane]").count()) === 0, "Deleting workspace closes its views");
  await control.locator("#terminal-scroll .xterm").waitFor();
  observed.check(
    (await control.locator("#workspace-select").inputValue()) === "",
    "Deleting the open workspace returns to a single seat",
  );
  observed.check(
    (await pidOf(request, options.shell)) === originalPid,
    "Deleting workspace preserves the program",
  );
  return observed.failures;
}

export {
  exerciseControlLayout,
  exerciseLiteralConflict,
  exerciseRestoreAndWatch,
  exerciseStop,
  pidOf,
  programHistory,
  workspaceOf,
};
