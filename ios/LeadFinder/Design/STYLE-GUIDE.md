# LeadFinder iOS style guide — iOS 6 monochrome

Since 2026-12-14 the app has the look of the office wall display
(`bridge/hub/web/`): iOS 6-era skeuomorphism in graphite. Dark linen behind
everything, panels raised off it or pressed into it, engraved labels,
off-white type, glossy physical buttons, split-flap numbers and dot-matrix
readouts. **No colour except small status lights.**

The pieces live in `Design/Skeuo/`. `SkeuoGallery.swift` shows every one of
them. Render it on the Mac with:

```
open -n <LeadFinder.app> --args -snapshot /tmp/g.png -snapshot-delay 3 -skeuo-gallery YES
```

Give every flag a value: a bare flag makes AppKit treat the next path as a
file to open, and then no window appears.

## Principles

1. **Native first.** Keep `List`, `Form`, `Section`, `NavigationStack`,
   `Button`, `Toggle`, `Picker`, `TextField`, `Label`, sheets and menus, and
   only give them a style. Build a custom view only when no native control can
   do the job. So far that's just flip numbers, dot-matrix text and status
   lights.
2. **Monochrome.** Text is `Skeuo.ink`, `inkSecondary` or `inkTertiary`, or
   the matching `Theme.primaryText` / `secondaryText` / `tertiaryText`.
   Surfaces are the graphite ramp. Colour may appear in exactly three places:
   - a `StatusLight`;
   - a destructive or error label (`Skeuo.ledRed`, `Theme.danger`);
   - the tiny dot inside `BadgeChip`, which it draws itself.
3. **Depth means something.** *Raised* means touchable or a container: cards,
   buttons, bars. *Recessed* means a value or an input: stat strips, text
   fields, read-outs. Don't recess a button, and don't raise a number.
4. **Texture is quiet.** The linen and the gloss are subtle. Never add blur,
   materials (`.ultraThinMaterial`, `.bar`), extra shadows, or gradients of
   your own. Use the provided surfaces.
5. **Use flip and dot-matrix sparingly.** They work because they're special.
   Use flip numbers only for a screen's headline numbers, at most about 6 on a
   screen. Use dot-matrix only for clock-like things (a time, a countdown) and
   one ticker. Ordinary numbers stay ordinary `Text`.
6. **Change only the look.** Never change behaviour, data, wording, navigation
   or layout structure while restyling.

## Building blocks

| Need | Use |
|---|---|
| Screen backdrop (ScrollView, VStack screen) | `.skeuoBackground()` |
| List / Form backdrop | `.skeuoList()` on the List/Form |
| Row in a List/Form | `.skeuoRow()` on the row |
| Card / container | `.card()` (already a raised panel) or `.skeuoPanel()` |
| Value strip, read-only box | `.skeuoWell()` |
| Main action on a screen (one) | `.buttonStyle(.skeuo(prominent: true))` |
| Other buttons | `.buttonStyle(.skeuo)`; small inline: `.skeuo(compact: true)` |
| Destructive button | `Button(role: .destructive)` + `.buttonStyle(.skeuo)` → red label |
| Toggle | `.toggleStyle(.skeuo)` |
| Segmented picker | native `.pickerStyle(.segmented)` (styled globally) |
| Text field outside a Form | `.textFieldStyle(.skeuo)`; inside a Form: native |
| Section header | `SkeuoSectionHeader("Title")` |
| Small caps label / stat caption | `Text("Sent today").skeuoLabel()` |
| Card / screen title on a panel | `.embossed()` |
| Divider in a custom stack | `SkeuoDivider()` (List rows keep native separators) |
| State (ok / needs a look / broken / idle) | `StatusLight(.ok / .attention / .error / .off)` |
| A coloured badge or status word | `BadgeChip(text:tint:)` — ink text + tint dot |
| Headline number | `FlipNumber("23")`, or `SkeuoStat("Sent today", value: "23", suffix: "of 40")` |
| Row of headline numbers | `HStack { SkeuoStat… }.skeuoWell(padding: 14)` |
| A time or countdown | `DotMatrixText("4:12", size: 22).dotMatrixPanel()` |
| One scrolling status line | `DotMatrixTicker(items: […])` |

Nav bars, tab bars, segmented controls and nav titles are styled app-wide by
`Skeuo.installAppearance()`, which `LeadFinderApp.init` calls. Don't add
`.toolbarBackground` or `.toolbarColorScheme` per screen. Delete the existing
`.toolbarBackground(Theme.card, for: .navigationBar)`.

## Mechanical migration: old code → new code

Apply these in every file under `Features/`:

| Old | New |
|---|---|
| `.background(Theme.background)` on a screen's root | `.skeuoBackground()` |
| `.scrollContentBackground(.hidden)` + `.background(Theme.background)` on a List/Form | `.skeuoList()` |
| `.listRowBackground(Theme.card)` | `.skeuoRow()` |
| `.buttonStyle(.borderedProminent)` (+ `.tint(Theme.accent)`) | `.buttonStyle(.skeuo(prominent: true))`; drop the tint |
| `.buttonStyle(.bordered)` | `.buttonStyle(.skeuo)` (`.controlSize(.small)` → `.skeuo(compact: true)`) |
| `.buttonStyle(.plain)` on rows and cells | leave it |
| `Toggle(…)` | add `.toggleStyle(.skeuo)` |
| `.foregroundStyle(Theme.emerald / .violet / .sky / .orange / .rose / .amber / .slate / .accent / .positive / .warning)` on **text or icons** | `Theme.primaryText` or `secondaryText`; if the colour meant a state, add a `StatusLight` before it |
| `.foregroundStyle(Theme.danger / .red)` on an error message or destructive label | keep |
| `.background(Theme.accent.opacity(…), in: …)` or any tinted fill | `RecessedWell(shape: …)` (a value) or `RaisedGloss(shape: …)` (touchable), as `.background(…)` |
| `.background(Theme.cardRaised, in: Capsule())` | `.background(RaisedGloss(shape: Capsule()))` if tappable, else `RecessedWell(shape: Capsule())` |
| `.background(Theme.warning.opacity(0.12), …)` warning box | `.skeuoWell()` + `StatusLight(.attention)` before the text |
| `.background(.bar)` / `.background(.black.opacity(…))` | `.background(RaisedGloss(shape: Rectangle()))` for a bar, `RecessedWell` for an overlay |
| `.tint(Theme.accent)` | leave it (accent is now pale ink) |
| `.tint(<some colour>)` on a ProgressView / Gauge | `.tint(Skeuo.ink)` |
| Hand-made `Rectangle().fill(Theme.hairline).frame(height: 1)` dividers in stacks | `SkeuoDivider()` |
| Section header `Text("…")` styled with font/foreground | `SkeuoSectionHeader("…")` |

`Theme.*` tokens already point at the new palette. Everything above is about
removing hues and adopting the surfaces, not about re-picking colours.

## Where the special pieces go

- **Home dashboard** (`Features/Home/StatCards.swift`, `DashboardView.swift`):
  the stat cards become `SkeuoStat` tiles in a `.skeuoWell()` strip, with flip
  numbers.
- **Auto outreach** (`Features/Leads/AutoOutreachPanel.swift`): show sent
  today / cap and replies with `SkeuoStat`. Show the next-send countdown with
  `DotMatrixText` in a `.dotMatrixPanel()`. Show the line's state with a
  `StatusLight`.
- **Finances** (`Features/Finances/`): the report's headline totals at the
  top of each tab become `SkeuoStat` (dollar values as strings, e.g. "$4,250").
  Table rows stay plain `Text`.
- **Schedule / bookings**: day headers become `SkeuoSectionHeader`. A booking's
  time can stay `Text`. No dot-matrix in lists.
- **Messages**: chat bubbles stay simple. Outgoing is a raised graphite
  bubble (`RaisedGloss`), incoming a recessed one (`RecessedWell`), both with
  ink text. Don't put any flip or dot pieces in conversations.
- **Badges**: `BadgeChip` is already monochrome with a tint dot. Leave its call
  sites alone.

## Don'ts

- No new colours, hex values, gradients, shadows, materials or fonts.
- Don't wrap native List rows in custom backgrounds beyond `.skeuoRow()`.
  Don't replace a `List` with a `ScrollView` + `VStack`.
- Don't touch `Store/`, networking, models, `Design/Skeuo/` (ask instead),
  wording, accessibility labels, or navigation.
- Don't add a ticker or dot-matrix text to more than the places listed above.

## Checking your work

Both targets must build:

```
cd ios
./generate.sh   # only if you added a file
xcodebuild -project LeadFinder.xcodeproj -scheme LeadFinder -destination 'generic/platform=iOS Simulator' -derivedDataPath /tmp/dd-ios-$NAME build
xcodebuild -project LeadFinder.xcodeproj -scheme LeadFinderMac -derivedDataPath /tmp/dd-mac-$NAME build
```

To look at a page, render it with the Mac app (pages: leads, followUp,
agents, messaging, booked, schedule, finances, portfolio):

```
open -n /tmp/dd-mac-$NAME/Build/Products/Debug/LeadFinder.app --args -snapshot /tmp/$NAME-leads.png -snapshot-delay 6 -page leads
```

Check each screenshot for:
- no stray colour;
- readable ink on every surface;
- nothing white-on-light (a leftover `.borderedProminent` shows up as that).
