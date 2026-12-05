# Decisions behind BRAND.md

Every rule in [BRAND.md](BRAND.md) traces to a line here. Owner answers were given one question at a
time in a Claude Code session on 2026-10-06, each with a recommendation and its alternatives; where
the owner gave no preference, the recommendation was taken and is marked so. Contrast figures come
from `node design/tokens/verify.cjs` at the commit that adds this file (52 of 52 pairs pass;
a mutation that lightens `muted` to `#9aa59c` makes it fail with exit 1). (superseded 2026-10-09: the shell reads design/cloche-ds/tokens/ (SHELL-RESTYLE-01 S1))


## Settled before this session (10-05 owner direction / product picture)
- Type: Instrument Sans + Fraunces italic; headlines heavier; accent levelled with font-size-adjust ex-height .519
- Radii: DS scale 10/12/16/20/pill/round; drawings' 3-8 px out
- Rose light #855148
- Light/dark follow the device
- Room laid out like Zoom
- Resting camera: fog + serif italic initial, "Camera resting" (the initial was changed on 2026-10-06 to the sculpted letter on a disc, Round 6)
- Approved lines: "A room with a *you*"; "The name you actually like" (struck "The name you answer to"); "I think we're alone *now*"; "There doesn't seem to be anyone around."

## Round 1: identity
- Public name: Cloche everywhere, through one name component; no ™ until counsel clears; Latch = internal codename only
- Mark: three-band arch (sand/canyon-clay/moss) lockup; overrides 10-03 no-arch rule; flag for counsel
- Master metaphor: a home and its host (kitchen table). Retire sanctuary, ticket booth, preflight, noren as brand language
- Home: one top-level design/ folder (BRAND.md, tokens.json -> tokens.css, components, assets); everything else deleted (superseded 2026-10-09: the shell reads design/cloche-ds/tokens/ (SHELL-RESTYLE-01 S1))

## Round 2: voice
- Personality: glad host with a raised eyebrow. Warm by default; cheek only in getting-ready, waiting, empty and goodbye moments; max one wink per screen; never in privacy copy, problem messages or host actions
- Narrator: "we", the host. Never the brand name inside a sentence
- Borrowed lines: keep "A room with a *you*", "I think we're alone *now*", and "When your private party needs a party line". Retire "Signed, sealed, delivered", "Sealed with a kiss", Cheers line, and the rest
- Privacy on screen: quiet always-present mark that changes with live state; tap reveals "Settling in…" / "Encrypted" / "Private line lost". Front page: one plain line "Encrypted, so what's said in the room stays with the people in it." Technical page may say end-to-end

## Round 3: vocabulary
- Host mic: "Rest their mic" (open) / "Ask them to open their mic" (resting); screen reader keeps exact "Mute <name>"
- Move people: "Back to the door" (return to knocking) + "See them out" (removed, last, danger colour). Guest sees "You're back at the door." / "You were seen out." Never names the host
- Endings by situation: stepped out -> "The room's quiet now. Thanks for being here." + come-back-in button for a few seconds; room not here / closed -> "There doesn't seem to be anyone around." + "Open a room"
- "I think we're alone *now*": first person into an empty room only; later arrivals get a who's-here greeting

## Round 4: colour
- Palette: Cloche kit palette is canon (owner). Latch ivory/forest/clay tokens retired
- Owner addition: a medium-dark mustard palette joins the kit
- Mustard ramp (contrast checked by verify.cjs; not yet vetted by a second person): mustard #a67c22 / dark #c9a24a; mustard-deep (text) #7a5a19 / dark #d6b25e; mustard-wash #efe1bf / dark #4a3f22
- Mustard jobs: "someone wants you" (raised hand, knock waiting, unread badge, first-use hint, caution status); art and illustration; teachers-edition tag (a badge, not a re-tint, since editions share one palette)
- Focus ring: 2px ink ring with paper-coloured gap; stage-ink on the dark stage
- Stage: always dark
- Editions: one palette for all; paid rooms add the organisation's name and logo; Latch teal wardrobe retired

## Round 5: type and shape
- Serif accent: max one italic beat per screen, on the headline, in rose. In the room only the goodbye card (the fog initial became sans, Round 6). Never body, buttons, nav. Margin notes allowed on website and getting ready
- Spacing: one 4px scale 4/8/12/16/20/24/32/40/48/64/96; kit's 5px values rounded to the nearest step
- Type scale: kit scale on website and getting ready; in the room panels top at heading 25, text 16/14/13/12; nothing under 12px on screen

## Round 6: imagery and the privacy mark
- People: drawn as the sculpted letter on a disc over the fog (as in the room review). Replaces the italic serif initial; no faces or vector portraits
- Knock-on: the in-room serif exception now covers only the goodbye card (round 5 rule updated)
- Control size: 36px look (38 Come in, 34 chips; 40 on phones) with an invisible 44px touch area on touch devices (owner chose B after the side-by-side)
- Imagery (owner, re-asked with visuals): the arch-shaped window frame. Inside it, the horseshoe forms and the sculpture figures stand for people, posed in scenes like friends about to surprise someone: peeking through a friend's window, watching them for a moment before the surprise. The horseshoe art is kept (not retired) in this new role. Forms never get faces
- Privacy mark (owner, re-asked with visuals): small three-band half-arch; outlined while settling in, bands fill once keys are in place, a band breaks when the private line is lost; tap for words; shield icon retired. On the dark stage the moss band shows as sage

## Round 7: motion
- Two tiers: controls quick (150ms buttons, 220ms menus, 320ms panels); ambience slow (fog drift, arch-window breathe 16s, page arrivals, small bounce on reactions and raised hands). Still mode and reduced motion stop all of it
- Transition screen: Latch hug retired; the three arch bands draw in once (sand, clay, moss) with "Settling in…"; Still mode shows them drawn

## Round 8: cleanup
- Scope: full. One design/ folder; move still-used fonts and art into it; re-point the @latch alias (client/vite.config.ts, client/tsconfig.json) and scripts/contrast.cjs, scripts/check-privacy.cjs; delete design-assets/, sites/latch-landing/, old design-kit/ material, docs/design/2026-09-20-latch-design-system.md and docs/design/latch-voice.md. Engineering design docs in docs/design stay. Owner OK for the out-of-lane paths
- This pass: source of truth first; app alignment is a follow-up fix list
- Imagery point of view: inside, looking out. From inside the warm room we catch the friends (horseshoe and sculpture figures) peeking in at the window, mid-giggle, about to surprise; the person inside is about to be delighted
- Figure colour: re-tint into the Cloche palette (sage, rose, deep green figures); mustard replaces the old tan sphere as the warm accent
- Delivery: commit locally on design/final-touches, no push
- docs/brand-canon branch: fold surviving rules (honesty rules, never-list, claims we can't make yet) into BRAND.md; leave the branch untouched
- Main action: one filled deep-green button per screen (Open a room, Come in); everything secondary is the underline-reveal text link; dock controls stay round icon buttons
- Front-page headline: "Conversations belong to the people in *them*." (owner's 09-27 choice, re-confirmed); plain encryption line under it; tagline "Built to hold a conversation, not to store one." (footer, how-it-works)

## Carried over without a new question

These came from earlier owner-approved sources and didn't conflict with anything above.

| Rule | Source |
|---|---|
| Vocabulary table (knock, let in, not now, not today, guest outcome lines, bring someone in, who's here, settling in, lost line, page didn't load) | Brand canon §7 (owner fixes of 2026-09-27), `docs/brand-canon` @ `fcd77ac` |
| Banned words, "Encrypted" not "end-to-end", problem messages say what happened then what to do, exact words for screen readers | Brand canon §6 |
| Honesty rules, the never-list, claims we can't make yet, what-the-service-sees paragraph | Brand canon §2 and §5; product picture "The core" and Features |
| Room size wording (never 8; any number is the cap in `limits.go` on `main`) | `CLAUDE.md` room-size ruling, 2026-10-05 |
| Front page proof lines and the encryption line | Brand canon §4 |
| North star, the core three, editions, dock contents, phone dock fade, step-out undo, panels, first-use hints, host tools on tile and in Who's here | Product picture (rev 42, 2026-10-05) and owner direction 2026-10-05 (`design-kit/README.md` §3) |
| Palette values, washes, fog colours, radii, arch window, icon set, component specs | Cloche DS export of 2026-10-05 (`design-kit/design-system/`) |
| Scrollbars hidden until needed, 8px pill | Owner, UX-01 ballot Q4a, 2026-09-27 |
| Stage colour values | `design-assets/latch/tokens.css` (`--latch-stage*`), kept for the always-dark stage |
| Dark stage `#1b211d`, dark stage border `#7a8f82`, `moss-on-stage` `#7f9d89`, the arch draw (proposed at 900ms, set to 480ms so it fits the curtain's existing 520ms) and the quick ease | New values proposed while compiling, within the owner's decisions above; contrast-checked by `verify.cjs`; tune by eye in the follow-up pass |

## Reconciled with the merged design-lane work (2026-10-06)

PR #7 merged the design lane's own 10-06 work into `main` while this system was being compiled. The
design-system commit was replayed onto `main` (`c2aa44b`) and these calls were made:

| Point | Call |
|---|---|
| Product picture as the "sole source of truth" (owner ruling 10-05, `CLAUDE.md`) | BRAND.md sits beneath it as the design and copy detail; the duplicate mirror in `design/` was dropped in favour of `docs/product/cloche-product-picture.md` |
| `docs/archive/` (the PM archived the 09-20 design doc and the voice guide with superseded banners) | Kept, not deleted; it already stops them competing |
| `client/src/styles/cloche-tokens.css` (a hand copy of the kit tokens, made so Docker could build) | Removed; the app imports the generated `design/tokens/tokens.css`, and the Dockerfile copies `design/` (superseded 2026-10-09: the shell reads design/cloche-ds/tokens/ (SHELL-RESTYLE-01 S1)) |
| Window images in `client/src/brand/art/` (named by moment) | Moved to `design/imagery/` as the canonical files; the duplicates went |
| Step-out title "There doesn't seem to be anyone around?" (design lane, 10-06) vs endings by situation (this session, later) | The later answer is applied; listed in FOLLOW-UPS for the owner to confirm |
| Rose serif line under pre-join headlines (knock-flow canvas) | Left as built; listed in FOLLOW-UPS for the owner |
| Kit spacing names `--space-5/10/15/18/25/28/35/70`, `--wrap-1240` | Moved to the 4px scale, rounding up on a tie (`ad7f6b9`); `check-vars.cjs` now fails on any undefined token (superseded 2026-10-09: the shell reads design/cloche-ds/tokens/ (SHELL-RESTYLE-01 S1)) |
| Scrollbar thumb at rest | `line` measured 1.44:1 on paper, under 3:1; changed to `muted` (5.20:1) |

## Front page theme and main button (owner, 2026-11-26)
- The main button is "Pull up a chair" everywhere it said "Open a room" or "Create a room": the front page (both), How it works, the room-not-here page and the host's Getting ready. While a room is being made the button reads "Settling in…", the vocabulary's word for every wait (owner ruling 2026-11-24).
- The front page carries one theme, the table, in place of the board's several taglines (party line, quieter place, human privacy, conversations that matter, brighter conversations, deserve a room). Headline: "Save a chair for *your people.*", the same on the dark and light pages. The second line now says it is a private video room before the encryption line.
- The three proof lines stay as they were. "When your private party needs a party line" stays an allowed borrowed line but is off the front page.

## Front page scene (owner, 2026-11-26)
- The hero is set over the table scene, the full width of the window: the lamp over the round table, the open door, the coffee and the notebook, plum on the wall fading to forest. It replaces the board's three scrolling columns of cards. The header, the headline, the second line and Pull up a chair sit on the scene's dark wall; the rest of the page is unchanged.
- The scene is a room at night on both pages, so the top of the page keeps the dark page's inks on the light page too, and the scene fades into the page colour below it.
- The art is the owner's landing mockup with its painted-in words, logo, buttons, ashtray, cigarette and card decks taken out, the plum moving to forest toward the lower left, and the half arch pressed into the wax seal. Master: `cloche-ds/assets/illustrations/landing--table-scene.jpg`; web copies from `scripts/render-web-assets.sh scene`.

## Round: Lines (owner, 2026-12-03)
Settled with the owner over 2026-12-03 on the design canvases "Cloche Design System — Lines" and
"Cloche beta — Lines mockups"; carried into `cloche-ds/` the same day, with the pochoir system moved
to `cloche-ds/legacy/`. Each line below changes BRAND.md §8–§16 as marked there.
- Three pillars: Privacy, Hospitality and Presence, reframed around people rather than security.
- The pochoir system is too dark, one-note and empty of people for the product. The interface goes
  neutral and light; the warm-host voice and its metaphors (knock, let in, cover closed) stay; the
  plates drop to a few accent spots on the website, never in the room.
- One minimalist line language. A line moves only for a real call event: a seat's line closes once
  that person's key is ready, a pulse marks a key change, the cover closes when the room ends. Round
  ends, one hairline weight, nothing drawn over faces, reduced motion honoured.
- Palette: a dessert set. Tangerine, limoncello, chocolate browns and whipped cream, with pistachio
  and avocado as the greens.
- The dark theme incorporates more avocado: avocado-skin ground, avocado-shade surfaces, avocado
  for pressed and selected, pistachio secondary text and edges; seats stay espresso. It replaces the
  canvas's night-chocolate dark the same day.
- Marks come from one circle and one stroke, in the manner of minimalist film posters; they replace
  the Figma icons, the three-band arch as a mark, and the hand-drawn squiggles.
- One family, self-hosted; Instrument Sans and Fraunces italic leave with the legacy system. The
  canvas set Figtree; the owner then asked for a rounder sans, and Nunito replaced it (its rounded
  stroke ends match the line's round ends).
- Rejected: cold blueprint and Bauhaus mockups (all-caps mono, square corners, security jargon on
  the surface).
- Proposed and awaiting the owner: the grid rule (spine, ribs, stems; gutters 56/32/16) and the
  beta mockups.
- Correction made on the way in, not an owner answer: the hovered primary button's label is night
  chocolate, since the canvas's chocolate on ripe tangerine measures 3.91:1.
