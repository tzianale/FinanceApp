/** Labels and lamp colours for the price feed's connection state. */
const STATUS = {
  live: { label: "Live", lamp: "lamp-live" },
  demo: { label: "Demo data", lamp: "lamp-demo" },
  connecting: { label: "Connecting", lamp: "lamp-off" },
  offline: { label: "Offline, retrying", lamp: "lamp-amber" },
  "no-gateway": { label: "TWS not running", lamp: "lamp-amber" },
  "client-id-in-use": { label: "Client ID in use", lamp: "lamp-red" },
};

function paintStatus(el, state) {
  const s = STATUS[state] ?? STATUS.connecting;
  el.className = "status self-center";
  const lamp = document.createElement("span");
  lamp.className = `lamp ${s.lamp}`;
  lamp.setAttribute("aria-hidden", "true");
  const label = document.createElement("span");
  label.className = "max-lg:sr-only";
  label.textContent = s.label;
  el.replaceChildren(lamp, label);
  el.title = s.label;
}
