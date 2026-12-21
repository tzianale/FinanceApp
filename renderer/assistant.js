// The assistant page. The conversation lives in the main process; this page
// draws its transcript and streams the answer being written.

const els = {
  modelName: document.getElementById("model-name"),
  newChat: document.getElementById("new-chat"),
  setup: document.getElementById("setup"),
  log: document.getElementById("log"),
  suggestions: document.getElementById("suggestions"),
  composer: document.getElementById("composer"),
  question: document.getElementById("question"),
  send: document.getElementById("send"),
  stop: document.getElementById("stop"),
};

let busy = false;
let trading = null; // order proposals, for the tickets under answers
const actions = ticketActions(() => trading);
let current = null; // { reply, node } of the answer being streamed
let pendingFrame = 0;

function userNode(text) {
  const p = document.createElement("p");
  p.className = "chat-user";
  p.textContent = text;
  return p;
}

/** One answer: the steps Claude took, then the text. */
function replyNode() {
  const article = document.createElement("article");
  article.className = "flex flex-col gap-2";
  const label = document.createElement("p");
  label.className = "chat-step text-granite-900";
  const lamp = document.createElement("span");
  lamp.className = "lamp lamp-off";
  lamp.setAttribute("aria-hidden", "true");
  const name = document.createElement("span");
  name.textContent = "Claude";
  label.append(lamp, name);
  const steps = document.createElement("ul");
  steps.className = "flex flex-col gap-1";
  steps.setAttribute("aria-label", "Steps");
  const body = document.createElement("div");
  body.className = "md";
  const note = document.createElement("p");
  note.className = "hidden text-sm";
  const tickets = document.createElement("div");
  tickets.className = "flex flex-col gap-3 pt-1";
  article.append(label, steps, body, note, tickets);
  return article;
}

/** Tickets for the orders this answer proposed, drawn from the app's own data. */
function fillTickets(container, ids = []) {
  container.dataset.proposals = ids.join(",");
  const list = ids.map((id) => trading?.proposals.find((p) => p.id === id)).filter(Boolean);
  container.replaceChildren(...list.map((p) => ticketCard(p, actions)));
}

function fillReply(node, reply, live) {
  const [label, steps, body, note, tickets] = node.children;
  fillTickets(tickets, reply.proposals);
  label.firstChild.className = `lamp ${live ? "lamp-live" : "lamp-off"}`;
  steps.replaceChildren(
    ...reply.tools.map((t) => {
      const li = document.createElement("li");
      li.className = "chat-step font-medium normal-case tracking-normal";
      li.textContent = live ? `${t}…` : t;
      return li;
    })
  );
  body.replaceChildren(renderMarkdown(reply.text));
  if (live && !reply.text) {
    const waiting = document.createElement("p");
    waiting.className = "text-granite-600";
    waiting.textContent = reply.tools.length ? "Reading the results…" : "Thinking…";
    body.replaceChildren(waiting);
  }
  note.classList.toggle("hidden", !reply.error && !reply.stopped);
  note.className = `${reply.error || reply.stopped ? "" : "hidden "}text-sm ${reply.error ? "text-red-700" : "text-granite-600"}`;
  note.textContent = reply.error ?? (reply.stopped ? "Stopped." : "");
}

function setBusy(value) {
  busy = value;
  els.send.classList.toggle("hidden", value);
  els.stop.classList.toggle("hidden", !value);
  els.log.setAttribute("aria-busy", String(value));
  els.newChat.disabled = value;
}

function renderState(state) {
  const model = state.models.find((m) => m.id === state.model);
  els.modelName.textContent = state.configured ? model?.label ?? state.model : "";
  els.setup.classList.toggle("hidden", state.configured);
  els.composer.classList.toggle("hidden", !state.configured);
  els.newChat.classList.toggle("hidden", !state.configured || state.transcript.length === 0);
  els.suggestions.classList.toggle("hidden", !state.configured || state.transcript.length > 0);
  els.log.replaceChildren();
  current = null;
  state.transcript.forEach((entry, i) => {
    if (entry.role === "user") {
      els.log.append(userNode(entry.text));
      return;
    }
    const node = replyNode();
    const live = state.busy && i === state.transcript.length - 1;
    fillReply(node, entry, live);
    els.log.append(node);
    if (live) current = { reply: entry, node };
  });
  setBusy(state.busy);
  if (state.configured) els.question.focus();
}

function scrollToEnd() {
  window.scrollTo({ top: document.body.scrollHeight });
}

async function ask(text) {
  const question = text.trim();
  if (!question || busy) return;
  els.question.value = "";
  growQuestion();
  els.suggestions.classList.add("hidden");
  els.newChat.classList.remove("hidden");
  const result = await window.api.assistant.ask(question);
  if (!result.ok) {
    els.question.value = question;
    const error = document.createElement("p");
    error.className = "text-sm text-red-700";
    error.setAttribute("role", "alert");
    error.textContent = result.error;
    els.log.append(error);
    return;
  }
  els.log.append(userNode(question));
  const node = replyNode();
  current = { reply: { text: "", tools: [] }, node };
  fillReply(node, current.reply, true);
  els.log.append(node);
  setBusy(true);
  scrollToEnd();
}

window.api.assistant.onEvent((event) => {
  if (!current) return;
  current.reply = event.reply;
  const finished = event.type === "done" || event.type === "error";
  if (finished) setBusy(false);
  // Redraw at most once a frame while text streams in.
  cancelAnimationFrame(pendingFrame);
  pendingFrame = requestAnimationFrame(() => {
    if (!current) return;
    const nearEnd = window.innerHeight + window.scrollY >= document.body.scrollHeight - 80;
    fillReply(current.node, current.reply, !finished);
    if (nearEnd) scrollToEnd();
    if (finished) {
      current = null;
      els.question.focus();
    }
  });
});

function growQuestion() {
  els.question.style.height = "auto";
  els.question.style.height = `${els.question.scrollHeight}px`;
}

els.question.addEventListener("input", growQuestion);
els.question.addEventListener("keydown", (event) => {
  // Enter sends; Shift+Enter starts a new line.
  if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
    event.preventDefault();
    ask(els.question.value);
  }
});
els.composer.addEventListener("submit", (event) => {
  event.preventDefault();
  ask(els.question.value);
});
els.stop.addEventListener("click", () => window.api.assistant.stop());
els.newChat.addEventListener("click", async () => renderState(await window.api.assistant.reset()));
for (const button of document.querySelectorAll(".suggestion")) {
  button.addEventListener("click", () => ask(button.textContent));
}

window.api.trading.onUpdate((state) => {
  trading = state;
  for (const container of document.querySelectorAll("[data-proposals]")) {
    fillTickets(container, container.dataset.proposals ? container.dataset.proposals.split(",") : []);
  }
});
window.api.trading.get().then((state) => {
  trading = state;
  return window.api.assistant.state();
}).then(renderState);
const statusEl = document.getElementById("status");
window.api.onStatus((s) => paintStatus(statusEl, s));
window.api.getState().then(({ status }) => paintStatus(statusEl, status));
