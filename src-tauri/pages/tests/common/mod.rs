//! Runs the pages' plain browser scripts in Boa, a JavaScript engine in Rust.
//! Like a browser tab, but with only what the scripts under test need: a
//! stand-in `Intl.DateTimeFormat` and locale date strings (Boa has neither
//! without ICU) and, for markdown, a tiny DOM.

use boa_engine::{js_string, Context, JsResult, JsValue, NativeFunction, Source};
use chrono::{TimeZone, Utc};
use chrono_tz::Tz;

/// `__zoned(ms, zone)` -> "Wed|2026|07|15|09|45": the wall clock in a time zone.
fn zoned(_: &JsValue, args: &[JsValue], ctx: &mut Context) -> JsResult<JsValue> {
    let ms = args.first().cloned().unwrap_or_default().to_number(ctx)? as i64;
    let zone = args.get(1).cloned().unwrap_or_default().to_string(ctx)?.to_std_string_escaped();
    let tz: Tz = zone.parse().unwrap_or(Tz::UTC);
    let t = Utc.timestamp_millis_opt(ms).unwrap().with_timezone(&tz);
    Ok(JsValue::from(js_string!(t.format("%a|%Y|%m|%d|%H|%M").to_string())))
}

const INTL: &str = r#"
globalThis.Intl = { DateTimeFormat: function (locale, options = {}) {
  const parts = (date) => {
    const [weekday, year, month, day, hour, minute] = __zoned(new Date(date).getTime(), options.timeZone || "UTC").split("|");
    const all = { weekday, year, month, day, hour, minute };
    const keep = ["weekday", "year", "month", "day", "hour", "minute"].filter((k) => k in options);
    return keep.map((type) => ({ type, value: all[type] }));
  };
  return {
    formatToParts: parts,
    format: (date) => parts(date).map((p) => p.value).join(":"),
  };
} };
// Locale formatting is the browser's business; a fixed English form is enough here.
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
Date.prototype.toLocaleDateString = function () { return `${MONTHS[this.getMonth()]} ${this.getDate()}`; };
Date.prototype.toLocaleTimeString = function () { return `${String(this.getHours()).padStart(2, "0")}:${String(this.getMinutes()).padStart(2, "0")}`; };
Date.prototype.toLocaleString = function () { return `${this.toLocaleDateString()} ${this.toLocaleTimeString()}`; };
"#;

/// A fresh context with the given renderer scripts loaded, then `extra`.
pub fn page(scripts: &[&str], extra: &str) -> Context {
    let mut ctx = Context::default();
    ctx.register_global_callable(js_string!("__zoned"), 2, NativeFunction::from_fn_ptr(zoned)).unwrap();
    ctx.eval(Source::from_bytes(INTL)).unwrap();
    let dir = concat!(env!("CARGO_MANIFEST_DIR"), "/../../renderer/");
    for s in scripts {
        let code = std::fs::read_to_string(format!("{dir}{s}")).unwrap();
        ctx.eval(Source::from_bytes(&code)).unwrap_or_else(|e| panic!("{s}: {e}"));
    }
    ctx.eval(Source::from_bytes(extra)).unwrap();
    ctx
}

/// Evaluates `expr` and returns `JSON.stringify` of the result.
pub fn json(ctx: &mut Context, expr: &str) -> String {
    let v = ctx.eval(Source::from_bytes(&format!("JSON.stringify({expr})"))).unwrap_or_else(|e| panic!("{expr}: {e}"));
    v.to_string(ctx).unwrap().to_std_string_escaped()
}
