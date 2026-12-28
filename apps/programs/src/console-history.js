import { decisionText, eventText, localTime } from "./console-inspector.js";
import { draw } from "./console-map.js";
import { button, byId, element, status } from "./console-view.js";

function waiting(run) {
  if (run.pending?.length && run.keyed?.some((s) => s.superseded > 0)) {
    const scope = run.keyed.find((s) => s.superseded > 0);
    return `Scope ${scope.scope} replaced ${scope.superseded} earlier keys. Waiting on ${run.pending.map((p) => p.port).join(" or ")}.`;
  }
  if (run.pending?.length) {
    return `Waiting for a reply on ${run.pending.map((input) => input.port).join(" or ")}.`;
  }
  if (run.mode === "service" && run.attached?.length) {
    return `This service stays open, waiting for the linked program on ${run.attached[0].port}.`;
  }
  if (run.attached?.length) {
    return `Waiting with ${run.attached.map((c) => `${c.port} (${c.state})`).join(", ")}. Open a linked run for progress.`;
  }
  return "The program is waiting for another event.";
}

function completion(run) {
  const last = run.events.find((e) => e.kind === "receipt" && e.outcome);
  let result = "The run ended without a recorded result.";
  if (run.disposition) {
    result = `The run ended with ${run.disposition}.`;
  }
  if (run.disposition === "success") {
    result = "The run succeeded.";
  }
  if (run.disposition === "failure") {
    result = "The run failed.";
  }
  if (run.disposition === "invalidated") {
    result = "The run was invalidated. Its result is no longer reliable.";
  }
  if (last) {
    result += ` Last result shown: ${last.action ?? "the request"} returned ${last.outcome}.`;
  }
  return result;
}
function activity(run) {
  const action = run.action ?? "the request";
  const event = run.event ?? "the next event";
  switch (run.phase) {
    case "closed":
      return completion(run);
    case "choosing":
      return decisionText(run.choice ?? {});
    case "committed":
      return `The program prepared ${action} for delivery.`;
    case "sent":
      return `The program sent ${action} and is waiting for a result.`;
    case "queued":
      return "The run is in the queue to start.";
    case "starting":
      return "The program is starting.";
    case "waiting":
      return waiting(run);
    case "answered":
      return `The program received ${event} and can now respond.`;
    case "pending":
      return `The program is ready to process ${event}.`;
    default:
      return `The reported run state is ${run.phase}.`;
  }
}

function guidance(run) {
  if (run.phase === "waiting" && run.keyed?.length > 0) {
    const shared = run.nodes.filter((n) => n.kind === "service").map((n) => n.id);
    if (shared.length > 0) {
      return `Service clients: ${shared.join(", ")}. Select a service to inspect its actions and possible results.`;
    }
  }
  if (run.phase === "sent") {
    return "Sending a request does not confirm completion. Check for a result before repeating it.";
  }
  if (run.phase === "choosing" && run.choice) {
    return `Decision: ${run.choice.decision}.`;
  }
  if (run.attached?.length && run.phase === "closed") {
    return `Linked work: ${run.attached.map((c) => `${c.port} ${c.state}`).join(", ")}.`;
  }
  if (run.cleanup && run.cleanup !== "proven") {
    return `Cleanup: ${run.cleanup}.`;
  }
  return "";
}

function explain(run, event) {
  const summary = byId("explain");
  const note = byId("safety");
  if (event) {
    summary.textContent = `${eventText(event)}.`;
    note.textContent = `Viewing entry #${event.seq} at ${localTime(event.at)}. Return to live to act on the current run.`;
    return;
  }
  summary.textContent = activity(run);
  note.textContent = guidance(run);
}

export function historyView(run, older, inspect, onCursor) {
  const { events, more } = run;
  const timeline = byId("events");
  const slider = byId("time");
  timeline.replaceChildren();
  slider.max = String(Math.max(0, events.length - 1));
  slider.disabled = events.length === 0;
  function select(event) {
    let seq = null;
    let index = 0;
    let caption = "Live";
    if (event) {
      ({ seq } = event);
      index = events.indexOf(event);
      caption = `#${seq} · ${localTime(event.at)}`;
    }
    slider.value = String(events.length - index - 1);
    byId("cursor").textContent = caption;
    byId("back").disabled = index >= events.length - 1;
    byId("forward").disabled = index === 0;
    byId("back").onclick = () => select(events[index + 1]);
    byId("forward").onclick = () => select(events[index - 1]);
    for (const row of timeline.children) {
      row.setAttribute("aria-current", String(row.dataset.seq === String(seq)));
    }
    explain(run, event);
    draw(run, seq, inspect);
    onCursor(seq);
    if (event) {
      inspect(event);
    }
  }
  for (const event of events) {
    const row = button("", () => select(event));
    row.dataset.seq = event.seq;
    row.append(
      element("code", `#${event.seq}`),
      element("span", eventText(event)),

      status(event.outcome ?? event.disposition ?? event.phase ?? "Unknown"),
    );
    timeline.append(row);
  }
  if (events.length === 0) {
    timeline.textContent = "No events recorded on this page.";
  }
  byId("older").disabled = !more;
  byId("older").onclick = () => older(events.at(-1).seq);
  slider.oninput = () => select(events.at(-1 - Number(slider.value)));
  return select;
}
