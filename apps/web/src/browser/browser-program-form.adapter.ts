import type { JsonObject } from "@seatd/protocol/json-value.types";
import { readListResult, type SeatRow } from "@seatd/protocol/verb-results-roster";
import { failureText } from "./browser-labels.policy.ts";
import type { BrowserSessionLifecycle } from "./browser-session-lifecycle.service.ts";
import type { BrowserWire } from "./browser-wire.adapter.ts";

function formText(fields: FormData, name: string): string {
  const value = fields.get(name);
  if (typeof value === "string") {
    return value;
  }
  return "";
}

function programField(
  label: string,
  options: { readonly name: string; readonly value?: string; readonly isMultiline?: boolean },
): HTMLLabelElement {
  const row = document.createElement("label");
  row.append(label);
  let input: HTMLInputElement | HTMLTextAreaElement = document.createElement("input");
  if (options.isMultiline === true) {
    input = document.createElement("textarea");
  }
  input.name = options.name;
  input.value = options.value ?? "";
  input.spellcheck = false;
  input.autocapitalize = "none";
  row.append(input);
  return row;
}

function appendArgument(list: HTMLElement): void {
  const row = document.createElement("div");
  row.dataset.argumentRow = "";
  row.append(programField("Argument", { name: "argument", isMultiline: true }));
  const remove = document.createElement("button");
  remove.type = "button";
  remove.textContent = "Remove argument";
  remove.addEventListener("click", () => row.remove());
  row.append(remove);
  list.append(row);
}

function appendVariable(list: HTMLElement): void {
  const row = document.createElement("div");
  row.dataset.environmentRow = "";
  row.append(
    programField("Variable name", { name: "variable-name" }),
    programField("Value", { name: "variable-value", isMultiline: true }),
  );
  const remove = document.createElement("button");
  remove.type = "button";
  remove.textContent = "Remove variable";
  remove.addEventListener("click", () => row.remove());
  row.append(remove);
  list.append(row);
}

function appendCollection(parent: HTMLElement, label: string, appendRow: (list: HTMLElement) => void): void {
  const list = document.createElement("div");
  const add = document.createElement("button");
  add.type = "button";
  add.textContent = label;
  add.addEventListener("click", () => appendRow(list));
  parent.append(list, add);
}

function appendProgramFields(
  parent: HTMLElement,
  options: { readonly seats: readonly string[]; readonly selected: string | undefined },
): void {
  const source = document.createElement("select");
  source.name = "source";
  source.setAttribute("aria-label", "Program source");
  source.add(new Option("Existing seat", "existing"));
  source.add(new Option("New program", "new"));
  const existing = document.createElement("select");
  existing.name = "existing-seat";
  existing.setAttribute("aria-label", "Existing seat");
  for (const seat of options.seats) {
    existing.add(new Option(seat, seat));
  }
  existing.value = options.selected ?? options.seats[0] ?? "";
  const program = document.createElement("fieldset");
  program.hidden = true;
  program.append(
    programField("Seat name", { name: "program-seat" }),
    programField("Program", { name: "program-executable" }),
    programField("Working directory", { name: "program-cwd" }),
  );
  const note = document.createElement("p");
  note.textContent =
    "Each argument is passed exactly as entered, including line breaks. The program and its launch settings are saved with this seat.";
  program.append(note);
  appendCollection(program, "Add argument", appendArgument);
  appendCollection(program, "Add environment variable", appendVariable);
  source.addEventListener("change", () => {
    existing.hidden = source.value === "new";
    program.hidden = source.value !== "new";
  });
  parent.append(source, existing, program);
}

function readProgramLaunch(fields: FormData): JsonObject | undefined {
  if (formText(fields, "source") !== "new") {
    return undefined;
  }
  const seat = formText(fields, "program-seat");
  const executable = formText(fields, "program-executable");
  const workDir = formText(fields, "program-cwd");
  if (seat.length === 0 || executable.length === 0 || workDir.length === 0) {
    throw new Error("Enter a seat name, program and absolute working directory.");
  }
  const args = fields.getAll("argument").map(String);
  const launch: JsonObject = { seat, argv: [executable, ...args], workDir };
  const names = fields.getAll("variable-name").map(String);
  const values = fields.getAll("variable-value").map(String);
  if (names.length > 0) {
    if (names.some((name) => name.length === 0) || new Set(names).size !== names.length) {
      throw new Error("Environment variable names must be present and unique.");
    }
    return {
      ...launch,
      env: Object.fromEntries(names.map((name, position) => [name, values[position] ?? ""])),
    };
  }
  return launch;
}

interface LaunchLookup {
  readonly state: HTMLElement;
  readonly submit: HTMLButtonElement;
  readonly catalog: BrowserWire;
  readonly lifecycle: BrowserSessionLifecycle;
  isCurrent(): boolean;
  onSeat(seat: string): void;
}

function liveTerminal(rows: readonly SeatRow[], seat: string): SeatRow | undefined {
  return rows.find((row) => !(row.hasExited || row.isPipe) && (row.seat === seat || row.launchedAs === seat));
}

function sameProgram(expected: SeatRow, row: SeatRow): boolean {
  return expected.id === row.id && expected.pid === row.pid && expected.seat === row.seat;
}

// The layout and launch have separate acknowledgements. Inspect the roster without repeating either write.
function offerLaunchLookup(seat: string, options: LaunchLookup): void {
  const check = document.createElement("button");
  check.type = "button";
  check.textContent = "Check Seats";
  const note = document.createElement("span");
  const open = document.createElement("button");
  open.type = "button";
  open.hidden = true;
  options.state.append(" ", check, " ", note, open);
  const inspect = async (expected?: SeatRow): Promise<void> => {
    check.disabled = true;
    options.submit.disabled = true;
    open.hidden = true;
    try {
      const result = readListResult(await options.catalog.call("list"));
      if (!options.isCurrent()) {
        return;
      }
      if (!result.ok) {
        note.textContent = "The list was incomplete. Check again.";
        return;
      }
      const row = liveTerminal(result.value.seats, seat);
      if (row === undefined) {
        note.textContent = "No running terminal found. Check again or edit the launch before resubmitting.";
        options.submit.textContent = "Retry launch";
        options.submit.disabled = false;
        return;
      }
      if (expected !== undefined && sameProgram(expected, row)) {
        options.onSeat(row.seat);
        return;
      }
      let prefix = "Found";
      if (expected !== undefined) {
        prefix = "The program changed. Review";
      }
      note.textContent = `${prefix} ${row.seat} (PID ${row.pid}) in ${row.workDir ?? "an unknown folder"}. `;
      open.textContent = `Open ${row.seat}`;
      open.onclick = (): void => options.lifecycle.run(() => inspect(row));
      open.hidden = false;
    } catch (error) {
      note.textContent = failureText(error);
    } finally {
      check.disabled = false;
    }
  };
  check.addEventListener("click", () => options.lifecycle.run(() => inspect()));
}

export { appendProgramFields, formText, offerLaunchLookup, programField, readProgramLaunch };
