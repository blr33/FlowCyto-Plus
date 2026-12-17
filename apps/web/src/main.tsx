import { Component, lazy, Suspense, useEffect, useState, type ReactNode } from 'react';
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
import { useWorkspace, Context, tabs, type Tab } from './store/workspaceStore';
import { start, popout } from './store/windowManager';
import { WorkspaceTree } from './components/WorkspaceTree';
import { CanvasWorkspace } from './components/CanvasWorkspace';
import { Overlays, AiConsoleDrawer } from './components/Overlays';
import { Icon } from './components/UI';
import './style.css';

type FontPreset = 'native' | 'plex' | 'source' | 'publication';
const FONT_STORAGE_KEY = 'flowcyto:font-preset';
const FONT_PRESETS: ReadonlyArray<{ id: FontPreset; label: string }> = [
  { id: 'native', label: 'SF Pro' },
  { id: 'plex', label: 'IBM Plex' },
  { id: 'source', label: 'Source' },
  { id: 'publication', label: 'Helvetica' },
];

function resolveFontPreset(raw?: string | null): FontPreset {
  if (raw === 'plex' || raw === 'source' || raw === 'publication' || raw === 'native') {
    return raw;
  }
  return 'native';
}

function useFontPreset(): [FontPreset, (preset: FontPreset) => void] {
  const [preset, setPresetState] = useState<FontPreset>(() => {
    try {
      return resolveFontPreset(localStorage.getItem(FONT_STORAGE_KEY));
    } catch {
      return 'native';
    }
  });

  useEffect(() => {
    document.documentElement.dataset.fontPreset = preset;
  }, [preset]);

  useEffect(() => {
    const onStorage = (e: StorageEvent) => {
      if (e.key === FONT_STORAGE_KEY) {
        setPresetState(resolveFontPreset(e.newValue));
      }
    };
    window.addEventListener('storage', onStorage);
    let channel: BroadcastChannel | null = null;
    if (typeof BroadcastChannel !== 'undefined') {
      try {
        channel = new BroadcastChannel('flowcyto-font-preset');
        channel.onmessage = (e) => {
          if (typeof e.data === 'string') setPresetState(resolveFontPreset(e.data));
        };
      } catch {
        channel = null;
      }
    }
    return () => {
      window.removeEventListener('storage', onStorage);
      channel?.close();
    };
  }, []);

  const setPreset = (next: FontPreset) => {
    const resolved = resolveFontPreset(next);
    setPresetState(resolved);
    try {
      localStorage.setItem(FONT_STORAGE_KEY, resolved);
    } catch {
      // ignore storage quota errors
    }
    try {
      const ch = new BroadcastChannel('flowcyto-font-preset');
      ch.postMessage(resolved);
      ch.close();
    } catch {
      // ignore BroadcastChannel unavailability
    }
  };

  return [preset, setPreset];
}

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

function Studio() {
  const s = useWorkspace();
  const [fontPreset, setFontPreset] = useFontPreset();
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
  return (
    <Context.Provider value={s}>
      <div
        className={popout ? 'app popout' : 'app'}
        data-theme={s.light ? 'light' : 'dark'}
        onDragOver={(e) => e.preventDefault()}
        onDrop={(e) => {
          e.preventDefault();
          if (e.dataTransfer.files.length) s.upload(e.dataTransfer.files);
        }}
      >
        {popout ? (
          <CanvasWorkspace key={s.study.fixture + s.index} />
        ) : (
          <>
            <header className="row">
              <div className="brand row">
                <img width="31" src="./flowcyto-icon.svg" alt="" />
                FlowCyto
              </div>
              <nav className="row">
                {(Object.keys(tabs) as Tab[]).map((k) => (
                  <button
                    key={k}
                    data-testid={'tab-' + k}
                    className={s.tab === k ? 'current' : ''}
                    onClick={() => s.setTab(k)}
                  >
                    <Icon name={k} />
                    {tabs[k]}
                  </button>
                ))}
              </nav>
              <div className="row ml-auto">
                <select
                  aria-label="Font preset"
                  data-testid="font-preset-select"
                  value={fontPreset}
                  onChange={(e) => setFontPreset(e.target.value as FontPreset)}
                  title="Typography preset"
                >
                  {FONT_PRESETS.map((f) => (
                    <option key={f.id} value={f.id}>
                      {f.label}
                    </option>
                  ))}
                </select>
                <button aria-label="Command palette" onClick={() => s.setDialog('palette')}>
                  <Icon name="search" />
                  <code>⌘ K</code>
                </button>
                <button
                  data-testid="theme-toggle"
                  title={s.light ? 'Dark Mode' : 'Light Mode'}
                  onClick={() => s.setLight(!s.light)}
                >
                  <Icon name={s.light ? 'moon' : 'sun'} />
                  {s.light ? 'Dark Mode' : 'Light Mode'}
                </button>
              </div>
            </header>
            <WorkspaceTree />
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
            <AiConsoleDrawer />
          </>
        )}
        <Overlays />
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
