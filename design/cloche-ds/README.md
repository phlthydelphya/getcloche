# Cloche design system: Lines

**Status:** the Cloche design system from 2026-12-03, replacing the pochoir system (mustard, forest,
plates everywhere), deleted on 2026-12-04 (it is in git history before then). The source is the owner's design canvas
"Cloche Design System — Lines"; [SOURCES.md](SOURCES.md) says what came from which board and what
was corrected on the way in. Open [guidelines/index.html](guidelines/index.html) to see every part
in either theme.

**Where the shell stands.** Since 2026-12-04 the app loads only the Lines sheets (`tokens/`, all
but `base.css`, through `client/src/styles/cloche.css`) and reads only the `--cl-*` roles. It
still imports plates and icons from `assets/`. Nothing in this folder changes the app by itself.

## What Cloche is

Encrypted calling for small rooms. A host opens a room and shares a link. Guests knock and the host
lets each person in. What is said stays with the people in the room, and when everyone steps out,
the room is gone.

## Principles

- **Lines mean something.** A line moves only when something real happens in the room.
- **Flat, warm, few.** Cream space first. Two or three fruit shapes a screen, no texture, no shadows.
- **Faces first.** In a call, people are the picture. Lines stay in the gutters.
- **Quiet motion.** Lines draw and settle. Nothing blinks, nothing loops for show.

## Pillars

| Pillar | Mark | Line |
|---|---|---|
| Privacy | the sealed circle | Encrypted in your browser. What's said in the room stays with the people in it. |
| Hospitality | the lifted lid | A host opens the door, hears who knocks and lets each person in. |
| Presence | one hand at now | The room lasts while you're in it. When everyone steps out, it's gone. |

## Colour ([tokens/colors.css](tokens/colors.css))

A dessert set. Whipped cream and chocolate carry the interface; fruit (tangerine, limoncello,
pistachio, avocado, chocolate mousse) is for shapes, buttons and tiles, never for long text.

- **Pages use roles, never palette names:** `--cl-ground`, `--cl-surface`, `--cl-seat`,
  `--cl-text`, `--cl-text-2`, `--cl-edge`, `--cl-hairline`, `--cl-line`, `--cl-accent`,
  `--cl-primary`, `--cl-on-primary`, `--cl-focus`, plus the call-button, Leave and switch roles.
- **Light and dark follow the device.** Each role is one `light-dark()` pair, so the theme comes
  from `color-scheme`; `data-theme="light"` or `"dark"` forces it on any element and its children.
- **Light:** whipped cream ground, cream surfaces and seats, chocolate text, cocoa secondary text,
  burnt-tangerine accent lines.
- **Dark is the avocado:** avocado-skin ground (`#212A16`), avocado-shade surfaces (`#33401F`),
  avocado for pressed and selected states and quiet call buttons, pistachio secondary text and
  control edges, tangerine accent lines, a limoncello focus ring. Seats stay espresso, so a person
  with their camera off rests on chocolate, never on green.
- **One primary button a screen:** tangerine with a chocolate label; on hover ripe tangerine with
  a night-chocolate label (chocolate on ripe tangerine is 3.9:1).
- Two or three fruit shapes a screen at most, flat, no gradients, no grain, no shadows.
- `node design/cloche-ds/tokens/contrast.cjs` measures every pair in both themes: 4.5:1 for text,
  3:1 for marks, control edges and focus rings. It exits 1 on a failure.

## Type ([tokens/typography.css](tokens/typography.css))

One family, **Nunito**, a rounded sans whose stroke ends are round like the line's, in four
weights (400, 500, 600, 700), self-hosted from `design/fonts/` (SIL OFL). Monospace only for room
names and event logs. Scale: display 64/68, heading 40/44, 28/34 and 20/26, body large 18/27, body 16/24, small 14/20, label 12/16 in
capitals at +0.08em (the only capitals), mono 15/22. Nothing under 12 px anywhere.

**Voice** is unchanged from [../BRAND.md](../BRAND.md) §4–§7: a good host, never a security
vendor; the room is a place (knock, let in, step out, cover closed); sentence case with full stops;
no exclamation marks, no emoji; say "encrypted", never "E2EE" or "MLS".

## Lines and motion ([tokens/lines.css](tokens/lines.css))

One line runs through Cloche, from the door to every seat. It moves only when something real
happens, and each movement means one thing. Motion is never the only signal: words or a mark say
it too. In big rooms only the people speaking animate.

| Movement | What it shows | Fires on |
|---|---|---|
| Presence | someone is talking: their outline warms and breathes with their voice | audio level over the speaking threshold, sampled at 15 fps or less |
| Connection | someone is let in: the line runs on to their seat and closes around it once their key is ready | MLS Welcome processed; the member's frame key acknowledged |
| Shift | the room's key changes: one soft pulse runs along the line, no alarm | a new MLS epoch; the media key rotated |
| Direction | someone knocks: a short line runs from the door to the host | a knock request delivered to the host |
| Cover closed | everyone steps out: the line draws back to the door and the cover closes | room ended; keys discarded |

Weights: hairline 1.75 px (seat outlines at rest), line 2 px (the thread, marks at 24 px), arc
2.5 px (the dome), speaking 2.5 to 4.5 px. Round ends and joins. Timing: draw 400–900 ms
`cubic-bezier(.22, 1, .36, 1)`; state 200 ms ease; breathe 1.8 s alternating; pulse 1.5 s
`cubic-bezier(.45, 0, .2, 1)`; stagger 90 ms. Under reduced motion, show the end state and skip
the drawing; a pulse is told in words alone.

## Marks ([marks/](marks/))

Every mark is one circle, cut, turned or crossed by one stroke: one ring of radius 9 on a 24 grid,
one accent stroke, 2 px at 24 px, round ends. Never decorated. Twenty files: privacy,
hospitality, presence, cloche (the mark: dome, plate and knob), door, knock, let-in, lock-door,
leave, key-ready, speaking (also the microphone on), mute, camera-on, camera-off, and six drawn in
the repo on 2026-12-04 for the room's other controls, on the same construction: people (Who's
here), chat, hand (Raise a hand), react (reactions), share (Share screen) and more (More). The
call buttons and every badge in the room draw these (CallDock.tsx DockIcon). The ring takes
`currentColor` and the accent takes `--cl-mark-accent`, so inline them rather than using `<img>`.
They replace the Figma icon set and the hand-drawn squiggles, arrows and waveform.

## Components ([components/components.css](components/components.css))

Plain CSS on plain elements, every colour a role:
buttons (`.cl-btn--primary`, `--secondary`, `--quiet`, `--compact`), call buttons (`.cl-callbtn`,
`aria-pressed`, `.cl-callbtn--leave`), fields (`.cl-field`, `.cl-input`, `.cl-input--code`),
switches (`.cl-switch` with `role="switch"`), seats (`.cl-seat` with `data-state="speaking"` or
`"joining"`), the knock card (`.cl-knock`), the dock (`.cl-dock`), and type roles (`.cl-display`
to `.cl-label`, `.cl-code`). Markup for each is in
[guidelines/components.html](guidelines/components.html).

Round where people touch: buttons, switches and call buttons are pills or circles; fields and
seats 12 px; cards 16 px; the dock and panels 22 px. Controls are 52 px tall, call buttons 56 px,
and no hit area is under 44 px.

## The grid rule ([guidelines/grid.html](guidelines/grid.html))

In a call the line lives in the gutters. A spine comes down the door side, one rib runs in the
gutter under each row, and a short stem rises to each seat. Gutters: 56 px on the door side,
32 px between rows, 16 px between seats (`--cl-gutter-*`). Ribs let go while seats move; seat lines
fade rather than unwind. A key change sends one pulse down the spine and along every rib at once.
On a phone the spine runs down the left edge with two columns of seats; with a shared screen, the
seats sit in a strip with stems off one line. The app's gallery gap is 12 px today, so adopting
the rule widens it.

## Pictures

The 1930s pochoir plates are demoted to a few accent spots on the website: at most one a page, never
in the room, never behind text or faces. The plates, stills and Figma drawings stay in
[assets/](assets/) because the shell still imports them; nothing new is drawn in that style. No
people, no locks, keys, shields or padlocks as pictures.

## Using it

- A page or prototype: link [styles.css](styles.css), which imports every token sheet and the
  components.
- The app: import the token sheets it needs from `@latch/cloche-ds/tokens/` and the classes from
  `@latch/cloche-ds/components/components.css`, or port a component to TSX using the same roles.
  Nunito is declared in `tokens/fonts.css`; a screen that moves to Lines imports it (the shell's
  `design/fonts/fonts.css` does not declare it yet, so the app ships no new font until then).
- Changing a value: change it here and on the canvas, run `contrast.cjs`, and record the decision
  in [../DECISIONS.md](../DECISIONS.md).

## Files

```text
README.md            this file
SOURCES.md           where each part came from, and the corrections
SKILL.md             entry for agents that design with this system
styles.css           one import for pages and prototypes
thumbnail.html       the system's cover
tokens/              colors, typography, fonts, space, lines (with motion helpers), base, contrast.cjs
components/          components.css
marks/               twenty marks, 24 px grid
guidelines/          specimen pages: overview, colour, type, lines, marks, components, grid
assets/              plates, stills and drawings the shell still imports (legacy style)
```
