/** Labels and colours for the price feed's connection state. */
const STATUS = {
  live: { label: "Live", pill: "bg-emerald-100 text-emerald-800", dot: "bg-emerald-500" },
  demo: { label: "Demo data", pill: "bg-violet-100 text-violet-800", dot: "bg-violet-500" },
  connecting: { label: "Connecting", pill: "bg-slate-100 text-slate-600", dot: "bg-slate-400" },
  offline: { label: "Offline, retrying", pill: "bg-amber-100 text-amber-900", dot: "bg-amber-500" },
  "no-key": { label: "No API key", pill: "bg-amber-100 text-amber-900", dot: "bg-amber-500" },
  "auth-error": { label: "Key rejected", pill: "bg-red-100 text-red-800", dot: "bg-red-500" },
  "no-gateway": { label: "TWS not running", pill: "bg-amber-100 text-amber-900", dot: "bg-amber-500" },
  "client-id-in-use": { label: "Client ID in use", pill: "bg-red-100 text-red-800", dot: "bg-red-500" },
};

function paintStatus(el, state) {
  const s = STATUS[state] ?? STATUS.connecting;
  el.className = `pill ${s.pill}`;
  const dot = document.createElement("span");
  dot.className = `dot ${s.dot}`;
  el.replaceChildren(dot, s.label);
}
