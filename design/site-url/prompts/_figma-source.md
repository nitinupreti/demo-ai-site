## Source: a Figma design

This run migrates a Figma design, not a live site. Discovery captured it into a static snapshot
that stands in for the source URL everywhere: one DOM tree per breakpoint frame, with that
frame's Figma render laid over it. Screenshots of the source are the design's own pixels, and
parity compares the deployed page against them.

Read the design through these files (absolute paths are listed under "Figma source" below):

- `design.json` — `tokens` (colours, type styles, spacing, radii, with usage counts), `frames`
  (one per breakpoint, with its top-level sections) and `nodes` keyed by Figma id: box, layout
  intent (`direction`, `gap`, `padding`, `justify`, `align`, `wrap`), `sizing`
  (fixed / hug / fill), text and font, fills, stroke, radius, shadows, and the asset it uses.
- `frames/<id>.png` — Figma's render of each breakpoint frame.
- `index.html` and `assets/` — the reconstruction discovery scanned. Every element carries
  `data-figma-id`, the key into `design.json`.

How to read that evidence:

- Every box in the snapshot has an explicit pixel width and height, so it lands exactly where
  Figma draws it. That is a property of the snapshot, not the design's intent. Build the layout
  from the `layout` and `sizing` entries (`fill` stretches, `hug` sizes to content, `fixed`
  keeps that size) so the component holds at every breakpoint.
- `position: absolute` appears only where the Figma frame has no auto-layout. Prefer normal flow
  wherever the design allows it.
- Font families, weights, sizes, line heights, letter spacing and colours are Figma's exact
  values. Load the fonts the design uses (the snapshot loads them from Google Fonts; see `fonts`
  in `design.json`): parity compares the fonts the browser actually renders.
- Frames of different widths may hold different content, such as a menu icon instead of the
  navigation links. Each frame is the design for its breakpoint; author both states responsively.
- Images and icons are exported from Figma into the DAM by the assets phase. Use those DAM
  paths, and use the SVG icons as they are; never redraw them.
- A design has no link destinations. Author `#` unless the text itself names the destination.
