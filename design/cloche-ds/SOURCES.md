# Where the Lines system came from

## The source

The owner's design canvas **"Cloche Design System — Lines"**
(https://claude.ai/artifact/HEMUvHuKnoJ7s2Wdy9Y2FA), read at version `1796344972-9914` on
2026-12-03, after its dark theme moved to avocado that day. Its boards and the files they became:

| Board | Became |
|---|---|
| Overview | README.md (principles, pillars), guidelines/index.html |
| Colour | tokens/colors.css, guidelines/colour.html |
| Type and voice | tokens/typography.css, guidelines/type.html |
| Lines and motion | tokens/lines.css, guidelines/lines.html |
| Marks | marks/*.svg (geometry copied path for path), guidelines/marks.html |
| Components | components/components.css, guidelines/components.html |
| In use — a call | README.md (Lines and motion); its live demo stays on the canvas |
| In use — a grid | tokens/space.css (gutters), guidelines/grid.html |

The screen-by-screen mockups are a separate canvas, "Cloche beta — Lines mockups"
(https://claude.ai/artifact/QWh6Js1dPTh7tQkPW5mtCN); they use this system and are not copied here.

## Owner decisions behind it (2026-12-03)

Recorded in [../DECISIONS.md](../DECISIONS.md), "Round: Lines". In short: the pillars are Privacy,
Hospitality and Presence; the interface goes neutral and light, with the plates demoted to a few
accent spots; one minimalist line language where every movement is tied to a real call event; the
dessert palette; marks from one circle and one stroke; the dark theme incorporates more avocado.

## Corrections made on the way in

1. **Primary hover label.** The canvas turns the primary button ripe tangerine on hover and keeps
   the chocolate label: 3.91:1, under the 4.5 text floor. Here the hovered label is night
   chocolate (4.69:1): `--cl-on-primary-hover`.
2. **Roles the canvas left implicit** are named here: `--cl-seat`, `--cl-edge`, `--cl-hairline`,
   `--cl-line-quiet` and `--cl-line-strong`, the call-button, Leave and switch roles. Their values
   are the ones the boards draw.
3. **Dark call buttons** at rest are avocado with a cream ring and tangerine accent (the Components
   board's dark panel); pressed they turn whipped cream with a chocolate ring and burnt-tangerine
   accent, mirroring light, where pressed turns chocolate.
4. **Seat lines.** The canvas draws each seat outline as a path that closes when the key is ready.
   `components.css` stands in with a CSS outline that appears when `data-state` leaves `joining`;
   the drawn version (`.cl-draw` on a path) belongs in the app's seat component.
5. **Themes.** The canvas sets a `[data-theme="dark"]` block. Here each role is a `light-dark()`
   pair, so the device decides unless `data-theme` forces a theme.

## Fonts

Nunito 3.602 (SIL OFL 1.1), `Nunito[wght].ttf` from the google/fonts repository (`ofl/nunito/`),
saved as `design/fonts/Nunito-Variable.ttf` with its licence beside it. `scripts/render-web-assets.sh
fonts` writes it to `design/fonts/web/` in two woff2 parts, latin (47.6 KB) and latin-ext.

The canvas set Figtree; the owner asked for a rounder sans on 2026-12-03, and Nunito replaced it
here and on the canvas the same day.

## The lockup

`logos/cloche-wordmark.svg` is drawn from the boards' headers (landing, Getting ready): the word
"cloche" in Nunito 700 at the 3.602 master's wght 700 instance, outlined with fontTools, tracked
-0.02em; the cloche mark (`marks/cloche.svg`) at 1.25em with its plate on the baseline, 0.417em
from the word. The word is set lower case, as on every board.

## The legacy system

The pochoir system's files, as they were at `041e4c49`, were kept in `legacy/` until 2026-12-04,
when the last screen moved to Lines and they were deleted (git history has them): token sheets,
specimen cards, React components and their bundle, templates, the UI kit, the export manifest and
its own SOURCES.md. Relative paths inside were adjusted for the move (one more `../` to reach
`assets/` and `design/fonts/`). Every consumer of `cloche-ds/tokens/` in the repo was repointed to
`cloche-ds/legacy/tokens/`, so the shell renders exactly as before.
