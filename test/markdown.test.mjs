import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

// Just enough DOM to build and print nodes.
class Node {
  constructor(tag) { this.tag = tag; this.children = []; }
  append(...items) { for (const x of items) this.children.push(typeof x === "string" ? x : x); }
  set textContent(v) { this.children = [String(v)]; }
}
const print = (n) => typeof n === "string" ? n : n.tag === "#frag" ? n.children.map(print).join("") : `<${n.tag}>${n.children.map(print).join("")}</${n.tag}>`;
const document = { createElement: (t) => new Node(t), createDocumentFragment: () => new Node("#frag") };
const context = { document };
vm.runInNewContext(readFileSync(new URL("../renderer/markdown.js", import.meta.url), "utf8"), context);
const md = (s) => print(context.renderMarkdown(s));

test("paragraphs, emphasis and code", () => {
  assert.equal(md("AAPL is **up 1.2%** today,\nso `AAPL` leads.\n\nNext *point*."), "<p>AAPL is <strong>up 1.2%</strong> today, so <code>AAPL</code> leads.</p><p>Next <em>point</em>.</p>");
});

test("lists, headings and tables", () => {
  assert.equal(md("## Summary\n- one\n- two\n1. first"), "<p>Summary</p><ul><li>one</li><li>two</li></ul><ol><li>first</li></ol>");
  assert.equal(md("| Stock | Change |\n|---|---:|\n| AAPL | +1.2% |"), "<div><table><thead><tr><th>Stock</th><th>Change</th></tr></thead><tbody><tr><td>AAPL</td><td>+1.2%</td></tr></tbody></table></div>");
});

test("markup in answers stays text, and odd lines don't hang", () => {
  assert.equal(md("<img src=x onerror=alert(1)>"), "<p><img src=x onerror=alert(1)></p>");
  assert.equal(md("| just a pipe line |\nmore"), "<p>| just a pipe line | more</p>");
});
