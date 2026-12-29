import { button, byId, element, fields } from "./console-view.js";

const dialog = document.querySelector("dialog");
const area = byId("choice");
let changing = false;
let ticket;
function isActing() {
  return changing || dialog.open;
}
/** An open reply form stays while its run changes, with what the person typed in it. */
function isReplying() {
  return area.querySelector("textarea") !== null;
}
function clearActions() {
  ticket = null;
  area.replaceChildren();
  byId("actions").replaceChildren();
}
async function confirmAction(label, body) {
  byId("confirm").textContent = label;
  byId("target").textContent =
    `Run: ${body.id}. This changes running work.\n${JSON.stringify(body, null, 2)}`;
  byId("accept").textContent = label;
  dialog.returnValue = "";
  dialog.showModal();
  await new Promise((resolve) => {
    dialog.onclose = resolve;
  });
  return dialog.returnValue === "yes";
}
async function change(session, label, body) {
  if (isActing() || !(await confirmAction(label, body)) || ticket !== session) {
    return;
  }
  changing = true;
  const notice = byId("notice");
  notice.textContent = "Sending…";
  try {
    const result = await session.request("/action", body);
    if (ticket === session) {
      area.replaceChildren();
      notice.textContent = "Request accepted. Check the recorded state below.";
      if (result.messageId) {
        notice.textContent = `Message ${result.messageId}: ${result.state}. This is not an application receipt.`;
      }
    }
  } catch (error) {
    if (ticket === session) {
      notice.textContent = `${error.message} Check history before trying again.`;
    }
  } finally {
    changing = false;
    await session.refresh();
  }
}
function choices(session, reply) {
  const { run, decision, checkpoint, revision, context, options } = reply;
  if (run !== session.id || revision !== session.revision) {
    throw new Error("Decision changed. Refresh for current choices.");
  }
  area.replaceChildren(fields({ decision, checkpoint, context }));
  for (const option of options) {
    const selection = { run, decision, checkpoint, revision, option };
    area.append(
      button(`Choose ${option}`, () =>
        change(session, `Choose ${option}`, { action: "select", id: run, selection }),
      ),
    );
  }
}
function entry(session, label, target) {
  const form = element("label", label);
  const text = element("textarea", "");
  let hint = "Message to seat";
  if (target.action === "resolve") {
    hint = "Callback fields as a JSON object";
  }
  text.placeholder = hint;
  text.setAttribute("aria-label", label);
  const warning = element("small", "");
  const send = button(label, () => {
    if (!text.value.trim()) {
      warning.textContent = hint;
      return;
    }
    const body = { id: session.id, ...target };
    if (target.action === "resolve") {
      try {
        body.payload = JSON.parse(text.value);
      } catch (error) {
        warning.textContent = error.message;
        return;
      }
      if (!body.payload || typeof body.payload !== "object" || Array.isArray(body.payload)) {
        warning.textContent = hint;
        return;
      }
    } else {
      body.text = text.value;
    }
    warning.textContent = "";
    void change(session, label, body);
  });
  form.append(text, warning);
  area.append(form, send);
}
function targets(session, { callbacks, seats }) {
  area.replaceChildren();
  for (const { port, epoch, occurrence, deadline } of callbacks) {
    entry(
      session,
      `Resolve ${port} · epoch ${epoch}, #${occurrence}, due ${new Date(deadline).toLocaleString()}`,
      { action: "resolve", port, epoch, occurrence },
    );
  }
  for (const { name, episode } of seats) {
    entry(session, `Send to ${name}`, { action: "send", name, episode });
  }
  if (!area.childElementCount) {
    area.textContent = "No active callback or verified terminal seat for this run.";
  }
}
async function load(session, action, show) {
  area.textContent = "Reading available inputs…";
  try {
    const reply = await session.request("/action", { action, id: session.id });
    if (ticket === session) {
      show(session, reply);
    }
  } catch (error) {
    if (ticket === session) {
      area.textContent = error.message;
    }
  }
}
function controls({ id, phase, revision, hasJournal }, request, refresh) {
  if (isReplying()) {
    ticket.revision = revision;
  } else {
    clearActions();
    ticket = { id, revision, request, refresh };
  }
  const session = ticket;
  const actions = byId("actions");
  actions.replaceChildren();
  if (phase === "choosing") {
    actions.append(button("View choices", () => load(session, "menu", choices)));
  }
  if (hasJournal && phase !== "closed") {
    const stop = button("Stop run", () => change(session, "Stop run", { action: "cancel", id }));
    stop.id = "stop";
    actions.append(
      button("Callbacks & seats", () => load(session, "targets", targets)),
      stop,
    );
  }
}

export { clearActions, controls, isActing, isReplying };
