/**
 * A small Markdown renderer for the assistant's answers. It builds DOM nodes
 * (never HTML strings), so nothing in an answer can run as markup.
 * Covers what chat answers use: paragraphs, headings, lists, tables,
 * bold, italics and inline code.
 */

function inline(text) {
  const frag = document.createDocumentFragment();
  const pattern = /(\*\*[^*]+\*\*|`[^`]+`|\*[^*\s][^*]*\*|_[^_\s][^_]*_)/g;
  let last = 0;
  for (const match of text.matchAll(pattern)) {
    if (match.index > last) frag.append(text.slice(last, match.index));
    const token = match[0];
    let node;
    if (token.startsWith("**")) {
      node = document.createElement("strong");
      node.append(inline(token.slice(2, -2)));
    } else if (token.startsWith("`")) {
      node = document.createElement("code");
      node.textContent = token.slice(1, -1);
    } else {
      node = document.createElement("em");
      node.append(inline(token.slice(1, -1)));
    }
    frag.append(node);
    last = match.index + token.length;
  }
  if (last < text.length) frag.append(text.slice(last));
  return frag;
}

const isTableRow = (line) => /^\s*\|.*\|\s*$/.test(line);
const isDivider = (line) => /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/.test(line);
const cells = (line) => line.trim().replace(/^\||\|$/g, "").split("|").map((c) => c.trim());
const listItem = (line) => line.match(/^\s*(?:([-*•])|(\d+)[.)])\s+(.*)$/);

/** @returns {DocumentFragment} */
function renderMarkdown(source) {
  const out = document.createDocumentFragment();
  const lines = String(source).replace(/\r\n?/g, "\n").split("\n");
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) {
      i++;
      continue;
    }
    const heading = line.match(/^#{1,6}\s+(.*)$/);
    if (heading) {
      const h = document.createElement("p");
      h.className = "md-heading";
      h.append(inline(heading[1]));
      out.append(h);
      i++;
      continue;
    }
    if (isTableRow(line) && i + 1 < lines.length && isDivider(lines[i + 1])) {
      const wrap = document.createElement("div");
      wrap.className = "md-table";
      const table = document.createElement("table");
      // "---:" right-aligns a column, as numbers should be.
      const right = cells(lines[i + 1]).map((c) => /-:$/.test(c));
      const align = (node, index) => {
        if (right[index]) node.className = "num";
      };
      const head = document.createElement("thead");
      const tr = document.createElement("tr");
      for (const [index, c] of cells(line).entries()) {
        const th = document.createElement("th");
        th.scope = "col";
        align(th, index);
        th.append(inline(c));
        tr.append(th);
      }
      head.append(tr);
      const body = document.createElement("tbody");
      i += 2;
      while (i < lines.length && isTableRow(lines[i])) {
        const row = document.createElement("tr");
        for (const [index, c] of cells(lines[i]).entries()) {
          const td = document.createElement("td");
          align(td, index);
          td.append(inline(c));
          row.append(td);
        }
        body.append(row);
        i++;
      }
      table.append(head, body);
      wrap.append(table);
      out.append(wrap);
      continue;
    }
    const first = listItem(line);
    if (first) {
      const list = document.createElement(first[2] ? "ol" : "ul");
      const ordered = Boolean(first[2]);
      while (i < lines.length && listItem(lines[i]) && Boolean(listItem(lines[i])[2]) === ordered) {
        const li = document.createElement("li");
        li.append(inline(listItem(lines[i])[3]));
        list.append(li);
        i++;
      }
      out.append(list);
      continue;
    }
    const p = document.createElement("p");
    const para = [line.trim()];
    i++;
    while (i < lines.length && lines[i].trim() && !listItem(lines[i]) && !/^#{1,6}\s/.test(lines[i]) && !isTableRow(lines[i])) {
      para.push(lines[i].trim());
      i++;
    }
    p.append(inline(para.join(" ")));
    out.append(p);
  }
  return out;
}
