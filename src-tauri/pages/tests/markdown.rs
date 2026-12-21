//! renderer/markdown.js: the assistant's answers.
mod common;
use common::{json, page};

/// Just enough DOM to build and print nodes.
const DOM: &str = r##"
class Node {
  constructor(tag) { this.tag = tag; this.children = []; }
  append(...items) { for (const x of items) this.children.push(x); }
  set textContent(v) { this.children = [String(v)]; }
}
globalThis.document = { createElement: (t) => new Node(t), createDocumentFragment: () => new Node("#frag") };
"##;

const PRINT: &str = r##"
var print = (n) => typeof n === "string" ? n : n.tag === "#frag" ? n.children.map(print).join("") : `<${n.tag}>${n.children.map(print).join("")}</${n.tag}>`;
var md = (s) => print(renderMarkdown(s));
"##;

fn md(input: &str) -> String {
    let mut c = page(&[], DOM);
    let code = std::fs::read_to_string(concat!(env!("CARGO_MANIFEST_DIR"), "/../../renderer/markdown.js")).unwrap();
    c.eval(boa_engine::Source::from_bytes(&code)).unwrap();
    c.eval(boa_engine::Source::from_bytes(PRINT)).unwrap();
    let out = json(&mut c, &format!("md({})", serde_json_string(input)));
    out[1..out.len() - 1].replace("\\\"", "\"")
}

fn serde_json_string(s: &str) -> String {
    format!("\"{}\"", s.replace('\\', "\\\\").replace('"', "\\\"").replace('\n', "\\n"))
}

#[test]
fn paragraphs_emphasis_and_code() {
    assert_eq!(
        md("AAPL is **up 1.2%** today,\nso `AAPL` leads.\n\nNext *point*."),
        "<p>AAPL is <strong>up 1.2%</strong> today, so <code>AAPL</code> leads.</p><p>Next <em>point</em>.</p>"
    );
}

#[test]
fn lists_headings_and_tables() {
    assert_eq!(md("## Summary\n- one\n- two\n1. first"), "<p>Summary</p><ul><li>one</li><li>two</li></ul><ol><li>first</li></ol>");
    assert_eq!(
        md("| Stock | Change |\n|---|---:|\n| AAPL | +1.2% |"),
        "<div><table><thead><tr><th>Stock</th><th>Change</th></tr></thead><tbody><tr><td>AAPL</td><td>+1.2%</td></tr></tbody></table></div>"
    );
}

#[test]
fn markup_stays_text_and_odd_lines_dont_hang() {
    assert_eq!(md("<img src=x onerror=alert(1)>"), "<p><img src=x onerror=alert(1)></p>");
    assert_eq!(md("| just a pipe line |\nmore"), "<p>| just a pipe line | more</p>");
}
