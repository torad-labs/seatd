import type { JsonValue } from "@seatd/protocol/json-value.types";
import type { ConfigFailure as Failure } from "@seatd/protocol/pipe-actions.types";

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

function strongerFailure(before: Failure, after: Failure): boolean {
  return PRIORITY[after.kind] > PRIORITY[before.kind];
}

export type { Ticket };
export { configKey, strongerFailure, ticketsAfter };
