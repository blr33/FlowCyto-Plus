# FlowCyto web studio verification

Run from the repository root after building cyto-data and cyto-core.

```sh
npm run typecheck -w @flowcyto/web
npm run build -w @flowcyto/web
npm run test -w @flowcyto/web
npm run test:smoke -w @flowcyto/web
```

## Local results

- TypeScript passed. Vite built 80 modules with no warnings. The main JavaScript chunk was 485.37 kB (152.35 kB gzip) and the worker was 229.54 kB.
- All six Vitest tests passed. Cases cover direct core gate-count parity, mixed coordinate systems, QC denominators, compensation matrix inversion on migration, spectral correction, sample alignment, stored ACS, chained LMD, assays, and vector output.
- The Playwright smoke test serves the built assets through request interception. It requires Playwright Chromium. It checks both themes, 1280 × 800 and 1920 × 1080 canvas layouts, all fixtures and tabs, five new gate geometries, drag and undo, group of QC controls, visual modes, compensation, projection and clustering, and the no-worker fallback. The final run had zero page exceptions and no overflow in the checked containers. Tables, the sample tree and long lists scroll independently.
- During one 60-step quadrant drag on the 12,000-event synthetic donor, Chromium delivered 60.00 requestAnimationFrame callbacks per second. The selected population changed from 1,063 events to zero and undo restored 1,063. This measures browser frame timing under this workload. It does not measure completed DAG evaluations per second or establish throughput on larger files.
- Playwright tested all nine downloads, re-imported WSP, Gating-ML and workspace JSON, and intercepted the WebSocket to exercise four message types. Screenshots in test-results show the simulated bridge connection. No live MCP process was used. Summary-only remote updates display a notification because they carry no gate geometry.
- A separate check opened the one-page 960 × 760 PDF with pypdf in strict mode, parsed SVG, WSP, Gating-ML and Prism XML, verified ZIP CRCs and compiled the bundled Python scripts. The Python bundle contained 12,000 event rows and the statistics CSV contained 15 population rows. Third-party scientific applications were not run.
- The core QC mask retains 11,100 of 12,000 events. Its six flagged equal-event bins cover 7,200 to 8,099 acquisition units. The fixture generator specifies a burst interval of 7,200 to 7,420 units. The ribbon uses the core mask.
- The studio runs core proposal heuristics and reports their scores. The REPL uses an isolated workspace snapshot. Cluster gates map sampled event IDs to a session-local channel. Save the statistics before leaving a session. A workspace file alone cannot restore this derived channel. ACS support follows the core ZIP reader, which accepts stored entries.
- The locked npm install reported four advisories across the shared workspace. The web production audit reported one high-severity advisory for zod 3.25.76 inherited through cyto-core (GHSA-mrhx-c7xc-m3w5). npm recommended a breaking major upgrade outside the web package.

## Playwright hooks

| Area | data-testid values |
| --- | --- |
| Header | theme-toggle, tab-canvas, tab-layout, tab-compensation, tab-stats, tab-highdim |
| Sidebar | fixture-switcher (pbmc, spectral, cytof, cycle, beads), sample-0, sample-1, gate-ai_cd4_cm, gate-ai_t_cells, apply-group, import-migrate |
| Canvas | primary-plot, mini-plot, gate-handle, gate-count, grid-toggle, transform-select, plot-type, lut-select, exclude-qc, fmo-toggle |
| Drawing | tool-select, tool-polygon, tool-rectangle, tool-ellipse, tool-quadrant, tool-range |
| Proposals | ai-propose-gates, proposal-modal, accept-proposals |
| Analyses | auto-compensate, ssm, solver-ols, solver-nnls, af-toggle, stats-table, run-dimred, promote-cluster |
| Layout | export-svg, export-pdf |
| Overlays | migration-modal, file-input, command-palette, repl-drawer, repl-toggle, repl-input |
