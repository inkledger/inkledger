<h1 align="center">Driftglyph</h1>

<p align="center"><i>Quiet ASCII scenes behind your dashboard</i></p>

<p align="center">
  <a href="../../README.md#add-on-modules">Back to inkledger</a>
</p>

Driftglyph is an [add-on module](../../README.md#add-on-modules) for inkledger. Behind your Dashboard, shapes of light are drawn with letters, in the inks of your own theme, quiet enough that your work reads over them. Your work day plays in them: the hours you log fill them, a closed ticket sends a wave of colour through them, the timer quickens them, and they lean toward your pointer.

## What it does

- **Sculptures.** Twelve shapes in depth (a jellyfish trailing its tentacles, a helix, a knot, a lotus, a ribbon, a galaxy, a shell, an urchin, a torus, a nautilus, a Möbius band, a Lissajous tube) turning slowly behind the whole Dashboard, drawn only with plain letters on a monospace grid: each cell's letter is the one whose shape best matches the light inside it, edges and ribs become strokes, and what is farther away is fainter. Each holds about twelve seconds, then flows into the next. They are drawn on your graphics card; without one, a lighter cells version takes over.
- **Currents.** Streams of letters carried by a slow current, their tails tracing their paths. A closed ticket opens a whirl of colour; the more of your day you log, the more streams.
- **Your day in the scene.** At the start of the day only the lower part of a sculpture is lit; as your hours add up the light climbs it. A closed ticket (or your daily goal) sends a wave of light down it, the timer quickens its turn and its breath. In the currents, the more of your day you log, the more streams, and a closed ticket opens a whirl of colour. You can keep work out of it for a calm, neutral day.
- **Also as a screensaver.** Pick Driftglyph among the screensaver's scenes and the same sculptures fill the screen.
- **Your theme.** The glyphs are drawn with your theme's own colours, light or dark, standard or soft, and follow you the moment you switch. In high contrast they keep a few firm strengths (the sculptures three, halved where text lies over them) and no colour gradients. Their strength is solved against the page's body and muted text over them, so that text keeps the contrast your theme promises (AA, or AAA in high contrast) at every backdrop visibility.
- **Settings in the Store.** Scene, speed, glyph size, motion and "follow my work day" are in its sheet in **Settings → Store**, with a live preview.

## Install

1. **Request a licence.** In inkledger, open **Settings → Store** and press **Request licence** next to Driftglyph.
2. **Wait for the approval.** Once the request is approved, inkledger installs and activates the module by itself.
3. **Open the Dashboard.** The scene starts behind it.

Good to know:

- It runs inside your own inkledger: no account, no tracking, no network. It loads no font: the glyphs come from your system's monospace face.
- It is light: at most 30 frames a second; the sculptures take about two milliseconds of the graphics card per frame (one draw of the letters), and the currents repaint only the cells that change, from glyphs drawn once per theme. Without a graphics card (software rendering) the sculptures fall back to the cells version. It steps down by itself on a slow machine and climbs back once the machine keeps up again (it never freezes on its own), keeps to 6 frames a second without a graphics card, pauses while the tab is hidden, and with your system's reduced-motion setting (or Motion: Still) shows a still, composed picture.
