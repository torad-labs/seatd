import { draw } from "./console-map.js";
import { button, byId, element, status } from "./console-view.js";

function waiting(run) {
  const { pending, attached, event } = run;
  if (pending?.length > 0) {
    return `Waiting for input on ${pending.map((p) => p.port).join(", ")}.`;
  }
  if (attached?.length > 0) {
    return `Waiting with ${attached.length} linked child programs. See their recorded states below.`;
  }
  return `Waiting after ${event ?? "an unrecorded event"}. The next input is unknown.`;
}
function activity(run) {
  const { phase, disposition, choice, action, event } = run;
  if (phase === "closed") {
    return `Closed with ${disposition ?? "no recorded disposition"}.`;
  }
  if (phase === "choosing") {
    return `Waiting for ${choice?.role ?? "an authorized participant"} to answer ${choice?.decision ?? "a decision"}.`;
  }
  if (phase === "sent" || phase === "committed") {
    return `The run recorded ${action ?? "a request"} as ${phase}. A matching result is not yet shown.`;
  }
  if (phase === "queued") {
    return "Queued. No journal activity is implied.";
  }
  if (phase === "starting") {
    return "Starting. No bound journal is available yet.";
  }
  if (phase === "waiting") {
    return waiting(run);
  }
  return `Phase: ${phase}. Last recorded event: ${event ?? "unknown"}.`;
}
function explain(run, event) {
  let message = activity(run);
  let ownership = `Owner: ${run.owner ?? "not recorded here"}`;
  if (event) {
    message = `At #${event.seq}, ${event.kind} left the run ${event.phase ?? "in an unknown phase"}.`;
    ownership = `Decision role: ${event.role ?? "not recorded here"}`;
    if (event.rule) {
      message += ` Rule: ${event.rule}.`;
    }
    if (event.action) {
      message += ` Action: ${event.action}.`;
    }
    if (event.outcome) {
      message += ` Recorded outcome: ${event.outcome}.`;
    } else if (event.operation) {
      message += " No outcome on this entry.";
    }
  } else if (run.cleanup) {
    message += ` Cleanup: ${run.cleanup}.`;
  }
  byId("explain").textContent = message;
  byId("safety").textContent = `${ownership}. Safe to repeat: not established.`;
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
      caption = `#${seq} / ${event.kind}`;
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
      element("span", [event.kind, event.action ?? event.event].filter(Boolean).join(" / ")),
      element("em", "→"),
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
