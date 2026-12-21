---
name: Finance App
world: alpine lift board (own)
mode: operate
---

# Design

An alpine lift status board: rows of named lines with a lamp, an open/closed plate and fixed figures, read at a glance. Calm, read-only, Swiss.

## Palette

| Token | Value | Job |
|---|---|---|
| `fir` | `#18392B` | Top rail, account band, tooltips, station houses. 700 `#224D3B` hover on rail, 600 `#2C5E48` seams on fir, 100 `#DCE8E1` secondary text on fir |
| `granite-50` | `#F2F4F1` | Page ground (snow). Cool, never cream |
| `granite-200` | `#D5DBD6` | Every seam and divider |
| `granite-600` | `#4E5953` | Secondary text, labels (≥4.5:1 on white) |
| `granite-900` | `#15201B` | Ink, focus outline |
| `signal` | `#F2C230` | Selection, focus gap, primary action, gondola. Always with granite-900 text; never decoration |
| `emerald-700` | `#11753F` | Gains (text, lines). 300 `#7FD3A0` on fir. 500 `#2FB463` open lamp |
| `red-700` | `#B8262A` | Losses. 300 `#F29B95` on fir |
| `amber` (Tailwind) | | Delayed data, offline lamp |

`slate` is aliased to `granite` in `tailwind.config.cjs`, so older utility classes stay on palette. Gains and losses always carry a sign or word, never colour alone.

## Type

- **Barlow Semi Condensed** 500/600/700: headings, symbols, prices, labels, buttons, nav. Signage voice.
- **Barlow** 400/500/600: body and help text.
- Bundled in `renderer/fonts` (OFL). Figures are tabular (`tabular-nums` enables `tnum`) so prices never jitter.
- Scale: 12 label · 13 small caps label · 15 body · 17–20 row symbol · 22 row price · 28 page title / account figure · 34 chart price.
- Labels: uppercase, semi condensed 600, tracking 0.06–0.08em. Only for labels, nav and buttons.

## Components

- **Rail** (`.topbar`): fir, 56px, brand, nav plates with a 4px inset signal bar for the current page, status lamp.
- **Plate** (`.panel`): white, 1px granite-200 seam, 4px radius, no shadow.
- **Board** (`.board`, `.board-head`, `.board-row`): one plate, ruled rows, granite-50 header band. Watchlist columns: stock · recent ridge · price and change · actions (Alert, seam, Remove) shown on hover or focus.
- **Lamp** (`.lamp` + `lamp-on|off|live|demo|amber|red`): round status light; open markets ring in emerald-100.
- **Pill**: 3px radius, uppercase, bordered (Open, Closed, Delayed, On your list).
- **Buttons**: `.btn` signal with ink text; `.btn-quiet` granite; `.btn-danger` red text; `.row-action` small caps.
- **Field**: 1px granite-300, hover 400, focus ink border plus the focus ring.
- **Focus**: 2px ink outline, 2px offset, signal fill in the gap; on the rail a signal outline.
- **Sheet** (`dialog.sheet`): plate with one soft offset shadow, granite backdrop at 45%.
- **Account band**: fir plate, four figures divided by fir-600 seams.

## Signature: the lift line

A cable from the valley station (low) to the summit station (high), with a signal-yellow gondola at today's price and a plain caption ("Now 44% of the way up from the low"). Used for the day and 52-week range in the chart. Charts mark the range's highest and lowest close with a summit (▲ above) and valley (▼ below) marker. Price areas are a flat 9% tint under the line, like a ridge; no gradients, no glass.

## Motion

Colour transitions only (150ms), row actions fade in. No entrance animation.

## Icon

Fir tile, snow ridge, signal-yellow cable and gondola (`renderer/icon.svg`, exported to `assets/`). Tray: same ridge and cable, monochrome template on macOS.
