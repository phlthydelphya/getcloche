# Follow-ups: what still doesn't match BRAND.md

The design system was compiled on 2026-10-06 and the app was brought in line the same day (commits
`c2aa44b` to the commit that adds this file). What's left is below: work that needs a decision,
an asset, a feature that isn't built yet, or someone other than the design lane.

## Lines: moving the app to the new design system (2026-12-03)

The design system is now Lines (`cloche-ds/`). Since 2026-12-04 the shell loads only the Lines
sheets and reads only the `--cl-*` roles. Deleted that day, with the owner's approval:
`cloche-ds/legacy/`, the Instrument Sans and Fraunces faces in `fonts/` (and `fonts/fonts.css`),
the pochoir `components/`, `prototypes/texture-spike/`, the shell's `--latch-*` and `--shell-*`
alias layer, `styles/ds-dark.css` (and its test), `styles/texture.css`, the unused resting camera
(`RestingCamera.tsx`, `SculptedInitial.tsx`) and `tokens/verify.cjs`; contrast is
`cloche-ds/tokens/contrast.cjs`. Left over: the legacy `logos/` and `icons/`, which were not part of
that approval.

- **Landing:** in Lines on main since 2026-12-04, its face Nunito from
  `cloche-ds/tokens/fonts.css`. Its colours are the `--cl-*` roles since 2026-12-04, so its dark
  page is the avocado; the fruit cards and chocolate bands keep one colour in both themes and name
  it from the palette. The night stage's drawing in `Landing.tsx` still inks in literal cream.
- **Shell tokens:** done 2026-12-04. `client/src/styles/cloche.css` loads the Lines sheets
  (fonts, colors, typography, space, lines; not base.css) beside the legacy ones, so moved screens
  can read `--cl-*`. The shell's own `color-scheme` blocks win over the Lines `:root` one and
  follow the device the same way; the build lowers `light-dark()` through them. The landing now
  takes Nunito from there. `cloche.css` also loads `cloche-ds/components/components.css`; the
  legacy display class it would have clashed with went with the paper sheet (`ds/paper.css`,
  deleted 2026-12-04). Later on 2026-12-04 the legacy sheets and the alias layer went: the shell
  loads only the Lines sheets.
- **Getting ready:** in Lines since 2026-12-04 (`legacy/PreJoin.tsx`, `legacy/prejoin.css`),
  with the board's copy (owner's choice): the seat, four call buttons, a Settings or Camera effects
  panel, "Your name". The app's effects stay independent switches plus Follow, not the board's
  single choice. The board's guide line and card moves are ported (`pages/guideLine.ts`, wide
  screens only, as on the board; none in Still motion). The share sheet's inside (SharePanel)
  follows the RoomInvite board (`legacy/share-panel.css`), on Getting ready and in the room. InkDots and the `newRoom` quotes, which
  only the old screen read, are deleted (owner, 2026-12-04).
- **The doorways:** in Lines since 2026-12-04: Knocking (`WaitingDoor`), the endings
  (`EndingDoor`), Not found, Offline and the other recovery pages (`OfflineLayout`), Password and
  Host pass all stand on `doorways/DoorwayFrame.tsx`, each with its board's mark drawn on a fruit
  disc and the Lines buttons. Knocking and the endings draw the boards' guide line
  (`pages/guideLine.ts`, which now laps a disc as well as a box), seen live on the stepped-out
  ending. The room's RecoveryCard (a line dropped, a full room, the meeting ended and the rest)
  stands on the same frame since 2026-12-04, each with its board's disc. Left over: the boards'
  card moves on Knocking and the endings.
- **How it works, Transparency:** in Lines since 2026-12-04, with the app's copy: the landing's
  header, footer, type and band (`pages/landing.css`), their own cards and lists in
  `pages/info/info.css`, a mark on a chocolate badge in place of the photo stills. Since
  2026-12-04 both draw the boards' guide line (landingJourney.ts, started by `InfoShell`, from the
  hero's badge to the footer's wordmark, with the chapter pill), their card moves, and their
  interludes: "Follow one frame" (the frame flies through the machines) and "When the room
  closes" (the records leave the cleared table). The owner asked for two characters: How it
  works is mechanical (tight corners on its line, each move counted in clicks with round() on a
  straight rail, a belt that indexes between the three parts, gates that turn a notch at a time)
  and Transparency flows (wide bends, moves on sin() curves that ease in late, a cover that bobs,
  an iris that opens on Never kept). Transparency's logs and limits are cards now, as on the
  board. Moves reach half as far on phones; none in Still motion or with reduced motion. Left
  over: the header's Use cases link and Pull up a chair (the info test allows only plain site
  paths).
- **The room:** in Lines since 2026-12-04 (`meeting/room/room-lines.css`, from the Room and
  PhoneRoom boards), light and avocado dark, checked live on a local Docker stack: the room is the
  ground; seats are rounded pictures with their line out in the gutter (quiet, the accent while
  speaking) and the name on a pill (kept over live video for legibility, where the board's
  placeholder seats set it plain); since 2026-12-04 the header is the board's: the room's name and
  code over "Live · time · head count", the privacy pill in the middle (the sealed circle and the
  state's line; the word stays its text; a round button on phones; it replaces the arch bands of
  the 2026-11-21 ruling, as the Lines boards draw), the Layout menu right; a resting camera shows the person's initial on a fruit disc
  (owner's pick of the boards over the still-life plates, 2026-12-04); the dock is a surface bar of call buttons with Step out
  in the leave colour, the one way out for everyone (owner, 2026-12-04: the host's End meeting
  beside it is gone; with people in the room the host ends the meeting from Step out's choice,
  alone Step out closes the room, and More keeps its End meeting for all); the knock card, panels, Layout menu and chat are Lines.
  The paper skin (`room-paper.css`, `relief/`, `scripts/render-room-relief.py`) is gone, and
  since 2026-12-04 the components draw no paper either: no cutout layers, stage mat, plate, lamp
  or shade, and Step out, Let in and the Step out choice's button are plain Lines
  buttons. Since 2026-12-04 the seat line is a drawn path (`VideoTile` SeatLine), not the CSS
  outline: two halves from the stem round to the top, closed once the privacy mark says verified
  and open again if the keys are lost, the accent and breathing while the person speaks. The five
  line events follow real triggers: Presence the speaking flag; Connection the stem and the seat
  line on a verified mark; Shift the mark's `data-epoch`; Direction the knock card; Cover closed
  the ending's disc drawing its cover on. Left over: the UI has no per-member key
  acknowledgement (that lives in app.js), so a seat closes on the room's verified mark rather
  than on its own frame key; the speaking width breathes on a timer, not with the audio level. Since
  2026-12-04 the dock's words stand under each call button on a stage of 860 px and more (the
  board's 64 px buttons, the state's colour on the 40 px disc, the word in 11 px; the whole bar is
  799 px, host or guest); below that they close with Step out's word and the tips say them, and on
  the wide stage only Share screen keeps a tip, for its reason when it's off. Since 2026-12-04 the
  header ends in the board's Share this room (the let-in mark and the words from 1180 px, the mark
  alone below, left to More on phones), for those who may share; it toggles the same panel as
  More's item. The privacy pill's line now ends in an ellipsis on a narrow header; before, it kept
  its whole line and ran over the Layout menu below about 900 px.
- **The grid rule** (approved by the owner, 2026-12-04): the gallery's gutters are the rule's
  since 2026-12-04, 16 px between seats and 32 px between rows (`GalleryView.tsx`,
  `gridOptimizer.ts` takes the two gaps apart). Since 2026-12-04 the rule is drawn
  (`meeting/layout/GridRule.tsx`, measured from the seats on the page in Gallery and Dynamic): the
  door mark on a 56 px door side (28 px on a phone), the spine, a rib under each row and a stem to
  each seat; ribs let go while seats move; one pulse on each key change after the first (it reads
  only the privacy mark's `data-epoch`, through `meeting/layout/roomKey.ts`); a short accent line
  out of the door while a knock card is up. Left over: the room says nothing in words when the key
  changes, so under reduced motion the pulse is silent (the room code's card already says the
  code changes); the speaker and screen-share strips draw no rule yet.
- **Icons:** done 2026-12-04. Nothing drew the Figma icons or the hand-drawn marks any more, so
  `ds/Icon.tsx` and `ds/svg.ts` are gone and `ds/Mark.tsx` is the one Lines mark (a file from
  `cloche-ds/marks/` in a `.cl-mark` box), used by Getting ready, Knocking and the reading pages.
  The landing keeps its own weighted marks (it draws moon, sun and more, which the folder lacks).
  `cloche-ds/assets/figma/` is no longer read by the app; it stays because
  `scripts/render-icons.cjs` and `client/src/icons.test.ts` read its arch.
- **Wordmark:** done 2026-12-04. The Lines lockup is drawn as `cloche-ds/logos/cloche-wordmark.svg`
  and `ds/Wordmark.tsx` is the one name component everywhere (brand/ClocheWordmark.tsx is gone);
  counsel's clearance note in BRAND.md §2 still applies before public use.
- **Dark theme:** the avocado dark replaces the shell's forest and plum dark screen by screen;
  check each moved screen in both themes.

## Working rules for these changes

- UI work touches `client/src/{pages,layouts,meeting,styles,brand,routes}/**`, `client/index.html`,
  `client/public/**` and `design/**`. In `client/src/legacy/` and `client/src/admission/`, markup,
  CSS and copy only, never logic. Never the security and media core (`client/crypto-worker.js`,
  `client/app.js` logic, `mls-wasm/`, `meet-signal/`, `client/pkg*`).
- Keep light and dark, Still motion and reduced motion working. Phone width: 16px gutters, no
  sideways scroll.
- Before handing back: `npm test`, `npm run typecheck`, `npm run test:shell`,
  `npm run test:scripts`, `npm run check:privacy`, `node design/cloche-ds/tokens/contrast.cjs`,
  `node design/tokens/check-vars.cjs`. Update tests that pin copy BRAND.md changed.

## Owner decisions

- [ ] **Getting ready now follows board 1 of the "Cloche guest knock flow" canvas**
  (https://claude.ai/artifact/Fz13HhMig1ZazJTegWw7t1, owner, 2026-10-06), scaled to fill the
  window. Still open:
  - It changes logic in `client/src/legacy/preJoinMedia.ts`: camera and mic start resting, the
    Reduce background noise switch, and the speaker list. The working rules above keep `legacy/`
    to markup, CSS and copy, so this needs the Head PM's review (yellow lane).
  - The chosen speaker plays Test sound and the call: the room points every audio element the
    call adds to `#grid` at it (`client/src/legacy/speakerSink.ts`). There's no speaker picker
    inside the room yet.
  - Mirror my video flips only the preview, not your own tile in the room.
  - The host now types a name too, and Start waits for it (owner, 2026-10-06). It shows on the
    host's own row in Who's here only. Guests still never learn the host's name, and the call's
    own label for the host stays "Host" (`client/app.js:42`): carrying the host's name to the room
    is a change to what the encrypted protocol sends, so it is red-lane work for its own plan.
  - Phones (owner, 2026-10-06): the controls are a bar along the bottom of the screen (camera,
    mic, background, settings) instead of the board's toolbar on the preview; settings opens as a
    sheet above it; Knock, Start and Bring someone in stay in the page under the name.
  - The host's Invite is now "Bring someone in", a quiet text action, so Start is the screen's
    one filled button (BRAND.md, Space and shape; Vocabulary).
  - A little scene is drawn but not built, so its button shows disabled.
  - The header keeps the board's shield and "Private media. Plain boundaries.", which BRAND.md §14
    retires (no shields). Owner to rule.
  - Boards 2 to 4 (Knocking, Let in, Not this time, Knock ran out, Stepped out) are not yet checked
    against the app.
  - **Laptop-height fit, picked by the owner on 2026-10-06** from five measured test variants:
    the step dots share the header's line, "Not quite ready?" sits under Knock, the headline is
    64px (the board draws 84px) and the preview is 16:10 (the board draws 4:3), with tighter panel
    rows. Measured in headless Chromium: 1.37× at 1920×1080 and 0.95× at 1440×790, where the board
    as drawn was 0.87×. Phones keep the board's 4:3 and the folded toolbar.
- [ ] **Endings, two rulings.** On 2026-10-06 the design lane recorded the step-out title as
  "There doesn't seem to be anyone around?" (commit `462f5b3`). The owner's later answer in the
  design-system session splits the endings by situation (BRAND.md §6): stepping out is "The
  room's quiet now. Thanks for being here."; a room that's gone is "There doesn't seem to be
  anyone around." The app follows the later answer. Confirm.
- [x] **The rose serif line under pre-join headlines** ("A quick hello to your camera and mic…",
  `client/src/legacy/PreJoin.tsx`) came from the knock-flow canvas. BRAND.md allows one serif beat
  per screen plus margin notes; decide whether this line is a margin note (keep) or body text
  (set it in sans). Settled 2026-10-06: the owner made it a margin note. On wide screens it reads
  "A quick hello to your camera and mic", sits over the settings panel, and the curl arrow is its
  full stop; "Then make yourself at home" is gone. On phones, where the panel and the curl are
  folded away, it stays under the headline with a full stop.
- [x] **Waiting line** `WAITING_EARLY` in `client/src/admission/guest.ts` reads "You've knocked.
  Someone inside will let you in." since `efa8dc10`, the wording proposed here.
- [ ] **Name and mark clearance** with counsel: "Cloche", the arch lockup (which the 10-03 ruling
  had excluded), and when the ™ may return.
- [x] **Image provenance**: the illustrations (`design/imagery/` until `5ac76c5c`, now
  `design/cloche-ds/assets/illustrations/` with web copies in `assets/web/`: the header plates
  and the still-life sets) are the owner's own digital art (owner, 2026-12-04). Since 2026-12-04
  the app ships none of them, nor the paper fibre scan (`assets/texture/paper-fibres.png`), so
  the public site serves no illustration today.

## Not built yet (copy and design are ready in BRAND.md)

- [x] **How it works page**: built (`pages/HowItWorks.tsx`, `/how-it-works` before `:roomId`), in
  Lines since 2026-12-04, linked from the landing's header and footer. The "what the service can
  see" list was dropped on purpose (`info.test.tsx` checks it stays gone).
- [ ] **The joining moment**: "I think we're alone *now*" for the first person into an empty
  room only, a greeting for later arrivals (BRAND.md §6).
- [ ] **Host tools on tiles and in Who's here**: built (`legacy/LegacyRoom.tsx`, each person's
  menu) in BRAND.md's words since 2026-12-04: Make or Remove co-host, Can pin up to 9, Rest their
  mic, Back to the door, and last, in the leave colour, See them out. Still owed: Ask them to open
  their mic and Ask them to turn on their camera, which need a new message in the encrypted
  protocol (red lane); and what the guest then reads (BRAND.md: "You're back at the door.",
  "You were seen out."), which lives in `admission/guest.ts` (red lane).
- [x] **Raised hand and reactions**: built (the dock's Raise a hand and React, the hand on a
  seat's name pill, reactions over the picture); the browser smoke covers both. The paper-era
  bounce and mustard-wash plates are moot in Lines.
- [ ] **Teachers tag and paid-room organisation name and logo** beside the wordmark (BRAND.md §8).

## Assets and art

- [ ] **The figure scenes** for the arch window: inside a warm room looking out, friends (the
  horseshoe and sculpture figures, `design/imagery/figures/`) peeking in before a surprise,
  re-tinted to sage, rose and deep green with a mustard accent; no faces (BRAND.md §12).
- [ ] Component previews in `design/components/*/preview.html` were patched, not redrawn; redraw
  them from BRAND.md when the figure scenes land.

## Checks someone else must run

- [ ] **Vet the numbers** (Evidence mandate): re-run `node design/tokens/verify.cjs` and
  `node scripts/contrast.cjs` and confirm the mustard ramp, the dark stage and moss-on-stage. (superseded 2026-10-09: the shell reads design/cloche-ds/legacy/tokens/ (SHELL-RESTYLE-01 S1))
- [x] **Browser smoke** (`npm run test:browser`, `npm run test:shell-browser`) on a Docker stack:
  both pass on 2026-12-04 against the meet-signal image built from design/lines-getting-ready
  (on 127.0.0.1:18090, beside a local jvb; HTTP_PORT must name the same port). The shell smoke
  waited for one of six random margin quotes on the unknown-room page; it now waits for the
  page's headline.
- [ ] **Fog at 50**: fifty resting tiles drawing the fog stay smooth (product picture open item).
- [x] **Docker image**: the web stage copies `design/` (`meet-signal/Dockerfile`). Built from
  design/lines-getting-ready on 2026-12-04 (local tag latch-lines-check-meet-signal, 57 MB); the
  Lines assets are in /app/client.

## Outside this folder

- [ ] Point `CLAUDE.md` and `AGENTS.md` at `design/BRAND.md` for anything visual or verbal, beneath
  the product picture (both files change together; owner).
- [ ] Update the live product picture where it now differs: the resting-camera initial is the
  sculpted sans letter on a disc, not serif; the endings split by situation.
- [ ] `client/app.test.cjs` feeds old outcome strings in as fixtures (cosmetic); `scripts/gate.test.cjs`
  names `design-assets/logo.png` as a sample path (cosmetic).
