---
version: 1
slug: "renderer-index-html"
primary_target: "renderer/index.html"
related_targets: ["renderer/portfolio.html","renderer/settings.html","renderer/about.html"]
---

# App shell: watchlist, portfolio, settings, about, chart dialog

Mode: Operate. Audience: one Swiss IBKR investor glancing at the app between other work in office daylight; secondary, GitHub visitors judging screenshots. Job: read how the watchlist and account are doing in one look, add a stock, open a chart. Constraints: strict CSP, bundled assets only, all element IDs and classes used by scripts stay, WCAG AA, read-only tone.

## Direction contract

THESIS: The app is an alpine lift status board: rows of named lines with a lamp, an open/closed plate and fixed figures, read in one glance from the valley station. It refuses the category default of soft glassy cards on a blue gradient.

OWN-WORLD: Fir-green enamel rail (#18392B) with white condensed caps, snow ground (#F2F4F1, cool, never cream), white plates on 1px granite seams, no glass, no gradients, 4px corners. Signal yellow (#F2C230) only for selection, focus and the primary action, always with granite-black text. Gains alpine green, losses red, both with signs. Barlow Semi Condensed for symbols, figures and headings; Barlow for body. Round status lamps.

STORY: The visitor sees every line's price and day move as board rows, spots a closed market by its unlit lamp, opens a line to see its ridge and where today's price hangs on the 52-week cable, and checks the account band on Portfolio.

FIRST VIEWPORT: Fir rail across the top (name, nav plates with a yellow active bar, status lamp). Left: the watchlist as a ruled board, one row per stock: symbol and delayed plate, ridge sparkline, price and signed change right-aligned in tabular figures. Right column: search plate with yellow Add, then the Markets lift board with lamps.

FORM: Alpine lift and piste status board, position 5 of my ordered list; seed:9ef6bb7cca0ac5b3. Signature move: the lift line, a cable between valley station (low) and summit station (high) with a gondola at today's price, used for the 52-week and day range. Raises: three type sizes per region (lexicon), hairline seams instead of shadow and an isolated Remove (developer console), fixed-width figure cells so prices never jitter (split-flap).

FINISH: unreviewed and undocumented is unfinished; this build ends with the finish review, the verdict, DESIGN.md, and every shipping raster carrying its provenance
