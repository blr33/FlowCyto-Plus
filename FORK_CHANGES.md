# Changes in this fork

This repository is a fork of [jameshyojaelee/FlowCyto](https://github.com/jameshyojaelee/FlowCyto),
maintained by [blr33](https://github.com/blr33). It is not the official FlowCyto release.
Everything below differs from the upstream project, newest first.
Upstream base: commit `203c558` (FlowCyto v0.1.10).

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
  [GitHub Release](https://github.com/blr33/FlowCyto/releases/latest), which the README's
  download button links to. It can also be run by hand from the **Actions** tab. The app is unsigned: on first launch,
  allow it under **System Settings → Privacy & Security → Open Anyway**.

- `.github/workflows/pages.yml` (GitHub Pages deploy) only runs in the upstream repository,
  so it no longer fails in this fork.

## Tests

- New: `apps/web/test/zoom.test.ts`, `e2e/zoom.spec.ts`.
- Updated: `e2e/studio.spec.ts` and `e2e/adversarial.spec.ts` for the new layout.
