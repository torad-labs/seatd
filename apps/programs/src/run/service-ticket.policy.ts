import type { ProgramPlan, Ticket } from "@seatd/program/reactions";
import { validOutput } from "@seatd/program/schema";
import { resolveCapabilityAction } from "./cluster-order.policy.ts";
import type { CapabilityLive } from "./lifetime.types.ts";
import type { Admission } from "./reactions.types.ts";

/** Pin the actual issued tickets alongside the launch, before its first effect. */
function admittedServices(
  plan: ProgramPlan,
  lives: Readonly<Record<string, CapabilityLive>>,
): Pick<Admission, "serviceTickets" | "hasDottedServices"> {
  const serviceTickets: Record<string, Ticket> = {};
  for (const member of plan.caps ?? []) {
    if (member.kind === "service" && member.serviceId !== undefined) {
      const live = lives[member.id];
      if (live?.kind !== "service" || live.serviceId !== member.serviceId) {
        throw new Error("Missing bound service ticket");
      }
      serviceTickets[member.id] = {
        id: live.ticketId,
        provider: member.serviceId,
        revision: member.snapshot ?? member.revision,
        client: member.namespace ?? member.id,
      };
    }
  }
  if (Object.keys(serviceTickets).length === 0) {
    return {};
  }
  const hasDottedServices = Object.keys(serviceTickets).some((id) => id.includes("."));
  return { serviceTickets, ...(hasDottedServices && { hasDottedServices }) };
}

function verifyServices({ plan, serviceTickets }: Admission): void {
  for (const member of plan.caps ?? []) {
    if (member.kind === "service" && member.serviceId !== undefined) {
      const ticket = serviceTickets?.[member.id];
      if (
        !ticket?.id.trim() ||
        ticket.provider !== member.serviceId ||
        ticket.revision !== (member.snapshot ?? member.revision) ||
        ticket.client !== (member.namespace ?? member.id)
      ) {
        throw new Error("Invalid admitted service ticket");
      }
    }
  }
}

function verifyTicket({ ticket, plan }: Admission): void {
  if (ticket === undefined) {
    return;
  }
  const schema = { id: "string", provider: "string", revision: "string", client: "string" } as const;
  const hasEndpoint =
    plan.endpoint !== undefined ||
    (plan.caps?.length ?? 0) > 0 ||
    (plan.objective.extension?.ports.length ?? 0) > 0;
  const parts = [ticket.id, ticket.provider, ticket.revision, ticket.client];
  if (
    !(hasEndpoint && validOutput(schema, ticket)) ||
    Object.keys(ticket).length !== Object.keys(schema).length ||
    parts.some((name) => !name.trim() || name.includes("\0"))
  ) {
    throw new Error("Invalid service ticket");
  }
}

function ticketFor(admission: Admission, action: string): Ticket | undefined {
  if (admission.plan.objective.contract?.effects[action]?.caller === true) {
    return;
  }
  const routedCap = resolveCapabilityAction(admission.plan.caps ?? [], action)?.capability;
  let { ticket } = admission;
  if (
    routedCap?.kind === "service" &&
    admission.serviceTickets &&
    (admission.hasDottedServices || !routedCap.id.includes("."))
  ) {
    ticket = admission.serviceTickets[routedCap.id] ?? ticket;
  }
  return ticket;
}

export { admittedServices, ticketFor, verifyServices, verifyTicket };
