# inkledger design system

How inkledger looks, feels and is built, for the people and the AI agents who change it.

The rules here are not wishes: `pnpm lint` enforces most of them, and an e2e test guards the others. Where a rule exists because of a past mistake, its **why** is given; keep it when you are tempted to "simplify" it away.

A printable version with live colour swatches and the type scale is in `docs/design-system.pdf`. It is regenerated from the code with `pnpm docs:design-system`.

---

## 1. How to use this document

| You are… | Read | Then |
| --- | --- | --- |
| Building a new page | §2, §5, §6, §8 | Copy `src/pages/Dashboard.tsx`'s structure |
| Adding a component | §3, §4 (with §4.5), §6, §7 | Check §12 before you open a PR |
| Changing colours or type | §3 and the token sources | Run `pnpm theme:tokens`, `pnpm lint`, the e2e |
| An AI agent | All of it, §11 first | Never invent a token, size or colour |

**Sources of truth.** When this document and the code disagree, the code wins: fix the document.
- `src/index.css`: tokens and base styles; its `@theme` is the scale and how tokens map to classes (Tailwind 4, CSS-first).
- `src/components/ui/*`: low-level primitives (shadcn/Radix).
- `src/components/app/*`: the app's own building blocks.
- `scripts/check-design.mjs`: the enforced rules.
- `docs/dev/ux-patterns.md`: interaction conventions, each guarded by an e2e test.

---

## 2. Principles

1. **Calm, warm, data first.** Warm neutrals with one terracotta accent (the user's colour, §3.2). Colour carries data and state, never decoration. The reference is a time-tracker dashboard: one white panel divided by hairlines, not a wall of boxed cards.
2. **Pastel and tone on tone.** Every colour derives from one base hue. Saturated fills were rejected as "too loud", and hue jumps towards pink or lilac as "a costume party".
3. **Minimal is not anonymous.** Character comes from texture (the grain on covers and paper) and one accent, **never from motion**. Hover animations and "fun" movement were rejected; a flat, toneless version was called "anonymous".
4. **Compact by default.** The root font is 14 px (§4.2). Density is a choice the user makes, not a page's.
5. **Everything is the app.** No page, pane or screen with its own look. A separate server page was called "awful and inconsistent". The Outlook pane is a page of the app's build for this reason (§10).
6. **Every screen has a way back**, and going back returns to where you were (state and scroll).
7. **Say what happens.** Copy describes what will happen and how to undo it, never the internals (§9).

---

## 3. Colour

### 3.1 Tokens, never values

Colours are CSS variables holding HSL triples (`--primary: 16.5 71.7% 78%`). Tailwind maps each one to a class with alpha support: `bg-primary`, `bg-primary/40`, `text-muted-foreground`.

| Never | Use |
| --- | --- |
| Hex in components (`#B5562F`) | A token class (`text-primary-strong`) |
| Tailwind's palette (`bg-red-500`, `text-gray-600`) | A semantic token (`bg-danger-soft text-danger`) |
| `bg-white`, `text-black` | `bg-card`, `text-foreground` |
| A new CSS variable used directly | Register it in `src/index.css`'s `@theme inline` as `--color-name: hsl(var(--name))`, or the class generates nothing (the lint checks this) |

### 3.2 The palette is derived

The user picks one base colour (Settings → Appearance, stored as `settings.theme_color`; the default is terracotta `#B5562F`).
- `src/lib/theme/derive.ts` derives the whole light and dark palette from it in OKLCH, staying within 12° of its hue.
- `src/lib/theme/apply.ts` writes it at run time.
- The defaults in `src/index.css` between `@theme-derived:start` and `@theme-derived:end` are generated with `pnpm theme:tokens`. Never edit that block by hand.

`src/lib/theme/derive.test.ts` checks the contrast of every pair that matters, for many base colours: AA text, and focus rings ≥ 3:1. A colour change that breaks contrast fails the unit tests.

**Variant and contrast** (Settings → Appearance; `settings.theme_variant`, `settings.theme_contrast`) are derived from the same base colour, orthogonal to light/dark:
- **Soft** (`standard | soft`): low glare, Solarized-inspired. Surfaces are parchment (light) or warm umber charcoal (dark, never blue: a quieter tint of the warm neutrals, under 0.015 chroma, with less lightness contrast than standard dark), leaning at most 12° towards the base hue and kept under the hue rule's 0.03 chroma floor, so they read as a tint, never an accent. Accents follow the base as usual. Contrast never below AA (text 4.5:1, focus ring and field borders 3:1).
- **High contrast** (`normal | high | system`; `system` follows `prefers-contrast: more`): AAA. Body, accented and state text 7:1, muted text above 7:1, hairlines, field borders, data bars and the focus ring 3:1; the focus outline is 3 px. Soft and high contrast combine.
- State colours (`success`, `warning`, `danger`, `info`) keep their own fixed hues in every look (they carry meaning); soft and high contrast re-solve their lightness.
- `index.html` sets `html[data-variant]` and the resolved `html[data-contrast]` before the first paint; `pnpm theme:tokens` also writes the default colour's high-contrast tokens (`:root[data-contrast="high"]`, `.dark[data-contrast="high"]`).
- In high contrast, translucent text and hairline classes (`text-foreground/80`, `border-border/70`…) are drawn at full strength by `index.css`: never rely on opacity to make text quiet.
- Modules get the active palette through the host's theme (`contrast` and `variant` are in `ThemeState`).
- Forced colors (Windows contrast themes): the system palette wins; bars, chips and controls keep an outline in system colours.

### 3.3 Roles

| Token | Role | Typical classes |
| --- | --- | --- |
| `canvas` | Behind everything (the page's ground) | `bg-canvas` |
| `background`, `card`, `popover` | Panels, cards, floating layers | `bg-card` |
| `foreground` | Main text | `text-foreground` |
| `muted` / `muted-foreground` | Quiet fills / secondary text (AA on card) | `bg-muted`, `text-muted-foreground` |
| `accent` | Hover and selected rows | `hover:bg-accent` |
| `border`, `input` | Hairlines, field borders | `border`, `border-input` |
| `action` / `action-foreground` | The one main action on a screen (the default `Button`) | via `Button` |
| `primary`, `primary-soft`, `primary-strong` | Brand tint, soft fills, accent text and dots | `text-primary-strong` |
| `ring` | Focus ring, always full strength | `focus-visible:ring-2 ring-ring` |
| `success`, `warning`, `danger`, `info` (+ `-soft`) | State: text on its soft fill | `bg-success-soft text-success` |
| `chart-*`, `project-1..6` | Data only: charts, project colours (§3.5) | `bg-chart-focus` |
| `paper`, `tape-1..5`, `string` | The pinboard's notes, washi tape, the red string | pinboard only |
| `cover-*`, `sunset-*` | Grainy covers: focus mode, avatars, illustrations, the sign-in page (never on a page's figures) | `cover-sunset` |

### 3.4 Rules that came from mistakes

- **Project colours are stable per project.** A hash of the project key picks one of `--project-1..6`, never the project's rank in a period, which made colours jump around.
- **Hatched stripes mean one thing only:** tracked but not yet logged (a live timer). Never use them for logged data.
- **No decorative covers** on cards, figures or the issue page. A page's figures are a `StatStrip` (the stat card with a cover and tiles was retired on 3 Nov, as a favourite-card banner was before it: wasted space).
- **No gradients** except the theme's own sunset band on covers and the brand mark. No purple, blue or "AI" gradients.
- **Dark mode is not inverted light.** It has its own derived values. Check both themes, every time, and the soft and high-contrast looks when you touch colour (`e2e/themes.test.mjs`).

### 3.5 Chart colours

Data marks stay pastel and tone on tone (§2), one rule per kind of chart:
- **One series** (one measure, or a split with a single category): `chart-focus`, no legend. The rows of a report table are always `chart-focus`.
- **Split by issue type** (two series or more, `src/components/reports/typeSeries.ts`): `chart-focus` and up to four `chart-tone-2..5`, lightness steps of chart-focus's own hue and chroma (`derive.ts`, `chartTones`; never a new saturated family). The five types with the most hours (ties by name) take them in order; every other type and "No type" are **Other**, in `chart-other`. Any two tones are at least one step (0.08 lightness) apart, since any two may touch when a type has no hours that day; a tone never sits within 0.06 of Other; all stay within L 0.3–0.9. A text legend names every series (colour is never the only cue).
- **Split by project:** `projectColor` (`project-1..6`), the same project the same colour on every page.
- **My work vs. Claude's** (`components/agentActivity/SplitBar.tsx`, one horizontal bar of a timer's or an issue's time): the user's own work in `chart-focus`, Claude alone, elsewhere and away in `chart-tone-2..4`, what isn't known in `chart-other`, time no session measured in `muted`; side by side (`.chart-seg-x`), named by a legend and a headline ("You 40% · Claude 60%").
- **High contrast:** three series before Other (`chart-focus`, `chart-tone-2`, `chart-tone-3`, `seriesSlots` in `src/lib/dataColors.ts`): every mark there stands out at 3:1 on card, canvas and muted, and only three steps of one hue fit that band. The types past the third are Other; in My work vs. Claude's, "away" takes `chart-other` (its own segment and legend line). `chart-tone-4..5` stay defined, unused there. Solid fills, a 2px gap of the canvas between stacked segments (on the left for side-by-side ones, `.chart-seg-x`) and a 1px line of the foreground at 60% (`.chart-seg`, `.chart-swatch`). No patterns in any look.
- Every mark is a class over a token, so it follows a theme switch at once (`e2e/reports-types.test.mjs`).

---

## 4. Type, density, spacing and geometry

### 4.1 Fonts

- **Inter Variable** for text. Its features `cv11`, `ss01`, `ss03` and `calt` give a single-storey a, open digits and a curved l.
- **Inter Tight Variable** (`font-display`) for titles and numbers that headline.
- **No monospace anywhere in the UI**, keys and codes included; the lint refuses `font-mono`. Use `tabular-nums` where digits must line up.

### 4.2 Type scale (the only sizes)

| Class | Size | Use |
| --- | --- | --- |
| `text-display` | 2.75 rem, 600 | One per page at most (big stats) |
| `text-title` | 1.75 rem, 600 | Page titles (`PageHeader`) |
| `text-heading` | 1.375 rem, 600 | Section and dialog headlines |
| `text-body` | 1 rem | Body text |
| `text-body-sm` | 0.875 rem | Dense lists, tables, most UI text |
| `text-caption` | 0.8125 rem | Secondary lines, labels, hints |
| `text-overline` | ≥ 11 px, 600, tracked | Small uppercase labels |
| `text-2xs` | ≥ 11 px, 600 | Counters in pills |

Tailwind's `text-xs`, `text-sm`, `text-lg`… and arbitrary sizes such as `text-[13px]` are refused by the lint. Nothing is ever smaller than 11 px.

### 4.3 Density

Every size is in rem, so density scales the root: compact is 14 px (the default), comfortable is 16 px (`html[data-density]`). Never fix a size in px to "escape" density. The exceptions are hairlines and the 44 px touch target.

### 4.4 Spacing and radius

- **Spacing.** Tailwind's 4 px scale.
  - Gap `2` by default; gap `1` only for dense chip groups.
  - Sections use `p-5 md:p-6` (`PanelSection`).
  - `touch` (44 px) and `target` (24 px) are named spacings for hit areas.
  - `control` (`--control-h`) is the one height of a control in a row: 2.25rem snapped to an even pixel (32 px compact, 36 px comfortable). `Button` (`default`, `icon`), `SegmentedControl` and `PeriodNav` use it with their border inside, so a header's controls share top, bottom and centre in every look (`e2e/header-align.test.mjs`). A group of buttons fills its border with `h-full`; never an `h-9` or a padding that adds to it.
- **Radius.** It comes from `--radius` (0.5 rem):
  - `rounded-sm`, `md`, `lg`, `xl` and `2xl` only;
  - `rounded-3xl` and arbitrary radii are refused.
  - The page panel and dialogs use `rounded-2xl`; cards (`ItemCard`, `ListRow` cards) and popovers `rounded-xl`; groups of controls `rounded-lg`; fields and buttons `rounded-md`; chips `rounded-sm`.
  - What sits inside a rounded box takes its radius from it (§4.5), not from this list.

### 4.5 Geometry

A few measured rules decide whether nested shapes, padded labels and icons look made with care or "slightly off". They are formulas over the tokens above, so they hold in both densities and every look; `e2e/geometry.test.mjs` measures them on the main pages (all looks, both densities, 1440 and 390 px) and fails on a pair out of tolerance. Implement each formula **once**, as the variables and utilities named here in `src/index.css`, and use them in the primitives (`Button`, `Chip`, `ToggleChip`, `SegmentedControl`, `Tabs`, menus, `Dialog`); a page never solves geometry on its own.

**The numbers, per density** (rem tokens on a 14 px or 16 px root; `--radius` is 0.5 rem):

| Token | rem | Compact | Comfortable | Typical use |
| --- | --- | --- | --- | --- |
| `rounded-xs` | 0.1875 | 2.6 px | 3 px | The floor for anything nested |
| `rounded-sm` | 0.25 | 3.5 px | 4 px | Chips, menu items |
| `rounded-md` | 0.375 | 5.25 px | 6 px | Buttons, fields |
| `rounded-lg` | 0.5 | 7 px | 8 px | Groups of controls (segmented, ‹ Today ›) |
| `rounded-xl` | 0.625 | 8.75 px | 10 px | Cards (`ItemCard`, `ListRow` cards), popovers |
| `rounded-2xl` | 0.75 | 10.5 px | 12 px | The page panel, dialogs |
| `--control-h` | 2.25, even px | 32 px | 36 px | A control's height in a row |
| `text-body-sm` line / cap | 1.45 / 0.727 em | 17.8 / 8.9 px | 20.3 / 10.2 px | Most UI text |

**Units.** `1lh` is the element's line height and `1cap` the height of its capital letters (Inter: 0.727 em). Both resolve on the element that uses them, so one formula works at every size. `--cap` is `1cap` where the engine has it and `0.727em` elsewhere (an `@supports (height: 1cap)` guard, as `--control-h`'s `round()` has; WebKit before 17.2 lacks `cap`). Variables that hold a formula are read where they are used, so `em`, `lh` and `cap` follow the element's own font.

**1. Concentric radii.** A rounded box inside a rounded box shares its corner's centre: the inner radius is the outer one minus what lies between the two edges.
- Inner radius = outer radius − outer border − gap (the padding or inset between the inner edge of the border and the inner box).
- Never under a floor: half the outer radius, and never under `rounded-xs`.
- **The exception:** when the gap is as large as the outer radius or larger, the curves no longer face each other and the inner box keeps its own radius (a button in a `p-5` panel stays `rounded-md`). So the curve is: concentric while the gap is small, then the floor, then the element's own radius.
- In CSS: the outer box declares `nest` (it sets `--nest-r`, its radius, and `--nest-inset`, its border plus padding); the inner box takes `rounded-nested`: `border-radius: max(var(--radius-xs), var(--nest-r) / 2, var(--nest-r) - var(--nest-inset))`. The result falls between the scale's steps on purpose, which is why it is a utility and never a `rounded-[…]` (the lint refuses those).
- A pill in a pill (`rounded-full` in `rounded-full`) with an even inset is concentric by itself: its used radius is half its height.
- Here: the segmented control (`rounded-lg`, 1 px border, 2 px inset) gives its chosen option 7 − 3 = 4 px compact, 5 px comfortable, not `rounded-md`. A menu (`rounded-md` today, 1 px border, `p-1`) leaves its items no room (5.25 − 4.5 < the floor): the floor, half the menu's radius; a menu on `rounded-xl` like a popover gives them 8.75 − 4.5 = 4.25 px. The dialog's close button sits 0.75 rem from a `rounded-2xl` corner: a gap equal to the radius, right at the exception's edge, so it takes `rounded-md`, half the dialog's radius, which reads right on either side of that edge. A field with a button inside (an adornment) inset by 2 px gives it 5.25 − 3 = 2.25 px, so the floor, `rounded-xs`.

| Do | Don't |
| --- | --- |
| `nest` on the group, `rounded-nested` on what sits in its corners | The same radius on the box and on what is inside it (the inner looks fat at the corner) |
| Its own radius past the exception (gap ≥ outer radius) | An inner radius larger than the outer one |
| One inset on every side of a nested pill | "The nearest token" picked by eye per page |

**2. A pill with an icon.** On a pill (`rounded-full`), a leading icon sits in a circle concentric with the pill's end: the icon box is `1lh` square and its `margin-inline-start` is `py − px` (negative), so its edge is `py` from the pill's edge on three sides. The text's end needs more room than a straight edge, because the curve takes area away: add `r × (1 − π/4)` (about 0.215 × the radius, `--pill-end`) to the end padding, so the space reads equal on both sides. Tune the gap between icon and text so the two spaces read the same; never a fixed `gap-2` copied from a square button.

**3. Button and chip padding.** The space above a capital letter and the space at the sides look equal only when the side padding is larger than the top one by the line's half-leading: `px = py + (1lh − 1cap) / 2` (`--optical-x` is `(1lh − var(--cap)) / 2`).
- Our controls have a fixed height (`h-control`, `h-8`…, guarded by `e2e/header-align.test.mjs`), so height is the invariant, not `py`: `px = (h − 2 × border − 1cap) / 2`. The `pad-optical` utility reads `--h` (the size's height token) and `--bw` (its border) and sets `padding-inline` from them.
- An icon inside: it sits as far from the edge as from the top and bottom, `margin-inline-start = (h − 2 × border − icon) / 2 − px` (for a `1lh` icon this is the `py − px` of a free-height button). The gap to the text is the text's own `px` minus the icon's side bearing, never more than `px`.
- An icon-only button stays square with its icon centred (`size-control`, `icon`, `icon-sm`).
- Chips and badges (`h-5`, `text-caption`) follow the same formula at their own height; a count pill with digits only uses the pill rule (2). A key cap (`Kbd`) is a glyph, square and centred, not a padded label.

**4. An icon beside text that may wrap.** Align the icon to the **first line**, never to the block: the row is `items-start` and the icon has `margin-block: (1lh − size) / 2` (`icon-first-line`), so it stays on the first line at every width, size and density. A box holding it (an alert, a toast, a notification row, a callout) pads with `px = py + (1lh − 1cap) / 2` so the space around the text is optically equal on every side. When an icon must look centred on the cap height rather than the line (a small dot, a status mark), `margin-inline: (1cap − size) / 2`. `items-center` is right only for a row whose text never wraps (a button, a tab). A picture taller than a line (an avatar, a category tile, the brand mark) and a control at a row's end follow the list canon instead: centred beside a title and its subtitle, at the top from three lines.
- `ActionRow` puts its `leading` on the first line (`icon-first-line`); `leadingAlign="center"` is for a picture or a control taller than a line (an avatar, a touch-sized checkbox box, the favourite star), which the list canon centres.
- A row of the sidebar keeps the rail's icon column (an icon never moves when the rail folds), so the search row's padding follows the rail, not the formula.

**5. Tabs and their close buttons.**
- The target that selects is large (the whole tab); the target that closes is small, at the tab's end, and **stable**: drawn at rest (in `muted-foreground`, full strength on hover or focus of the tab), never appearing under the pointer. A × that appears on hover lands under a pointer arriving to select and closes the tab by accident. This is the app's rule for every control: nothing on hover only (§7, §8).
- The close target is `size-target` (24 px) with `coarse:after:size-touch` (44 px on a touch screen), outside the select target (its own button, not nested in the tab's button), and closing never moves the label of another tab under the pointer before the pointer leaves the strip.
- Underline tabs (`Tabs`, the desk's phone tab strip) stay underlines. A tab that sits **on** its panel (the Board's lanes) merges with it: the chosen tab takes the panel's fill and border with no line between them, and the joint is a pair of inverted (concave) corners whose radius is the panel's own radius (`tab-joined`); the tab's top corners use the same radius. The overflow arrows of a scrolling strip use the same radius.

**6. Targets.** Geometry never shrinks a target: a control is at least `size-target` (24 px) on a mouse and 44 px on a touch screen (`coarse:after:size-touch`, no layout change), whatever its padding formula gives (`e2e/touch-targets.test.mjs`).

**What the e2e measures** (`e2e/geometry.test.mjs`, on every surface of `e2e/geometry.mjs`: each page of the visual sweep, Settings and the Store included, the menus, popovers and dialogs they open, the notification tabs, a running timer and the dialog of a second one, a parked desk tray, and the login page; tolerance 1 px, or 1.5 px where a radius is fractional), tolerance 1 px, or 1.5 px where a radius is fractional): every rounded box with an edge of its own (a fill or a border) inside a rounded box with one, at a corner where both gaps are smaller than the outer radius; the side padding of buttons, chips, toggle chips, segmented options and tabs with text against `(h − 2 × border − 1cap) / 2`; the distance of a leading icon from the edge against its distance from the top; icons beside wrapping text against the first line's centre; and controls drawn at `opacity: 0` or `visibility: hidden` at rest inside a visible row (hover-only). Not judged as padded labels: a text link (`Button` `variant="link"`, no box, so no side padding: `px-0`), and a square or round control with its content centred (an icon button, the tab bar's timer with its time inside). Text anchored at a box's top (a calendar day's number over its content) has its start padding measured against the space above it.

**Class merging.** `cn` knows `rounded-nested` and `rounded-inner` as radii (`src/lib/utils.ts`), so one given by a caller replaces the primitive's own `rounded-md` instead of racing it in the stylesheet.

### 4.6 Connected controls and press feedback

Controls made of parts read as one control when the parts are separated by a small, even **gap** instead of shared borders, with round outer ends and small inner corners (the connected button groups of Material 3 Expressive). The gap and the radii follow §4.5: they are tokens, they scale with density, and the math is the same in every look.

**Tokens** (in `src/index.css`):
- `--group-gap`: the gap between connected parts, 2 px in both densities (a seam, like a hairline: px, not rem). In high contrast the canvas shows through it, so the parts stay distinct without a border between them.
- `--radius-inner`: the inner corners of a part, `rounded-sm` (3.5 px compact, 4 px comfortable). Outer corners are `rounded-full` (half the part's height).
- `--ease-spring`: `cubic-bezier(.3, 1.3, .5, 1)`, a short overshoot for press feedback only; durations stay `fast` (120 ms) and `DEFAULT` (180 ms).

**Connected button group** (`ButtonGroup`, `variant="connected"`): parts in a row with `gap: var(--group-gap)`; the first part's start corners and the last part's end corners are full, every other corner `--radius-inner`. A part keeps the control height (`h-control`) and the optical padding of §4.5; its icon follows the pill rule (§4.5, 2) at an outer end.
- **Toggle group** (a choice of one: `SegmentedControl`): the chosen part becomes fully rounded (all four corners), so the choice reads by shape as well as fill. Its fill is the app's colour of a choice, `primary-soft` with `primary-strong` text and a ring of it (the sidebar's current page, a pressed chip: M3's selected container), in every look, high contrast included. In high contrast each connected part also has a border of its own (every control there has an edge); the gap still shows the canvas. A choice of one is always this group, never loose chips (Timesheet and Report's bucket or All).
  - **In a column** (`stacks` on `SegmentedControl`): a choice whose labels don't fit one row of a phone stands in a column where its own room is under 28rem (`@max-m:`), every part as wide as the group and `--group-gap` apart, round at the group's top and bottom, the labels starting on one line. Never one option alone on a second row, and never a label cut or shortened to fit. Two or three short words need nothing: they stay a row.
- **Filter chips** (independent toggles, several on at once: the Catalog's quick filters, the Issues filters, a layer): separate `ToggleChip`s with the row's gap, never connected. A pressed one shows a check in place of its leading icon (or before its label), so on never reads as hover, and never by colour alone. With a ground behind the parts (the group's own fill and border), the parts are inset concentrically: a pill in a pill (§4.5, 1).
- **On press** the pressed part's inner corners morph towards full. Optionally it widens a little while its neighbours give the same width back, so the group's width never changes: no layout moves outside the group.

**Standard button group** (separate buttons that belong together: a dialog's footer, a timer's controls): the same shapes and press feedback, with the row's usual gap (`gap-2`); only connected parts use `--group-gap`.

**Split button** (`SplitButton`): the main action and a trailing menu part, joined by `--group-gap`; outer corners full, inner corners `--radius-inner`. The trailing part is an icon button of the same height with a chevron that turns 180° while its menu is open (`aria-expanded`). Both parts are real buttons with their own names and targets (24 px, 44 px on touch). Use it only where a main action has a menu of variants already; never to hide a primary action.

**Press feedback** (every `Button` and part): while pressed, a squish: `scale: 0.97` and the radius one step rounder, eased with `--ease-spring` over `fast`. Only `transform`, `scale` and `border-radius` animate (paint and composite, never layout), so nothing jitters and no neighbour moves. Press feedback explains a press; it is not decoration (§5.3), and it is off under `prefers-reduced-motion: reduce` like every other motion. A state is never shown by motion alone: the fill, the shape or the text says it too.

| Do | Don't |
| --- | --- |
| Parts separated by `--group-gap`, outer corners full, inner `--radius-inner` | Parts sharing one border with a divider line |
| The chosen part fully rounded, its fill and `aria-checked` too | A choice shown by colour only |
| Press: transform and radius, `fast`, spring ease | Animating width, padding or margin of the group; motion under reduced motion |

**"Full" is half the height.** A round end is `calc(var(--h) / 2)` (the part's height token), never `9999px`: when the corners of one side add up to more than the side, a browser scales all of them down together, and a huge outer corner squares the small inner one. A chosen part's round shape keeps its padding, so a choice never moves the parts.

**Segmented lists** (`segmented`): the items of one group are separate surfaces split by `--group-gap`; the first has the container's large top corners (`--seg-r`, `rounded-xl` by default), the last its large bottom corners, the middle ones `rounded-inner`; one item alone keeps all four large. A list item's only child (the row's link or button) follows its shape. Items carry a fill or a border of their own, so the gap shows the ground in every look (in high contrast the canvas between borders). Used for the Settings categories and the notifications inbox. Data tables (Issues, Timesheet) stay tables, and a panel's sections stay divided by hairlines (§2): segments are for lists of like items.

**Tracks with a gap** (`Meter`): the active part (with the hatched pending part joined to it), `--track-gap` (4 px, twice the group gap), then the inactive part. No stop dot at its end: M3 makes it a contrast aid, but on a goal meter a filled dot at the end read as the goal already reached (the goal is said beside the bar, "goal 8 h"). The parts' outer ends are round (`rounded-s-pill`, `rounded-e-pill`, `--pill` half the track's height) and their inner ends `rounded-s-joint`/`rounded-e-joint` (the small radius, never more than the round end). Empty or full, one part alone, no gap. The active part is never narrower than its round end (a dot, `min-width: 2 × --pill`): a few seconds of a long day still read as a start with both its corners. The inactive part has the same floor: a few minutes short of the goal still show the gap and a round end, never a sliver whose corners the browser squares. Chart bars are data, not tracks: they keep §3.5.

**Menus**: the content is `rounded-xl` with `p-1`; items are `rounded-nested` (concentric: half the menu's radius at our sizes), the checked item keeps that shape with a soft fill (a pill would break the concentric rule); a separator is a seam of the canvas, `--track-gap` high, so a menu's groups read as segments.

**Floating toolbar**: actions on a selection float in a pill (`rounded-full`, `p-1`) with their buttons as connected parts, concentric by construction (a pill in a pill), above the phone's tab bar (`--bottom-nav-h`), sticky to the list so it never covers the focused row (`SelectionBar`).

**Split button**: documented above; not used yet, because no main action has a menu of its variants today. A split button is never a reason to add a menu.

### 4.7 App shell

Five details decide whether the shell feels made of one piece. They respect §7's sidebar rules (toggle at the bottom, brand always visible, never scrolls, the same open and closed).
1. **The toggle stays put.** It opens and closes the sidebar from one place, so the pointer never moves between the two states (0 px): it leads the foot's bottom row, one tile size and one left edge open and closed (`e2e/sidebar-toggle.test.mjs`, both densities).
2. **The brand joins the toggle's layer.** The mark sits in the same place open and closed; open, it is the sidebar's header. It never jumps.
3. **Corners line up.** A tab, its concave joint and the panel share one radius (`tab-joined`, the panel's `rounded-lg`); where a tab nears the panel's corner the curves shrink until the edges meet, never two arcs that overlap.
4. **Tabs scroll in their row.** Tabs that do not fit scroll inside the row (never the page), with a button on each side that has more, laid over the row's edge so no tab moves for it (the desk's phone tabs).
5. **Tabs open and close predictably.** A new or chosen tab is scrolled into view; when the chosen tab closes, the tab before it takes the selection (`e2e/desk-tabs.test.mjs`).

Any motion here is short, cheap (transform, opacity) and off under reduced motion.

---

## 5. Surfaces, elevation and motion

### 5.1 Surfaces

Every element that stands out from what is under it declares what it is, with `{...surface(kind)}` from `src/components/app/surface.ts`. Never write `data-surface` by hand.

| Kind | What it is |
| --- | --- |
| `control` | A button, switch, segmented option or nav box standing on the page |
| `chip` | A chip, badge or count pill |
| `picture` | An avatar, project picture or mark (its own silhouette) |
| `note` | A paper note on the pinboard (its shadow is part of the drawing) |
| `bar` | A data bar, block or meter on a chart or timeline |
| `card` | A card or a group of controls |
| `panel` | The main panel over the page |
| `nav` | A navigation item (stands out only while current) |
| `menu` | A menu, popover or list floating over the page |
| `dialog` | A dialog or sheet floating over the page |
| `ground` | What surfaces stand on (receives shadows, casts none) |
| `glass` | See-through by design (casts no shadow) |

A box with a border or a fill and no `surface()` fails the lint, unless the line above says why: `// surface: none — <why>`.

This catalogue is what lets a module that draws light and shadow (the Shadow mod) reach every page without guessing from the DOM.

### 5.2 Elevation

The shadows are `shadow-xs`, `sm`, `md`, `lg` and `xl`: two soft layers tinted with `--shadow-color`.
- Pages and cards use `xs` or `sm` at most.
- `md` and above are for popovers and dialogs, inside `components/ui` only (the lint enforces it).
- Prefer hairlines to shadows for separating sections.
- **A shadow is paint, never layout.** Nothing's position or size depends on a shadow, the Shadow mod's included.
  - A clipping container that does not scroll uses `overflow: clip` + `[overflow-clip-margin:var(--surface-room)]`.
  - A scroller reserves the constant `--surface-room` with `cast-room-x` / `cast-room-y`, and what stands right above such a list is `relative`, so the list's room never takes its clicks.
  - Never a padding, gap or size that follows the light.

### 5.3 Motion

- The durations are 180 ms (`DEFAULT`), `fast` (120 ms) and `slow` (260 ms), with ease `cubic-bezier(.2,.8,.2,1)`.
- Motion explains a change: a page appears, a panel opens, a button is pressed (the squish of §4.6). **It never decorates**: no hover lifts, no bouncing, no animated gradients.
- `prefers-reduced-motion: reduce` stops all animations and transitions app-wide.
- **Smoothness first.** Nothing may cause jank. Writes to `:root` cost a frame, and modules are measured on GPU and on software rendering.

### 5.4 Icons

- Use lucide icons only, with one stroke weight everywhere (1.75, set in `index.css`).
- Icons sit at `h-4 w-4`, or `h-3.5 w-3.5` in captions.
- An icon that carries meaning without text has an `aria-label` on its button; one that only decorates is `aria-hidden`.

---

## 6. Components

### 6.1 Use what exists

Before writing a component, look in `src/components/app/` and `src/components/ui/`.

| Need | Use | Not |
| --- | --- | --- |
| Page title row | `PageHeader` (breadcrumb, h1, description, actions; sets the tab title) | A custom `<h1>` row |
| A block of the page panel | `PanelSection` / `PanelRow` (hairlines, not boxes) | Nested cards |
| A page's figures | `StatStrip` (one row divided by hairlines, three to a row under lg (two for four figures), the cover's grainy sunset as a faint wash behind the row; the figure looked for first is `lead`: a step larger, in the primary colour; a figure can be a filter or carry a `meter` towards its target; `busy` while another period loads; variants compact/default/expanded) | A card with a cover and tiles (retired) |
| A pane beside a list resized by dragging its edge (the Issues preview) | `Splitter` (the pane's own 1 px border is the handle, always drawn; a 2 px primary line on hover, focus and drag over an 8 px hit area, no grip; the ARIA window splitter: ← / → 16 px, Shift 64, Home / End, a double click back to the default; written to a CSS variable on the grid once a frame while dragged; limits in `lib/layout/split.ts`, clamped by the grid's track too; the width kept with `deviceSetting`) | A pane of fixed width, or a resize handle of its own |
| A collection (recent issues, a board column's cards, a day's entries, attachments) | `Collection` (§7.1): a bounded adaptive grid of its container's width, a row budget, then "Show all N" (the same total at every width), expanded in place or on the full page | A rail scrolled sideways, a column clipped by a mask, a list that grows the page, a `slice` with no way to the rest |
| Every timer at once, running and paused, a coding agent's included (focus mode, the mini player, the floating widget) | `TimerStack` (`components/TimerStack.tsx`, props only: the timers and their fetch time): a segmented list of folders (§4.6), a tab each (ring, key, ticking time, who runs it: "Claude Code · project", marked quiet once its session is orphaned, or the device; an open folder shows its split of my work vs. Claude's when a session measured it), in `stackTimers` order (the user's focus on top, then the running, then the paused); the top folder open with its issue's link and its controls (`QuickControls`), any other opened under its tab (disclosures: opening one never moves what is above it); ↑ ↓ Home End walk the tabs; scrolls inside itself past its height (`cast-room-y`) | A list of timer rows of its own, or a single timer where several may run |
| A coding agent's write to approve (comment, move, a move with a comment) | `AgentWriteForm` (`components/decisions/AgentWriteForm.tsx`, with `useAgentWriteAnswer` from `agentWriteAnswer.ts`): the body of the app's dialog and of the floating widget's alert; the caller draws the heading and the row of buttons its own way (a dialog's title and footer, the widget's pinned actions) | A second copy of the approve and reject logic |
| ▶ on an issue shown as a card or tile | `StartIssueButton` (`controlId` for FlowMap; none while its timer runs; never the card's drag or link) | A per-page start button |
| A date typed or picked to jump to | `DateJump` (the picker jumps at once, typing on Enter or blur) | An `onChange` on a date input (typing "2" jumped to the 2nd) |
| A block that adapts to its own width | `region` (a container) and the `@m:` / `@l:` / `@xl:` variants: 28 / 56 / 80rem (`src/lib/layout/regions.ts`, shared with desk panes) | Viewport breakpoints (`md:`, `xl:`) inside a page's blocks |
| A header's controls | `Toolbar` (at most 3 groups; an item with a `menu` form folds behind ⋯ as the header's region narrows) | A row of controls that wraps the title |
| A row in a list | `ListRow` (lead, title, second line, trail; `min-h-target`, `coarse:min-h-touch`, never a fixed height; `wrap` for a row read whole, such as a fingerprint or a fix to apply: title and second line wrap) | A row with its own paddings |
| A card in a column or a grid | `ItemCard` (raised, `p-2.5`, `rounded-xl`) | A card with its own paddings |
| A board column's head, a folded column | `ColumnHeader`, `CollapsedColumn` (`components/app/Columns.tsx`) | A copy per board |
| A page's own controls under its header | `PageToolbar` (sticks under the sticky header on desktop, publishes `--page-toolbar-h`, opaque, wraps) | A search or filter row that scrolls away |
| Sections of a page shown one at a time | `Tabs` + `TabPanel` (`components/ui/tabs.tsx`: one Tab stop, arrows without modifiers, value kept by the caller in the URL) | A long stack of sections |
| A secondary part folded under its title | `Disclosure` (title and count; content drawn only while open) | Always-open blocks of detail |
| Text with actions on a row | `ActionRow` (content `minmax(0,1fr)`, actions `shrink-0`) | Ad-hoc flex rows |
| A button | `Button`: variants `default` (the one main action), `outline`, `ghost`, `secondary`, `link`, `destructive`; `tonal` (a part of a connected group, §4.6); sizes `sm`, `default`, `lg`, `icon`, `icon-sm`, `icon-lg`; optical padding and press feedback built in (§4.5, §4.6) | Raw `<button>` with its own styling |
| Parts of one control (a choice, ‹ Today ›, previous / next, presets) | `connected` on the group (`SegmentedControl` and `PeriodNav` already are) | Buttons sharing one border with dividers |
| A list of like items (categories, an inbox) | `segmented` on the list, items with a fill or border of their own (§4.6) | Cards with gaps of their own, or a stack of shadows |
| A small label | `Chip`: tone `neutral`, `info`, `success`, `warning` or `danger`; variant `soft` for alerts, `dot` for status in lists; `wrap` for a status sentence that may be longer than its box (it wraps inside it instead of running past it) | Coloured spans |
| Something to know before going on (a copy that is behind, a choice that opens more) | `DotNote` (words with a dot of their tone, centred on the first line; `role="status"` when it appears by itself) | A coloured box, or colour alone |
| Two to five exclusive choices | `SegmentedControl` (one radio group, arrows move; `stacks` when its labels don't fit a phone's row, §4.6) | A row of toggled buttons |
| Text typed in a field | `Input` / `Textarea` (their type is `text-field`: never under 16 px on a phone, where iOS would zoom in) | A field's own smaller text size |
| A choice from a list | `Select` (Radix, themed) | `<select>` or `<datalist>` (they ignore the theme; datalist is refused) |
| Picking an issue | `IssuePicker` | A custom search list |
| Searching a long list (the catalogue: Quick start, ⌘K, the pickers) | `VirtualCommand` (only the rows in view drawn; cmdk's ranking and keys, plus PageUp/PageDown; each option says its place in the whole list) | cmdk with thousands of items (it mounts, scores and moves every row on each key) |
| A link to another site | `ExternalLink` (asks before opening an unknown domain) | `<a target="_blank">` |
| Copying text | `CopyButton` | Hand-written clipboard code |
| Loading, empty, error | `PageSpinner`, `EmptyState`, `ErrorState` (with Retry) | Bare text |
| A meter or progress bar | `Meter` | Divs with widths |
| The brand | `BrandMark` (follows the theme) | The favicon image |
| A dialog | `Dialog` with title and description (named in every state) | Custom overlays |
| A dialog's body | `lazyPart` keeps it out of the first load | Importing heavy parts eagerly |

### 6.2 States every component handles

1. **Loading.** One status per region: the spinner is decorative, its region says "Loading"; skeletons are `aria-hidden`.
2. **Empty.** It says what to do next (`EmptyState`), never only "No data".
3. **Error.** It says what failed and offers Retry (`ErrorState`, `toastError(e, { action })`). A failed action keeps what was typed.
4. **Busy.** While an action runs, its button is disabled and the result is announced (`role="status"` or a toast).
5. **Long content.**
   - User text wraps with `[overflow-wrap:anywhere]` (not `break-words`, which the lint refuses).
   - Single lines truncate with `truncate` inside a `min-w-0` parent.

---

## 7. Layout and overflow

- **One panel, hairlines inside.** Pages are one rounded panel over the canvas, divided by hairlines. On desktop the panel stays put and scrolls inside. Pages driven by controls (Dashboard, Timesheet, Issues) keep the header and their toolbar fixed and solid, with no blur.
- **Intrinsic sizing is the usual bug.**
  - A grid track that holds text is `minmax(0,1fr)` (or `grid-cols-[minmax(0,1fr)]`).
  - Flexible flex children get `min-w-0`.
  - Never hide an overflowing child with the parent's `overflow`, and never add a global `overflow-x-hidden` to mask it.
- **No long lists, no white space beside them.** Every collection is bounded (§7.1). Sections side by side share one height and the shorter one fills it; the row's hairline is the row's own, never a section's in mid-air.
- **The sidebar never scrolls and is the same open and closed.**
  - From top to bottom: brand (always visible), search, notifications, the sections, favorites (the only part that shrinks), then the foot.
  - Sections: where the day is spent (Dashboard, Board, Issues, Desk, Timesheet) are rows; every other entry is a tile, icon over its whole name, 3 columns open and 2 closed, in the same order. Every entry stays inside the navigation block (FlowMap measures a click on the block it is drawn in).
  - Icon-only tiles are 28–32 px with a 44 px touch area (`coarse:after:size-touch`), a tooltip and an accessible name.
  - Foot: "Now" (the timer card, with Start timer always its last line), a hairline, the account, then the quick tiles (theme, screensaver, sync) with the sidebar's toggle at the start of the bottom row, on the same pixel open and closed (§4.7, `e2e/sidebar-toggle.test.mjs`).
  - Open, the timer card has every control on two lines (pause and stop by the time; move, discard and focus by the note). Closed, the ring opens a small player beside the rail with the same lines.
  - Open, the quick tiles are one row; closed, a 2×2 block. No feature leaves the sidebar to save room, and no control is shown on hover only.
  - Checked at 700–1000 px high, open and closed.
- **Horizontal scroll only inside a declared scroller** (a table, the Board). The page itself never scrolls sideways, at 320 px included.
- **A wide table first drops its optional columns, then freezes what identifies a row and its live controls** (the Issues catalogue: Updated and Due leave while the list is narrower than every column needs, measured on the table's container, so the preview split counts; only a table still wider than its room freezes pick, star, key and title at the start, timer and actions at the end, and the middle scrolls sideways under them: `useStickyTable`, `.sticky-table` in `index.css`). At rest a table that fits has no frozen columns, rules or edges, and no header is clipped. Frozen cells stand on the card with the row's tint drawn over it, and show an edge, a plain 1 px `border` hairline (no fade, no shadow), only while something is under them. Row actions are always visible, in `muted-foreground` at rest and full strength on the row's hover or focus. The start always stays frozen; while the middle would get less than 160 px the end scrolls with it instead, and the list never gets narrower than the frozen start (the title at 160 px) plus room for the end (`--list-min`, the splitter's limit). Every table of a page shares one column template (`[data-table-group]`) and scrolls sideways together. Its header stays under the page's bars as a mirrored strip (`aria-hidden`, skipped by the keyboard: the real header keeps the focus and the column names). A control focused under a frozen column is brought out from under it in JS, never with CSS `scroll-padding`.
- **Phones.**
  - The tab bar is Home, Board, ⏱, Issues and More, and `--bottom-nav-h` reserves its space.
  - Rows and tab items are `min-h-touch`.
  - Icon buttons get a 44 px tap area on touch screens (`coarse:`) without changing their look.
- **At 320 px controls wrap** instead of overflowing. Tables that hide on a phone keep their sorting through a native control.

---

### 7.1 Spatial system
Grounded in Material 3 (window classes, canonical layouts), Apple HIG (split views, toolbars), Fluent 2 (responsive techniques), WCAG 2.2 and NN/g research.

**Container first: regions.** A block lays itself out by its own width, not the window's.
- The sizes are in rem, so density moves them: `@s` < 28rem ≤ `@m` < 56rem ≤ `@l` < 80rem ≤ `@xl`. They are the same thresholds as a desk pane's.
- `@max-m:` applies below `@m`, where a choice whose labels don't fit a row stands in a column (§4.6).
- `@max-l:` applies below `@l`, where a row is stacked in one column. A list that fits a row's height there gets a count budget instead (My issues: two per column, then "Show all N →").
- Viewport breakpoints are only for the shell (sidebar, phone tab bar).

**Three page layouts, nothing ad hoc.**
| Layout | For | Rule |
| --- | --- | --- |
| Overview (bento) | Dashboard, Team | Regions in rows of one height. |
| List-detail | Issues, Notes, Settings, Notifications | Two panes from `@xl`. On a narrower container a choice replaces the list and Back returns. The selection stays highlighted. An empty selection shows a placeholder. |
| Supporting pane | Issue detail, a Team person, a report drill-in | About 70/30 from `@l`. Below that, the supporting part goes under the main one or into a sheet. |

**Collections are bounded, and nothing is hidden for good.**
- A row budget, then "Show all N". Expanding happens in place (focus moves to the first new item, and the button becomes "Show fewer") or on the page that holds them all.
- Never sideways: horizontal scroll is only for declared boards (Board, Ideas) and data tables (WCAG 1.4.10's two-dimensional exceptions). Their headings and filters still reflow.
- Never a mask over focusable items, never an item off screen.

**Budgets (checked by `e2e/space-budget.test.mjs`).**
| | Desktop (≥ 1024) | Phone (390) |
| --- | --- | --- |
| Chrome (header + toolbar) | ≤ 15% of the viewport's height | ≤ 20% |
| Primary block | starts in the first screen | starts in the first screen, above the tab bar |
| Overview pages | ≤ 1.5 screens | ≤ 3 screens |
| Working pages (Timesheet, issue detail) | ≤ 1.5 screens | ≤ 2.5 screens |

**Toolbars.** A header toolbar has at most three groups: what the page shows, where it goes, its main action. Lower priorities fold into ⋯ as the container narrows, and the title never wraps because of controls.

**One datum, one place.** A value is shown once per view: the timer, favorites, an issue's key, status and assignee.

**Stability.** Expanding never moves what is above it. Open and closed states keep their footprint. No primary control appears on hover only.

**Variants are density.** A block's workspace variant (compact, default, expanded) changes its padding and how much a collection shows at once (Recent activity: 1, 2 or 3 rows), never which controls or data exist.

**Never remove to save space.** Budgets and variants change density and how much shows at once. What is folded stays one step away: "Show all N", ⋯, or Peek.

**Accessibility is measured, not assumed.**
- Focus is never covered, at the top or the bottom (2.4.11). The bars that stay put mark themselves (`usePublishChromeHeight`, `data-chrome`), and `useFocusClearOfBars` scrolls a covered control into view. Not CSS `scroll-padding`: with it Chrome treated the bars' own controls as covered and scrolled the page.
- Targets are 24 px (2.5.8), and 44 px on coarse pointers, as the catalog's `minTouchTargetPx` declares.
- Reflow at 320 px (1.4.10).
- Text spacing (1.4.12): `min-height`, never a fixed row height.
- Forced colors: the focus outline survives.
- Both densities.

## 8. Interaction

These conventions are in `docs/dev/ux-patterns.md`, each with its e2e test. The essentials:

- **Drafts are safe.** A dialog holding typed work asks before closing (`useDirtyClose`).
- **One target per action.** An action started from a day acts on that day, never on "today" by accident. Switching a view keeps the period you were looking at.
- **Forms.**
  - A field the server refused takes the focus, with its message tied by `aria-describedby`.
  - A form-wide error is `role="alert"`.
- **Keyboard.**
  - A choice group is one Tab stop; arrows move within it.
  - Lists that pick one thing are buttons with `aria-pressed`.
  - Shortcuts are written per platform (`MOD_KEY`: ⌘ on Apple, Ctrl elsewhere).
- **Focus.** Rings use the full `ring-ring` colour; faded rings (`ring-ring/40`) are refused.
  - Fields (`Input`, `Textarea`, `SelectTrigger`, `IssuePicker`, the palette's search) draw their focus inside themselves: `data-focus="inset"` gives an inset ring following the radius (2 px, 3 px in high contrast) instead of the outline, so it never sticks out over a dialog's edge or a separator. A field without a border keeps a side padding of its own (`px-2` at least, never `px-0`), or the ring is drawn over the first letter of every line; to line its text up with what is around it, take the padding off its container (`NoteEditor`).
- **Toasts.** Every toast and notification can be closed without opening it. Errors use `toastError`, which explains and offers Retry.

---

## 9. Copy and languages

- **No hard-coded text.** Every string is a typed key in `contracts/i18n/{en,it}` (`t("ui.mail.pinTitle")`).
  - English and Italian are both required, and their key sets must match.
  - `pnpm parity:update` records the change.
- **Say what happens**, in the user's words: "a deleted worklog stays in Recently deleted for 30 days", not "can't be undone".
- **Labels are short;** the panel or section title gives context, so a button inside "TODO" says "Add TODO".
- **Settings search** finds localized synonyms: add the words a user would type to `settings.categories.*.keywords`.
- **The repo is public:** English in code, comments, docs and commit messages; no personal data, hosts or company names.

---

## 10. Special surfaces

- **The pinboard.**
  - One warm grainy paper for every note (`--paper`, with the covers' grain).
  - The colour sits on a washi-tape strip (`--tape-1..5`), with a tiny static tilt.
  - Titles use the display font.
  - No hover movement.
- **Covers** (focus mode, avatars, illustrations): grainy, with the sunset band derived from the theme. In dark they are a pastel dusk (about 0.24 deeper than light, never muddy brown) read with a dark tonal ink, as in light: the ink is solved to AA on every stop, and only where it can't reach it are the deepest stops lifted (the band remapped, its order kept), never darkened. High contrast keeps its own deeper night with a pale title (AAA).
- **The Outlook add-in's pane** is a page of the app's build: `outlook.html` and `src/outlook/`.
  - It uses the same components, tokens, fonts, theme colour and language as the app, and nothing hand-styled.
  - Outlook's panes are narrow (320–480 px), so a section puts its selector and its short action button on one row; nothing may need a sideways scroll.
  - The e2e checks both widths.
- **The floating widget** (`/widget`, `src/pages/Widget.tsx`): the native app's always-on-top window, about 340×440 (at least 300×220). A page of the app's build outside its shell (no sidebar, watchers or notifications), with the app's tokens, look and density.
  - One panel: a header that moves the window (`data-tauri-drag-region` on what is not a control) with "+N waiting" as a warning `Chip`, then one alert at a time (`components/widget/WidgetAlert.tsx`: a coding agent's write through `AgentWriteForm`, a stopped timer to log, a coding agent's quiet timer), the oldest first (`src/lib/alertQueue.ts`), or the `TimerStack` when none waits.
  - An alert's text scrolls; its buttons stay pinned at the bottom, so every action is reachable at the smallest size. An issue's link brings the app's window forward: the widget never becomes the app.
  - Minimised (the header's minimise `Button`, icon only, after the waiting chip), it is a pill (`components/widget/WidgetPill.tsx`, a 196×52 window): the whole pill moves the window, with the move cursor (the mark and the edge at a press, `data-tauri-drag-region="deep"`; the button once a press on it moves, `useDragButton`), and the button's click, Enter or Space brings back the whole widget; the button shows the running time and a warning `Chip` counting what waits; the mark and the button are pills in the pill at one inset (§4.5, 1).
  - The e2e (`e2e/widget.test.mjs`) checks it at 340×440 and the pill at 196×52 in every look and both densities.
- **Modules** draw only through the host APIs and the surface catalogue (§5.1). They never style the app's elements directly, and they keep their own licence and version (they stay at 1.0.0 until told otherwise).

---

## 11. For AI agents: hard rules

Do:
- Read the component you are changing and its neighbours first, and copy their idiom: naming, comment density, structure.
- Use only the tokens, sizes, radii and shadows listed here.
  - If a value is missing, say so; do not invent one.
- Reuse the components in §6.1.
- Mark every standing box with `surface()`.
- Take nested radii, padding and icon offsets from the geometry utilities (§4.5): `rounded-nested` inside a `nest`, `pad-optical`, `icon-first-line`, `tab-joined`; parts of one control as a connected group (§4.6).
- Give long text `[overflow-wrap:anywhere]` and its grid tracks `minmax(0,1fr)`.
- Add English and Italian keys together.
- Check light and dark, at 320 px and on desktop.
- Add an e2e test for any interaction you fix or add.
- Run `pnpm lint` and `pnpm check` before you say you are done.

Never:
- Hex colours, Tailwind palette colours, `text-xs`/`sm`/`lg`, `font-mono`, `break-words`, `<datalist>`, `rounded-3xl`, or shadows above `sm` outside `components/ui`.
- Hover animations, gradients, glassmorphism or decorative covers.
- A global `overflow-x-hidden`, `!important`, or inline `style` for colours or sizes.
- A page, pane or dialog with its own look.
- The same radius on a box and on what sits in its corners, a padding picked by eye on a control, an icon centred on text that can wrap, or a close (or any) control shown on hover only.
- Text that is not an i18n key.
- Silencing the lint without a `design-ok` comment explaining the reviewed exception.

---

## 12. Checklist before a PR

- [ ] Tokens only. `node scripts/check-design.mjs` prints no violations.
- [ ] `pnpm lint && pnpm check` pass.
- [ ] Light and dark both look right.
- [ ] Compact and comfortable density both look right.
- [ ] At 320 px: nothing overflows, controls wrap, touch targets are 44 px.
- [ ] Geometry (§4.5): nested corners concentric (or past the exception), control padding optical, icons on the first line, no hover-only control; `e2e/geometry.test.mjs` passes.
- [ ] Controls made of parts are a connected group (§4.6): `--group-gap`, full outer and `--radius-inner` inner corners; press feedback animates transform and radius only.
- [ ] Loading, empty, error and busy states exist and are announced.
- [ ] Keyboard only: reachable, visible focus, Esc closes, no traps.
- [ ] English and Italian keys added; `pnpm parity:update` run.
- [ ] Every new or fixed interaction has an e2e test in `e2e/` (run it with `PROVIDERS_READ_ONLY=1`).
- [ ] No new component where §6.1 already has one.
