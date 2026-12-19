# FlowCyto-Plus: changes from FlowCyto

FlowCyto-Plus is a fork of [jameshyojaelee/FlowCyto](https://github.com/jameshyojaelee/FlowCyto),
maintained by [blr33](https://github.com/blr33). It is not the official FlowCyto release.
Everything below differs from the upstream project, newest first.
Upstream base: commit `203c558` (FlowCyto v0.1.10).

## 2026-12-19 · Quick table: add columns like the Statistics table

- The Quick table has the same "Add column" control as the Statistics table: pick a statistic, then
  "All fluorescence channels" or one channel (scatter channels such as FSC-A included). This replaces the
  "Add back" menu. Every statistic column has an × to remove it.

## 2026-12-19 · Quick table: every fluorescence channel

- The Quick table now has one MFI column per fluorescence area channel in the file (for example APC-A,
  FITC-A, or FL1-A to FL4-A on a BD Accuri C6 Plus). Scatter (FSC, SSC), time, height (-H) and width
  channels are left out. The single channel picker was removed.
- Median and the other intensity statistics can be added back for all channels at once; any single
  column can be removed with ×.

## 2026-12-19 · A Download button on each table

- The Statistics table, Quick table and Batch Group Table each have their own "Download <table name>"
  button with a format menu: CSV, Excel (.xlsx) and tab-separated text. The Quick table and Batch Group
  Table also offer GraphPad Prism (.pzfx).
- Removed the shared "Tidy CSV" and "GraphPad Prism" buttons from the top of the Stats Table tab, which did
  not say which table they exported. The remaining top-row buttons are labeled as workspace and script
  exports.
- Excel files are written by a small built-in writer (no new dependency); numbers stay numeric.

## 2026-12-19 · Stats Table cleanup

- Removed the "Samples, groups and keywords" section and sample groups. "Apply Gates to Group" copies
  to all samples again, and the batch report covers every sample.
- Statistics table: the Sample and Population columns now sit right next to the × column.
- Quick table: when samples are in the Statistics table, it lists every population of each of those
  samples (with a Sample column); otherwise it shows the selected sample.

## 2026-12-19 · Named FlowCyto-Plus everywhere

- The app, its window, menus, messages, the Mac app bundle (FlowCyto-Plus.app), the disk image
  (FlowCyto-Plus-macOS.dmg) and the documentation now use the name FlowCyto-Plus. Credit to the
  original FlowCyto stays in the README and this log. Saved files keep the .flowcyto.json format.
- The README opens with the FlowCyto-Plus download button.
- The in-app update check and download page now point to FlowCyto-Plus releases instead of the
  original FlowCyto's, so it never offers to replace FlowCyto-Plus with the original.

## 2026-12-19 · Batch report

- **Batch report** (Layout tab): one PDF with the current layout repeated for every sample, one row
  per sample.

## 2026-12-19 · Copy a gate to one sample

- Drag a population from the Populations list onto another sample in the Samples list to copy that
  gate there, together with its parent gates and everything under it. Matching gates on that sample
  are replaced; its other gates stay. Undo reverses it. ("Apply Gates to Group" still copies the
  whole tree to every sample.)

## 2026-12-19 · Overlaid histograms in the layout editor

- Set a layout plot's type to Histogram, then drag more populations (or samples) onto it: each one is
  drawn on the same axes, normalized to its own peak, instead of replacing the plot.
- Each histogram in the plot has its own color picker and an × to remove it.
- An **Offset** slider staggers the histograms vertically (0 = drawn on top of each other), with each
  one labeled at its baseline. SVG, PDF and PNG exports match the preview.

## 2026-12-19 · Quick table

- The automatic "All populations" table on the Stats Table tab is now the **Quick table: <sample>**,
  with one line explaining that it summarizes every population in the selected sample.
- Its channel picker sits inside the table, and the channel is printed under each intensity column
  (MFI, Median, ...), so it is clear what the MFI is measured on. The "Marker" picker at the top of
  the tab now appears only for the Batch Group Table.
- Columns can be removed with × and added back from an "Add back" menu; the choice is remembered.
  By default it shows Count, % Parent, % Total, MFI and Median; gMFI, rSD, CV%, rCV% and Stain Index
  are hidden but can be added back.

## 2026-12-19 · Tab order

- Top bar tabs now read Canvas, Layout, Stats Table, Compensation, High-Dim. The "Stats & Assays"
  tab is renamed "Stats Table".

## 2026-12-19 · Reorder samples by dragging

- Drag a sample up or down in the Samples list to change the order; a line shows where it will land.
  Plots on the Layout tab, saved axes, and the selected sample stay attached to the same sample, and
  the new order is saved with the workspace. Dragging a sample onto the Layout or Stats tab still
  adds it there as before.

## 2026-12-19 · Clean start screen and Tutorial menu

- **No demo on launch.** FlowCyto-Plus now opens to a plain "New project" screen with one upload area for
  your data (.fcs, .lmd, .acs, a saved .flowcyto.json, or a FlowJo .wsp with its .fcs files).
- **Tutorial menu.** The built-in example datasets moved out of the new-project screen into a
  **Tutorial** button in the top bar (also on the start screen and in the command palette).
- **Simpler new-project dialog.** "Open / New" now shows only the upload area. The "Start new /
  Add samples" switch appears only when your own project is open.
- **Name a project when you create it.** The start screen and the "Open / New" dialog have a
  Project name box. The name shows at the top of the left panel (click it to rename), is saved in
  the workspace file, and becomes the default file name when you save.
- **Settings.** The import format override, the desktop vault, and the AI agent setup moved to a new
  Settings dialog (gear icon in the top bar on wide windows; on narrower windows, "Settings" in
  the command palette); nothing was removed.

## 2026-12-19 · Layout composer rebuilt around drag and drop

- **Start from an empty page.** The Layout tab no longer fills in four fixed plots. Drag any
  population (or All Events) from the left panel onto the dashed "Drop a population or sample here"
  tile to add its plot, or click the tile or **Add panel** to add the plot open on the Canvas tab.
- **Drop to change a plot.** Drop a population on an existing plot to change its population; drop a
  sample on it to show the same plot for that sample.
- **Edit each plot in place.** Every plot has menus for sample, population, plot type (density,
  contour, zebra, histogram), X axis and Y axis, an editable title, and a × to remove it.
- **Repeat for all samples** copies a plot once for every other sample, placed right after it, so a
  row compares the same population across samples.
- **Rearrange.** Drag a plot by its title bar onto another plot or the end tile to move it. Choose
  1 to 6 columns. **Clear** removes every plot. Exports (PNG, SVG, PDF) follow the chosen plots,
  axes, plot types and column count.

## 2026-12-18 · Sidebar layout, side-plot labels, custom stats table

- **Populations above Samples.** The Populations list now sits at the top of the left panel in a
  fixed pane half the panel's height; Samples sit below. Each scrolls on its own.
- **Controls only on the Compensation tab.** Control samples (FMO, unstained, single stain) and the
  sample-type menu appear only on the Compensation tab. Elsewhere a single line shows how many
  controls exist and opens that tab. The old click-to-cycle sample-type button is replaced by a
  menu, so a mistaken change can be set back directly.
- **Side plots** now read "Gated on <full population name>" at the top; the event count is removed.
- **Custom statistics table** on the Stats tab. Drag populations or samples from the left panel onto
  the table to add rows (a population is added for every sample already in the table, and a sample
  for every population already in it). Add the statistics you want as columns (Count, % of Parent,
  % of Total, Mean, Geometric Mean, Median, Robust SD, CV, Robust CV, Stain Index, each per
  parameter where relevant). Remove rows and columns with ×. Export the table as CSV. The table is
  remembered between visits. The previous automatic all-populations table is still available,
  collapsed, below it.

## 2026-12-18 · Download button for this fork, sidebar fix

- The README's download button and Mac links now point to this fork's own releases.
  Windows, Linux, and Web Studio links are marked as the original FlowCyto.
- Fixed a 6-pixel horizontal overflow in the sidebar's workspace header at 1280-pixel window
  widths with wider system fonts (seen on GitHub's Linux test machines). This was in the original code.

## 2026-12-18 · Side plots and simpler canvas

- **Removed the Flow-rate QC panel** from the bottom of the main window.
  The option to exclude QC-flagged events is still in the **Commands** menu (Ctrl/⌘ + K).
  While exclusion is on, a notice in the header says so and turns it off with one click.
- **Side plots are now user-built.** The default plots on the right are replaced by empty
  dashed boxes marked **+ Make new plot**. A new plot shows the selected population on the
  main plot's current axes.
- **"Gated on" label on every side plot.** Click it to change which population the plot shows.
  Each plot also shows its event count and has pop-out and remove buttons.
  Clicking a side plot opens it in the main plot. Side plots are remembered between visits.

## 2026-12-18 · Zoom for gating plots

- **Zoom toolbar** on the right edge of the main plot: zoom to area (drag a box), zoom in,
  zoom out, and a magnification readout that resets to full scale.
- **Trackpad pinch or Ctrl/⌘ + scroll** zooms toward the cursor. Plain scrolling pans while zoomed.
- **Gates are unaffected by zoom.** Gates drawn or edited while zoomed in capture exactly the
  same events as at full scale. Histograms zoom on the X axis only.

## Build

- `.github/workflows/macos-build.yml` builds a universal macOS installer (`.dmg`). Every push to
  `main` publishes it as this fork's latest
  [GitHub Release](https://github.com/blr33/FlowCyto-Plus/releases/latest), which the README's
  download button links to. It can also be run by hand from the **Actions** tab. The app is unsigned: on first launch,
  allow it under **System Settings → Privacy & Security → Open Anyway**.

- `.github/workflows/pages.yml` (GitHub Pages deploy) only runs in the upstream repository,
  so it no longer fails in this fork.

## Tests

- New: `apps/web/test/zoom.test.ts`, `e2e/zoom.spec.ts`, `e2e/fork-ui.spec.ts`.
- Updated: `e2e/studio.spec.ts` and `e2e/adversarial.spec.ts` for the new layout.
