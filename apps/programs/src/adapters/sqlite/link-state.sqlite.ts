import type { ChildResult } from "../../run/child-result.types.ts";
import type { Reservation } from "./link-escrow.sqlite.ts";

type Final = "returned" | "cancelled" | "failed";
type State = "attached" | "prepared" | "ready" | "fenced" | "activated" | "running" | Final;

interface Authority {
  state: State;
  owner: string;
  epoch: number;
}

interface Link extends Reservation, Authority {
  readonly continuation?: true;
  readonly result?: ChildResult;
  readonly serviceEpoch?: number;
  id: string;
  port: string;
  trigger: string;
  child: string;
  digest: string;
}

function isOpenLinkState(state: State): boolean {
  return state !== "returned" && state !== "failed" && state !== "cancelled";
}

const open = "state NOT IN ('returned','failed','cancelled')";
const schema = `
  CREATE TABLE IF NOT EXISTS extension_attempts(
    id TEXT NOT NULL REFERENCES reaction_runs(run), fingerprint TEXT NOT NULL,
    accepted INTEGER NOT NULL, PRIMARY KEY(id,fingerprint));
  CREATE TABLE IF NOT EXISTS extension_attempt_epochs(
    id TEXT NOT NULL REFERENCES reaction_runs(run), fingerprint TEXT NOT NULL,
    service_epoch INTEGER NOT NULL, PRIMARY KEY(id,fingerprint));
  CREATE TABLE IF NOT EXISTS extension_links(
    id TEXT NOT NULL REFERENCES reaction_runs(run), port TEXT NOT NULL,
    child TEXT NOT NULL UNIQUE, pin TEXT NOT NULL,
    owner TEXT NOT NULL, epoch INTEGER NOT NULL, state TEXT NOT NULL, PRIMARY KEY(id,port));
  CREATE INDEX IF NOT EXISTS extension_pending ON extension_links(state) WHERE ${open};
  CREATE TABLE IF NOT EXISTS extension_history(
    child TEXT NOT NULL REFERENCES extension_links(child), state TEXT NOT NULL,
    owner TEXT NOT NULL, epoch INTEGER NOT NULL, PRIMARY KEY(child,state));
  CREATE TRIGGER IF NOT EXISTS extension_receipt AFTER UPDATE OF state ON extension_links
    BEGIN
      INSERT INTO extension_history VALUES(NEW.child,NEW.state,NEW.owner,NEW.epoch);
    END;`;

interface Request {
  action: string;
  trigger: string;
  epoch?: number;
}

interface Step extends Authority {
  from: State;
  actor: string;
  expected: number;
}

// The sole receiver is the local scheduler. After prepare even the incumbent
// cannot start the child. The barrier advances the epoch before activation.
function step(link: Link, action: string): Step {
  const { successor, owner, epoch } = link;
  if (action === "trigger") {
    let from: State = "attached";
    if (epoch === 2) {
      from = "activated";
    }
    return { from, actor: owner, expected: epoch, state: "running", owner, epoch };
  }
  if (successor === undefined || successor === "host") {
    throw new Error("No successor declared for this attachment");
  }
  const initial = { owner: "host", expected: 1, epoch: 1 };
  switch (action) {
    case "prepare":
      return { ...initial, from: "attached", actor: "host", state: "prepared" };
    case "ready":
      return { ...initial, from: "prepared", actor: successor, state: "ready" };
    case "barrier":
      return { ...initial, from: "ready", actor: "host", epoch: 2, state: "fenced" };
    case "activate":
      return {
        from: "fenced",
        actor: successor,
        expected: 2,
        state: "activated",
        owner: successor,
        epoch: 2,
      };
    default:
      throw new Error("Unknown attachment command");
  }
}

function authorize(link: Link, request: Request, actor: string): Step {
  const next = step(link, request.action);
  if (actor !== next.actor || request.epoch !== next.expected || request.trigger !== link.trigger) {
    throw new Error("Conflicting attachment trigger, owner or epoch");
  }
  return next;
}

interface Row extends Authority {
  pin: string;
}

function decode({ pin, state, owner, epoch }: Row): Link {
  return { ...JSON.parse(pin), state, owner, epoch };
}

function finalLinkState(status: ChildResult["status"]): Final {
  if (status === "success") {
    return "returned";
  }
  if (status === "cancelled") {
    return "cancelled";
  }
  return "failed";
}

export { authorize, decode, type Final, finalLinkState, isOpenLinkState, type Link, open, type Row, schema };
