/**
 * Symbol search for the add-stock box: a combobox that asks IBKR for matching
 * stocks while you type. Arrow keys move through the list, Enter adds,
 * Escape closes. Typing an exact ticker and pressing Enter still works.
 */

const search = {
  input: document.getElementById("symbol"),
  list: document.getElementById("suggestions"),
  results: [],
  active: -1,
  timer: null,
  request: 0,
};

const SEARCH_DELAY_MS = 300;

function setExpanded(open) {
  search.list.classList.toggle("hidden", !open);
  search.input.setAttribute("aria-expanded", String(open));
  if (!open) {
    search.active = -1;
    search.input.removeAttribute("aria-activedescendant");
  }
}

function infoRow(text) {
  const li = document.createElement("li");
  li.className = "px-3 py-2 text-sm text-slate-600";
  li.setAttribute("role", "presentation");
  li.textContent = text;
  return li;
}

function renderResults() {
  const rows = search.results.map((r, i) => {
    const li = document.createElement("li");
    li.id = `suggestion-${i}`;
    li.setAttribute("role", "option");
    li.setAttribute("aria-selected", String(i === search.active));
    if (r.onList) li.setAttribute("aria-disabled", "true");
    li.className =
      "flex cursor-pointer items-center justify-between gap-3 rounded-[3px] px-3 py-2 " +
      (i === search.active ? "bg-signal-100 " : "hover:bg-granite-50 ") +
      (r.onList ? "opacity-70" : "");

    const text = document.createElement("div");
    text.className = "min-w-0";
    const top = document.createElement("p");
    top.className = "font-display text-base font-semibold text-granite-900";
    top.textContent = r.symbol;
    const name = document.createElement("p");
    name.className = "truncate text-xs text-slate-600";
    name.textContent = [r.name, `${r.market} · ${r.currency}`].filter(Boolean).join(" · ");
    text.append(top, name);
    li.append(text);

    if (r.onList) {
      const badge = document.createElement("span");
      badge.className = "pill shrink-0 border border-granite-300 text-granite-600";
      badge.textContent = "On your list";
      li.append(badge);
    }
    // mousedown, not click, so the input keeps focus.
    li.addEventListener("mousedown", (event) => {
      event.preventDefault();
      choose(i);
    });
    return li;
  });
  search.list.replaceChildren(...rows);
  if (search.active >= 0) {
    search.input.setAttribute("aria-activedescendant", `suggestion-${search.active}`);
    document.getElementById(`suggestion-${search.active}`)?.scrollIntoView({ block: "nearest" });
  } else {
    search.input.removeAttribute("aria-activedescendant");
  }
}

async function choose(index) {
  const r = search.results[index];
  if (!r || r.onList) return;
  setExpanded(false);
  search.results = [];
  await addSymbol(r.symbol);
}

async function runSearch(query) {
  const request = ++search.request;
  search.list.replaceChildren(infoRow("Searching…"));
  setExpanded(true);
  const result = await window.api.searchSymbols(query);
  if (request !== search.request || search.input.value.trim() !== query) return;
  if (!result.ok) {
    search.results = [];
    search.list.replaceChildren(infoRow(result.error));
    return;
  }
  search.results = result.results;
  search.active = -1;
  if (!search.results.length) {
    search.list.replaceChildren(infoRow("No stocks found. You can still add a ticker directly."));
    return;
  }
  renderResults();
}

search.input.addEventListener("input", () => {
  clearTimeout(search.timer);
  const query = search.input.value.trim();
  // "MARKET:TICKER" is typed out on purpose; no need to search.
  if (!query || query.includes(":")) {
    search.request++;
    search.results = [];
    setExpanded(false);
    return;
  }
  search.timer = setTimeout(() => runSearch(query), SEARCH_DELAY_MS);
});

search.input.addEventListener("keydown", (event) => {
  const open = search.input.getAttribute("aria-expanded") === "true";
  const count = search.results.length;
  if (event.key === "ArrowDown" || event.key === "ArrowUp") {
    if (!open || !count) return;
    event.preventDefault();
    // Wraps around; -1 means back in the text box with nothing selected.
    let next = search.active + (event.key === "ArrowDown" ? 1 : -1);
    if (next < -1) next = count - 1;
    if (next >= count) next = -1;
    search.active = next;
    renderResults();
  } else if (event.key === "Enter" && open && search.active >= 0) {
    event.preventDefault();
    choose(search.active);
  } else if (event.key === "Escape" && open) {
    event.preventDefault();
    setExpanded(false);
  }
});

search.input.addEventListener("blur", () => setExpanded(false));
search.input.addEventListener("focus", () => {
  if (search.results.length) {
    setExpanded(true);
    renderResults();
  }
});
