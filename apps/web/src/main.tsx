import { Component, lazy, Suspense, useRef, useState, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import '@fontsource/ibm-plex-sans/400.css';
import '@fontsource/ibm-plex-sans/500.css';
import '@fontsource/ibm-plex-sans/600.css';
import '@fontsource/ibm-plex-sans/700.css';
import '@fontsource/ibm-plex-mono/400.css';
import '@fontsource/ibm-plex-mono/500.css';
import '@fontsource/ibm-plex-mono/600.css';
import '@fontsource/ibm-plex-mono/700.css';
import '@fontsource/source-sans-3/400.css';
import '@fontsource/source-sans-3/500.css';
import '@fontsource/source-sans-3/600.css';
import '@fontsource/source-sans-3/700.css';
import '@fontsource/source-code-pro/400.css';
import '@fontsource/source-code-pro/500.css';
import '@fontsource/source-code-pro/600.css';
import '@fontsource/source-code-pro/700.css';
import { useStudio, useWorkspace, Context, tabs, type Tab } from './store/workspaceStore';
import { start, popout, notionEmbed } from './store/windowManager';
import { WorkspaceTree } from './components/WorkspaceTree';
import { CanvasWorkspace } from './components/CanvasWorkspace';
import { CytoPlot } from './components/plots/CytoPlot';
import { Overlays, AiConsoleDrawer } from './components/Overlays';
import { Icon, num, pct } from './components/UI';
import './style.css';

const CompensationEditor = lazy(() =>
  import('./components/CompensationEditor').then((m) => ({ default: m.CompensationEditor })),
);
const StatsAndAssaysView = lazy(() =>
  import('./components/StatsAndAssaysView').then((m) => ({ default: m.StatsAndAssaysView })),
);
const HighDimExplorer = lazy(() =>
  import('./components/HighDimExplorer').then((m) => ({ default: m.HighDimExplorer })),
);
const LayoutComposer = lazy(() =>
  import('./components/LayoutComposer').then((m) => ({ default: m.LayoutComposer })),
);

function BrandGlyph() {
  return (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" aria-hidden>
      <circle cx="12" cy="12" r="9" stroke="currentColor" strokeWidth="1.6" strokeOpacity="0.28" />
      <path d="M5 14c3.2 0 4.8-5 8-5 2.3 0 3.7 1.6 3.7 3.6 0 2.6-2.4 4.8-5.2 5.4" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
      <circle cx="13.5" cy="11.5" r="2.1" fill="var(--gate)" />
    </svg>
  );
}

function NotionEmbedView() {
  const s = useStudio();
  const parentId = s.gate?.parentId ?? 'root';
  const parentCount = s.count(parentId);
  const activeCount = s.count(s.gateId);
  const openHref = (() => {
    const u = new URL(window.location.href);
    u.searchParams.delete('embed');
    return u.toString();
  })();
  return (
    <div className="notionEmbed" data-testid="notion-embed-view">
      <div className="notionEmbedBar row spread">
        <div className="row" style={{ gap: 8 }}>
          <BrandGlyph />
          <strong>{s.sample.name}</strong>
          <code className="muted" data-testid="gate-count">
            {num(activeCount)} ({pct(activeCount, parentCount)})
          </code>
        </div>
        <div className="row" style={{ gap: 6 }}>
          <select aria-label="Population" value={s.gateId} onChange={(e) => s.select(e.target.value)}>
            <option value="root">All Events</option>
            {s.gates.map((g) => (
              <option key={g.id} value={g.id}>
                {g.name}
              </option>
            ))}
          </select>
          <button
            type="button"
            className="flat iconOnly"
            data-testid="theme-toggle"
            aria-label={s.light ? 'Dark Mode' : 'Light Mode'}
            onClick={() => s.setLight(!s.light)}
          >
            <Icon name={s.light ? 'moon' : 'sun'} size={14} />
          </button>
          <a className="notionOpenLink" href={openHref} target="_blank" rel="noreferrer">
            Open in FlowCyto
          </a>
        </div>
      </div>
      <div className="notionEmbedBody">
        <CytoPlot v={s.view} gate={s.gate} lut={s.lut} />
      </div>
    </div>
  );
}

function Studio() {
  const s = useWorkspace();
  const [draggingFiles, setDraggingFiles] = useState(false);
  const dragDepth = useRef(0);
  if (s.syncError)
    return (
      <div className="loading" role="alert">
        {s.syncError}
      </div>
    );
  const Page = {
    canvas: CanvasWorkspace,
    layout: LayoutComposer,
    compensation: CompensationEditor,
    stats: StatsAndAssaysView,
    highdim: HighDimExplorer,
  }[s.tab];
  const appClass = [
    'app',
    popout ? 'popout' : '',
    notionEmbed ? 'embed' : '',
    !popout && !notionEmbed && s.sidebarCollapsed ? 'sidebar-collapsed' : '',
    !popout && !notionEmbed && s.zen ? 'zen' : '',
  ]
    .filter(Boolean)
    .join(' ');
  return (
    <Context.Provider value={s}>
      <div
        className={appClass}
        data-theme={s.light ? 'light' : 'dark'}
        onDragEnter={(e) => {
          if (e.dataTransfer?.types?.includes('Files')) {
            e.preventDefault();
            dragDepth.current++;
            setDraggingFiles(true);
          }
        }}
        onDragOver={(e) => {
          if (e.dataTransfer?.types?.includes('Files')) e.preventDefault();
        }}
        onDragLeave={() => {
          dragDepth.current = Math.max(0, dragDepth.current - 1);
          if (dragDepth.current === 0) setDraggingFiles(false);
        }}
        onDrop={(e) => {
          e.preventDefault();
          dragDepth.current = 0;
          setDraggingFiles(false);
          if (e.dataTransfer.files.length) s.upload(e.dataTransfer.files);
        }}
      >
        {popout ? (
          <CanvasWorkspace key={s.study.fixture + s.index} />
        ) : notionEmbed ? (
          <NotionEmbedView />
        ) : (
          <>
            {!s.zen && (
              <header className="row">
                <div className="brand row">
                  <button
                    type="button"
                    className="flat railToggle"
                    title={s.sidebarCollapsed ? 'Show sidebar (⌘\\)' : 'Hide sidebar (⌘\\)'}
                    aria-label="Toggle sidebar"
                    onClick={() => s.setSidebarCollapsed(!s.sidebarCollapsed)}
                  >
                    <Icon name="sidebar" size={15} />
                  </button>
                  <BrandGlyph />
                  <span>FlowCyto</span>
                </div>
                <nav className="row">
                  {(Object.keys(tabs) as Tab[]).map((k) => (
                    <button
                      key={k}
                      data-testid={'tab-' + k}
                      className={s.tab === k ? 'current' : ''}
                      onClick={() => s.setTab(k)}
                    >
                      <Icon name={k} size={15} />
                      {tabs[k]}
                    </button>
                  ))}
                </nav>
                <div className="row ml-auto headerActions">
                  <button
                    type="button"
                    className="headerOpenBtn"
                    data-testid="header-open-data"
                    title="New workspace, load FCS/LMD/WSP files, or pick a demo (⌘O)"
                    onClick={() => s.openImport('replace')}
                  >
                    <Icon name="folder" size={14} />
                    <span>Open / New</span>
                  </button>
                  <button
                    type="button"
                    className="headerSaveBtn"
                    data-testid="header-save-workspace"
                    title="Save workspace as .flowcyto.json (⌘S)"
                    onClick={() => s.saveWorkspaceFile()}
                  >
                    <Icon name="save" size={14} />
                    <span>Save{s.dirty ? ' •' : ''}</span>
                  </button>
                  <button
                    type="button"
                    className="cmdTrigger"
                    aria-label="Command palette"
                    onClick={() => s.setDialog('palette')}
                  >
                    <Icon name="search" size={14} />
                    <span>Commands</span>
                    <code>⌘K</code>
                  </button>
                  <button
                    type="button"
                    className="flat iconOnly"
                    data-testid="theme-toggle"
                    aria-label={s.light ? 'Dark Mode' : 'Light Mode'}
                    title={s.light ? 'Switch to Dark Mode' : 'Switch to Light Mode'}
                    onClick={() => s.setLight(!s.light)}
                  >
                    <Icon name={s.light ? 'moon' : 'sun'} size={15} />
                  </button>
                </div>
              </header>
            )}
            {!s.sidebarCollapsed && !s.zen && <WorkspaceTree />}
            <main>
              <Suspense fallback={<p className="page">Loading view…</p>}>
                <Page
                  key={
                    s.study.fixture +
                    s.index +
                    s.data.sampleName +
                    s.data.channels.map((c) => c.name).join('|')
                  }
                />
              </Suspense>
            </main>
            {!s.zen && <AiConsoleDrawer />}
          </>
        )}
        <Overlays />
        {draggingFiles && (
          <div className="dropVeil" aria-hidden>
            <div className="card dropCard">
              <Icon name="import" size={26} />
              <strong>Drop files to open</strong>
              <span className="muted">.fcs · .lmd · .acs · .wsp · .xml · .flowcyto</span>
            </div>
          </div>
        )}
        {s.notice && (
          <button className="toast" role="status" onClick={() => s.notify('')}>
            {s.notice}
            <Icon name="close" />
          </button>
        )}
        {s.busy && (
          <div className="busy" aria-label="Computing">
            <div />
          </div>
        )}
      </div>
    </Context.Provider>
  );
}
class StudioErrorBoundary extends Component<
  { children: ReactNode },
  { hasError: boolean; error: unknown }
> {
  state: { hasError: boolean; error: unknown } = { hasError: false, error: null };
  static getDerivedStateFromError(error: unknown) {
    return { hasError: true, error };
  }
  render() {
    if (this.state.hasError) {
      const message =
        this.state.error instanceof Error ? this.state.error.message : String(this.state.error);
      return (
        <div className="loading" role="alert">
          <p>FlowCyto encountered a rendering error: {message}</p>
          <button
            className="primary"
            onClick={() => {
              this.setState({ hasError: false, error: null });
              window.location.reload();
            }}
          >
            Reload Studio
          </button>
        </div>
      );
    }
    return this.props.children;
  }
}

const root = createRoot(document.getElementById('root')!);
root.render(
  <div className="loading">
    <img src="./flowcyto-icon.svg" width="42" alt="" />
    Opening FlowCyto…
  </div>,
);
start()
  .then(() =>
    root.render(
      <StudioErrorBoundary>
        <Studio />
      </StudioErrorBoundary>,
    ),
  )
  .catch((e) => root.render(<p role="alert">{String(e)}</p>));
