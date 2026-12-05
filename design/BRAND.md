# Cloche brand and design system

**Status:** the design and copy detail for Cloche: how it looks, sounds and behaves on screen.
Compiled 2026-10-06 from the owner's answers, recorded one by one in [DECISIONS.md](DECISIONS.md).
It replaces every earlier design source (listed at the end).

**Where it sits.** The product picture is the top source for product, design and scope (owner
ruling 2026-10-05; the live Claude Doc, mirrored at
[docs/product/cloche-product-picture.md](../docs/product/cloche-product-picture.md)). This file
is the detail beneath it: where the picture speaks, it rules; where it is silent, this file
decides. Two of the owner's 2026-10-06 answers here change what the picture says (the
resting-camera initial is now the sculpted sans letter, not serif); until the picture is updated,
the newer owner answer recorded in DECISIONS.md applies.

**Design system (owner decision, 2026-12-03): Lines.** The Cloche design system is the Lines
system in [cloche-ds/](cloche-ds/) ([README](cloche-ds/README.md)), carried in from the owner's design
canvas "Cloche Design System — Lines" ([cloche-ds/SOURCES.md](cloche-ds/SOURCES.md) says what came
from where). Where `cloche-ds/` and this file differ on colour, type, shape, space, motion, marks,
pictures or components, `cloche-ds/` wins. It replaces the 2026-10-09 pochoir system (Claude Design
project "Cloche Design System" with its Figma corrections). Since 2026-12-04 the shell loads only
the Lines sheets and reads only the `--cl-*` roles; the pochoir files were deleted then (they are in
git history before that date). `tokens/check-vars.cjs` fails on any undefined custom property.
The voice, vocabulary, key lines and honesty rules below (§4–§7) are unchanged.

| Question | Where the answer lives |
|---|---|
| What we're building, for whom, in what order | The product picture (above) |
| How it looks, sounds and moves | this file |
| Exact values (colour, type, space, shape, motion) | [cloche-ds/tokens/](cloche-ds/tokens/) (Lines, 2026-12-03) |
| Why each rule is what it is | [DECISIONS.md](DECISIONS.md) |
| What in the app doesn't match yet | [FOLLOW-UPS.md](FOLLOW-UPS.md) |

**Changing it:** change `cloche-ds/` and the canvas together, run
`node design/cloche-ds/tokens/contrast.cjs`, and add the decision to DECISIONS.md with its date.
The owner signs off.

---

## 1. What Cloche is

**North star.** A trusted, temporary place where people intentionally gather. It is a place, not
software.

**For.** Friends, families, hobby and fan groups first. Work groups, teachers and government get
their own editions, with the same privacy. Nobody pays for privacy.

**The core three.** A feature belongs unless it breaks one of these:
1. Nobody outside the room can listen.
2. Nothing is kept: no recordings, transcripts or call records.
3. A calm room: nothing nags, sells, tracks or clutters.

**What a first call should leave behind.** "That felt nice."

## 2. Name and mark

- **Public name: Cloche**, on every pixel a person can see. **Latch** is the internal codename
  only: repo, code, packages, `LATCH_*` variables. A sentence never contains the brand name; the
  host says "we".
- **No ™** until counsel clears the name. Show the name through one component so a change is one
  line.
- **The mark (Lines, 2026-12-03)** is the cloche: dome, plate and knob, half a circle over one
  stroke ([cloche-ds/marks/cloche.svg](cloche-ds/marks/cloche.svg)), set beside "Cloche" in
  Nunito 700. It inks in `--cl-text` with the plate in `--cl-accent`. The drawn lockup is
  [cloche-ds/logos/cloche-wordmark.svg](cloche-ds/logos/cloche-wordmark.svg), shown through
  `client/src/ds/Wordmark.tsx`. *Superseded 2026-12-03, and no screen shows it as a
  lockup since 2026-12-04:* the
  three-band arch lockup: "Cloche" in Instrument Sans 600 with the quarter
  arch rising from the final e, bands in `sand`, `canyon-clay`, `moss`
  ([logos/cloche-arch-wordmark.svg](logos/cloche-arch-wordmark.svg)). The bands alone
  ([logos/cloche-half-arch.svg](logos/cloche-half-arch.svg)) are for small and decorative use and
  for the privacy mark (§14). The bands never re-tint, outline or change order. The word re-inks
  with `ink` per theme.
- Sizes, as the name's type size (the lockup is 4.473 of it wide): 24px in site and journey headers,
  20px on phones and in footers, 16 to 22px in the room header.
- **Counsel note:** on 10-03 the owner ruled the mark must not allude to a bell, dome or arch; on
  10-05 and again 10-06 the owner chose the arch. Name and mark clearance stay with counsel.

## 3. The idea: a home and its host

Cloche is a home, and Cloche is the host who's glad you came. Every metaphor comes from the
doorstep and the kitchen table: you **knock**, someone **lets you in**, you **come in**, you
**step out**, a host **sees you out**. Don't use sanctuary, temple, ticket booth, preflight,
travel, warfare, defence, vaults or surveillance language.

## 4. Voice

**A host who's glad you came, with one raised eyebrow.**

- **Warm by default.** Short sentences, everyday words, never in a hurry, never scolding.
- **Cheek has a place:** getting ready, waiting, empty rooms and goodbyes, at most one wink a
  screen. **No cheek** in privacy copy, problem messages or host actions.
- **We, the host.** "We lost the private line." Never "Cloche can't…", never "the server".
- **Problem messages** say what happened, then what you can do.
- **Sentence case** everywhere. No exclamation marks. No emoji in the interface (emoji appear only
  as people's own reactions).
- **Exact words for screen readers.** The visible words can be soft; the accessible name stays
  exact. "Mic resting" on screen is still `aria-pressed` and "Mic off" to a screen reader.

**Words we don't use**
- Software words: platform, solution, seamless, leverage, productivity, workflow, users,
  enterprise-grade, streamline, scale, sync, powerful, features, dashboard, get started, meeting,
  participants, attendees.
- Harsh words: Leave, Exit, End, Off, Mute, Disable, Kick, Remove, Submit, Error, Failed, Deny.
- Encryption: people see "Encrypted", never "end-to-end", except on the technical page.

**Borrowed lines.** Only three: "A room with a *you*", "I think we're alone *now*", and "When your
private party needs a party line". Write everything else in our own words.

## 5. Vocabulary

The noun for a call is **room**, everywhere.

| Moment | Cloche says | Not |
|---|---|---|
| Start (main button) | Pull up a chair (owner, 2026-11-26) | Open a room, Create a room, Start a meeting, Get started |
| Join | Come in | Join |
| Guest at the door | Knock | Request to join |
| Host admits | Let in | Admit |
| Host holds for later | Not now | — |
| Host turns away | Not today | Deny, Decline |
| Guest held (guest sees) | You're still waiting to be let in. | — |
| Guest turned away (guest sees) | You weren't let in this time. | The host didn't let you in |
| No answer (guest sees) | No one's come to the door yet. Knock again whenever you like. | — |
| Leave | Step out | Leave, End call, Exit |
| Host returns someone to the knock | Back to the door | Send to the lobby |
| …guest sees | You're back at the door. | — |
| Host asks someone to go | See them out | Remove, Kick |
| …guest sees | You were seen out. | Host saw you out |
| Own camera or mic off | Camera resting, Mic resting (chip and name plate); dock buttons keep "Mic" and "Camera" | Camera off, Muted |
| Host rests someone's mic | Rest their mic | Mute |
| Host asks to unmute | Ask them to open their mic | Ask to unmute |
| Invite | Bring someone in | Invite participants |
| Participants | Who's here | Participants |
| Connecting | Settling in… | Connecting…, Securing your connection… |
| Connection lost | We lost the private line. Come back in whenever you're ready. | Connection failed |
| Can't reach devices | We can't reach your camera or mic. | Latch can't reach… |
| A page didn't load | This page didn't load. Try again, or head home. | Something went wrong |
| Work edition, nav / heading | For teams / Cloche at work | Enterprise |

Guest outcomes never name "the host" or "the room".

## 6. Key lines

| Where | Line |
|---|---|
| Front page theme (one only, owner 2026-11-26) | The table: you save chairs for your people, pull one up to open the room, and the table's cleared when everyone steps out. Every headline on the page comes from it. |
| Front page headline (every edition, dark and light) | Save a chair for *your people.* |
| Front page, second line (links to how it works) | A private video room for the people you invite. Encrypted, so what's said in the room stays with the people in it. |
| Front page proof lines | When everyone steps out, the room is gone. · The host lets each person in. · *(Work)* Rooms run on your organisation's own address. |
| Front page button | Pull up a chair |
| Tagline (footer, how it works) | Built to hold a conversation, not to store one. |
| Getting ready headline | A room with a *you* (no full stop) |
| Getting ready name label | ~~The name you answer to~~ *The name you actually like* |
| First person into an empty room only | I think we're alone *now* (no full stop) |
| Later arrivals | A who's-here greeting, e.g. "Mina, Theo and 3 others are here." |
| First in, empty room | You're the first here. Bring someone in. |
| You stepped out | The room's quiet now. Thanks for being here. (with Come back in for a few seconds) |
| Room not here, or closed | There doesn't seem to be anyone around. (with Pull up a chair) |

## 7. Honesty

1. Never claim a feature until it ships and works in a live call. Name in-call features only once
   they're built.
2. **Room size.** Don't lead with a number. If one is given, it is the admission cap read from
   `meet-signal/internal/focus/limits.go` on `main` (50 at the 2026-10-05 ruling). Never 8: eight
   is the video receive slots, not room size.
3. Encryption on the front page is one plain line linked to how it works. Detail lives on the
   technical page, including one vetted paragraph on what the service itself can see (room IDs and
   lifetimes, who's connected and when, network addresses, frame sizes and timing, the few clear
   codec bytes per frame, the MLS handshake it relays) and that it can't read display names.
4. The privacy mark (§14) follows the live state. "Encrypted" shows only once this call's keys
   are in place. Make no claim that members are verified until member verification ships.
5. **Never, for any edition:** recording of any kind, AI notes or summaries, saved transcripts,
   staff or admin access to what's said in a room.
6. **Claims we can't make yet:** "truly secure" (needs an independent security review with its
   findings closed); "unhackable", "completely private", "no one can record" (never).
7. No fake trust signals: no logos, testimonials, ratings, certifications or press we don't have.
8. Don't name regulated audiences (patients, clinics) until there's a compliance review.
9. Taglines and manifesto lines are positioning, not product claims. "Walls too thick for an echo"
   and similar absolute images stay out of the product.

## 8. Colour

The dessert palette of [cloche-ds/tokens/colors.css](cloche-ds/tokens/colors.css) (Lines,
2026-12-03). Whipped cream and chocolate carry the interface; tangerine, limoncello, pistachio,
avocado and chocolate mousse are for shapes, buttons and tiles, never long text. Light and dark
follow the device.

| Role | Light | Dark | Job |
|---|---|---|---|
| `--cl-ground` | whipped cream `#FBF6EE` | avocado skin `#212A16` | Every page |
| `--cl-surface` | cream `#EFE4D3` | avocado shade `#33401F` | Cards, panels, the dock |
| `--cl-seat` | cream `#EFE4D3` | espresso `#3A2B24` | A seat with its camera off |
| `--cl-text` | chocolate `#3E2A22` | whipped cream `#FBF6EE` | Everything you read |
| `--cl-text-2`, `--cl-edge` | cocoa `#745343` | pistachio `#B5CC98` | Secondary text; field and control edges |
| `--cl-accent` | burnt tangerine `#B8471A` | tangerine `#F28C38` | Speaking, the pulse, accent strokes |
| `--cl-primary` | tangerine `#F28C38` | tangerine `#F28C38` | The one main button a screen |
| `--cl-focus` | chocolate | limoncello `#F4DE7A` | The focus ring |

- **The dark theme is the avocado** (owner, 2026-12-03): skin ground, shade surfaces, avocado for
  pressed and selected, pistachio secondary text; seats stay espresso, so a face never rests on green.
- **Leave** is the only burnt-tangerine button in a call (tangerine in the dark).
- Two or three fruit shapes a screen, flat: no gradients, grain, texture, shadows or glass.
- Every pair passes `node design/cloche-ds/tokens/contrast.cjs`: 4.5:1 text, 3:1 marks, edges, focus.
- *Superseded 2026-12-03:* the mustard, forest, rose and stage palette of the pochoir system
  (deleted 2026-12-04), including "rose means selected; mustard means someone wants you" and the
  always-dark stage.

## 9. Type

- **Nunito** for everything, a rounded sans whose stroke ends are round like the line's, in 400,
  500, 600 and 700, self-hosted in `fonts/` (SIL OFL); the system monospace only for room names
  and event logs. *Superseded 2026-12-03:* Instrument Sans, the Fraunces italic accent beat, the
  serif margin notes, and Figtree (the canvas's first pick, replaced the same day by a rounder sans).
- Scale: display 64/68 (−0.03em), headings 40/44, 28/34 and 20/26, body large 18/27, body 16/24,
  small 14/20, label 12/16 bold capitals at +0.08em (the only capitals), mono 15/22.
- Nothing under 12 px, in the room or out of it. Ledes wrap at 64 characters.

## 10. Space and shape

- One 4 px scale (`cloche-ds/tokens/space.css`): 4, 8, 12, 16, 20, 24, 32, 40, 56, 72.
- **Round where people touch:** buttons, switches and call buttons are pills or circles; fields and
  seats 12 px; cards 16 px; the dock and panels 22 px.
- Controls 52 px tall, call buttons 56 px; on every device no hit area is under 44 px.
- **One primary button a screen.** Secondary is a chocolate outline; quiet is an underlined word
  for "not now". Call buttons are marks in circles, named for screen readers.
- Separate with hairlines, never shadows. Nothing floats on a shadow.

## 11. Motion

**The line language** (`cloche-ds/tokens/lines.css`). One line runs from the door to every seat and
moves only when something real happens, each movement meaning one thing: Presence (someone talks;
their outline breathes with their voice), Connection (someone is let in; the line closes around
their seat once their key is ready), Shift (the key changes; one soft pulse), Direction (a knock;
a short line from the door to the host), Cover closed (everyone steps out; the line draws back and
the cover closes). Lines draw and settle and never blink; when nothing happens nothing moves;
motion is never the only signal; in big rooms only the speakers animate.

- Draw 400–900 ms `cubic-bezier(.22, 1, .36, 1)`; state 200 ms; breathe 1.8 s; pulse 1.5 s
  `cubic-bezier(.45, 0, .2, 1)`; stagger 90 ms.
- `prefers-reduced-motion` and still mode show the end state and skip the drawing; a pulse is told
  in words alone.
- Between screens the cloche draws in once on the ground over "Settling in…": the plate, then the
  cover closing over it, then the knob (`Curtain.tsx`). The empty room shows the same cloche, still.
- *Superseded 2026-12-03:* the two ambient tiers, the breathing arch window, the fog, the
  three-band curtain between pages and the scroll choreography of the pochoir system. The site
  pages keep their current motion until they move to Lines.

## 12. Imagery

- The pochoir plates are demoted to a few accent spots on the website: at most one a page, never in
  the room, never behind text or faces. Nothing new is drawn in that style; the files stay in
  `cloche-ds/assets/` while the shell imports them.
- The line and the marks are the picture. No people, no photographs, no AI-generated people.
- Alt text names what a picture shows, in the house voice. Decorative art takes `alt=""`.
- Never: locks, keys, padlocks, shields, badges, binary, circuits, hooded hackers, stock office
  photos, handshakes, people staring at laptops. (The key-ready mark is a line drawing of an event,
  not a security picture, and appears only at 24 px beside words.)

## 13. People in the room

- A seat is a 12 px-round tile on `--cl-seat`. Its hairline outline sits 4 px out, in the gutter,
  never over the face. A person with their camera off shows their initial; the seat says so in words.
- The outline is missing until that person's key is ready, and the seat says "Joining" meanwhile.
- Speaking warms the outline to the accent and lets it breathe with the voice.
- In Who's here, your own row says "You" once (not "You · You"). Names are at least 12 px.
- Fifty seats must stay smooth; in a big room only the speakers' lines move.
- *Superseded 2026-12-03:* the sculpted letter on a disc and the rose-and-sage fog.

## 14. Marks and the privacy mark

- **Marks** ([cloche-ds/marks/](cloche-ds/marks/)): every mark is one circle (radius 9 on a 24
  grid), cut, turned or crossed by one stroke; 2 px at 24 px, round ends; ring in `currentColor`,
  accent in `--cl-mark-accent`. No filled icons beyond a mark's own dot or half-disc, no emoji.
- **Privacy** is the sealed circle: the cover meets the plate. In the room it says the line is
  encrypted, with words beside it or on tap; its accessible name always states the current state.
- *Superseded 2026-12-03:* the 14 Figma line icons in `icons/` and the three-band half-arch privacy
  mark; the shell keeps them until the room moves to Lines.

## 15. The room

- Laid out like Zoom, so a first-timer already knows where things are; tidier and quieter.
- **The dock** (six always on it): Mic, Camera, Chat, Who's here, Raise a hand, Step out. On big
  screens Share sits on the dock too; on phones it goes behind More. Everything else: small arrows
  beside Mic and Camera, plus More. On phones the dock fades so faces get the space; a tap brings
  it back.
- Step out is one tap, with Come back in waiting a few seconds in case it was a slip.
- Panels (Chat, Who's here, settings) dock beside the stage on wide screens and below it on phones,
  and can pop out into their own window.
- Host tools for one person live on their tile's menu and in Who's here: Pin, Chat with them,
  Rest their mic / Ask them to open their mic, Ask them to turn on their camera, Allow multi-pin,
  Make co-host, Back to the door, and last, in the Leave colour (`--cl-leave`), See them out.
- The sharing notice is a quiet pill bar on `--cl-surface`. First-use hints show once, on a
  limoncello fill with chocolate text.

## 16. Components

Plain CSS on plain elements in [cloche-ds/components/components.css](cloche-ds/components/components.css):
buttons, call buttons, fields, switches, seats, the knock card and the dock, with markup in
`cloche-ds/guidelines/components.html`. The journey is always Getting ready → Knocking → The room
→ Stepped out. The live room's own components are in `client/src/meeting/`; [review/](review/)
renders them with synthetic people. *Superseded 2026-12-03:* the pochoir components (`components/`
and `cloche-ds/legacy/components/`, deleted 2026-12-04).

## 17. Accessibility

WCAG 2.2 AA is the floor: contrast checked by `cloche-ds/tokens/contrast.cjs`; keyboard access to everything; the
focus ring in §8; 44px touch areas; clear accessible names in exact words; no meaning by colour
alone; reflow at 320px and text zoom at 200%; menus use `role="menu"`/`menuitem` with arrow keys,
Escape and focus return; switches use `role="switch"` and `aria-checked`. Every moving thing has a
still version.

## 18. Files

```text
design/
  BRAND.md          this file
  DECISIONS.md      every decision behind this file, dated
  FOLLOW-UPS.md     what the app still has to change to match
  cloche-ds/        the Lines design system (tokens, components, marks, guidelines)
  tokens/           check-vars.cjs (undefined custom properties)
  fonts/            Nunito, its OFL licence, and the woff2 copies in web/
  logos/            the arch wordmark and the half-arch (legacy)
  icons/            14 line icons and the privacy mark's three states (legacy)
  review/           room review harness (real room components, synthetic people)
```

**Retired and removed on 2026-10-06** (in git history only): `design-assets/latch/` (Latch tokens,
specimen, horseshoe heroes, brand elements), `design-assets/latch-design-system/` (the Sanctuary
readme and its SKILL.md), `sites/latch-landing/` (ticket booth and preflight explorations),
`design-kit/` (kit export, drawings, 10-03 references) and `client/src/styles/cloche-tokens.css`
(a hand copy of the kit tokens; the app now imports `design/tokens/tokens.css`; superseded 2026-10-09: the shell reads design/cloche-ds/tokens/ (SHELL-RESTYLE-01 S1)). The 2026-09-20
design-system doc and the voice guide stay in `docs/archive/`, marked superseded. The unmerged `docs/brand-canon` branch is folded into §4–§7 and
left as it is.
