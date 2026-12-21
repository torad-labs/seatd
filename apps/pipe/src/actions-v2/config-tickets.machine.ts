import type { JsonValue } from "@seatd/protocol/json-value.types";
import type { ActionReceipt, ConfigFailure as Failure, PipeAction } from "@seatd/protocol/pipe-actions.types";

type Setting = "model" | "effort" | "mode" | "mcp";
interface Ticket {
  readonly number: number;
  readonly key: Setting;
  readonly desired: JsonValue;
  readonly status: "pending" | "applied" | Failure;
}
type Change =
  | { readonly number: number; readonly status: "applied" | Failure }
  | { readonly number: number; readonly key: Setting; readonly desired: JsonValue };

const PRIORITY = { refused: 3, launchFailed: 2, closedBeforeAnswer: 1 };
function configKey(kind: string): Setting | undefined {
  switch (kind) {
    case "set_model":
      return "model";
    case "set_effort":
      return "effort";
    case "set_mode":
      return "mode";
    case "set_mcp":
      return "mcp";
    default:
      return undefined;
  }
}
function ticketsAfter(tickets: readonly Ticket[], change: Change): readonly Ticket[] {
  if ("key" in change) {
    if (change.number <= (tickets.at(-1)?.number ?? 0)) {
      return tickets;
    }
    return [...tickets, { ...change, status: "pending" }];
  }
  const prior = tickets.find((ticket) => ticket.number === change.number);
  if (prior === undefined || prior.status === "applied") {
    return tickets;
  }
  if (
    prior.status !== "pending" &&
    (change.status === "applied" || !strongerFailure(prior.status, change.status))
  ) {
    return tickets;
  }
  return tickets.map((ticket) => {
    if (ticket === prior) {
      return { ...ticket, status: change.status };
    }
    return ticket;
  });
}

// Admission numbers are monotone and duplicate sender/id submissions attach to
// that same row. Applied is selected by ticket order, never callback order.
function configuration(
  rows: readonly {
    readonly action: PipeAction;
    readonly receipt: ActionReceipt;
    readonly admission: number;
  }[],
  key: Setting,
): { desired?: Ticket; applied?: Ticket } {
  let tickets: readonly Ticket[] = [];
  for (const { action, receipt, admission } of rows.filter(
    (row) =>
      configKey(row.action.kind) === key &&
      (row.receipt.outcome !== "refused" || row.receipt.reason === "driver_refused"),
  )) {
    tickets = ticketsAfter(tickets, { number: admission, key, desired: action.payload });
    if (receipt.outcome === "applied") {
      tickets = ticketsAfter(tickets, { number: admission, status: "applied" });
    }
    if (receipt.outcome === "refused") {
      tickets = ticketsAfter(tickets, {
        number: admission,
        status: receipt.failure ?? { kind: "refused", words: receipt.detail ?? "" },
      });
    }
  }
  const desired = tickets.at(-1);
  const applied = tickets.findLast((ticket) => ticket.status === "applied");
  return { ...(desired !== undefined && { desired }), ...(applied !== undefined && { applied }) };
}

function strongerFailure(before: Failure, after: Failure): boolean {
  return PRIORITY[after.kind] > PRIORITY[before.kind];
}

export type { Ticket };
export { configKey, configuration, strongerFailure, ticketsAfter };
