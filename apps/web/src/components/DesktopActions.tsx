import { useEffect, useState } from 'react';
import { invoke } from '../store/desktop';
import { useStudio } from '../store/workspaceStore';

type VaultFile = {
  relativePath: string;
  extension?: string;
  sizeBytes?: number;
};

type InstallReport = {
  target?: string;
  format?: string;
  configPath: string;
  backupPath?: string | null;
  created?: boolean;
  dryRun?: boolean;
  command?: string;
  args?: string[];
};

type BridgeStatus = {
  running: boolean;
  url?: string;
  connectedClients?: number;
  lastError?: string | null;
};

const AGENT_TARGETS = [
  'codex',
  'claude-code',
  'claude-desktop',
  'antigravity',
  'chatgpt',
  'cursor',
  'windsurf',
  'gemini-cli',
  'vscode',
] as const;

function formatBytes(bytes?: number): string {
  if (bytes == null || !Number.isFinite(bytes)) return '';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function isValidWorkspaceFilename(path: string): boolean {
  const lower = path.trim().toLowerCase();
  return (
    (lower.endsWith('.flowcyto.json') && lower !== '.flowcyto.json') ||
    (lower.endsWith('.flowcyto') && lower !== '.flowcyto')
  );
}

export function DesktopActions() {
  const s = useStudio();
  const [root, setRoot] = useState('');
  const [path, setPath] = useState('workspace.flowcyto.json');
  const [files, setFiles] = useState<VaultFile[]>([]);
  const [bridge, setBridge] = useState<BridgeStatus | null>(null);
  const [status, setStatus] = useState('');
  const [target, setTarget] = useState<string>('codex');
  const [pendingInstall, setPendingInstall] = useState<{
    label: string;
    targets: string[];
    reports: InstallReport[];
  } | null>(null);

  async function refresh() {
    setRoot((await invoke<string>('vault_get_root')) ?? '');
    const items = await invoke<VaultFile[]>('vault_list_fcs');
    setFiles(items ?? []);
  }

  useEffect(() => {
    void refresh().catch((e) => setStatus(String(e)));
    void invoke<BridgeStatus>('ws_bridge_status')
      .then((info) => {
        if (info) setBridge(info);
      })
      .catch((e) => setStatus(String(e)));
  }, []);

  const relativePath = path.trim();
  const validWorkspacePath = isValidWorkspaceFilename(relativePath);
  const resolvedTargets = target === 'all' ? [...AGENT_TARGETS] : [target];

  const bridgeSummary = bridge?.running
    ? `Embedded WS bridge running (${bridge.url ?? 'ws://127.0.0.1:47831'}${
        typeof bridge.connectedClients === 'number' ? ` · ${bridge.connectedClients} clients` : ''
      })`
    : s.connected
      ? 'Connected to external WS bridge (ws://127.0.0.1:47831)'
      : bridge?.lastError
        ? `WS bridge offline (${bridge.lastError})`
        : 'WS bridge offline';

  return (
    <section className="desktopActions">
      <div className="row spread wrap">
        <strong>Desktop Vault &amp; AI Setup</strong>
        <small>{bridgeSummary}</small>
      </div>

      <div className="row">
        <input
          aria-label="Vault root"
          placeholder="Path to local cytometry vault folder"
          value={root}
          onChange={(e) => setRoot(e.target.value)}
        />
        <button
          type="button"
          onClick={() =>
            s.task(async () => {
              const pinned = await invoke<string>('vault_set_root', { path: root });
              await refresh();
              setStatus('Vault folder set to ' + (pinned || root));
            })
          }
        >
          Set vault root
        </button>
        <button
          type="button"
          onClick={() =>
            s.task(async () => {
              await refresh();
              setStatus('Refreshed vault files');
            })
          }
        >
          Refresh
        </button>
      </div>

      <details>
        <summary>{files.length} vault event files (click to open in Studio)</summary>
        {files.length === 0 ? (
          <small>No .fcs, .lmd, or .acs files found in the pinned vault folder.</small>
        ) : (
          <div className="list">
            {files.map((f) => {
              const fileName = f.relativePath.split(/[\\/]/).at(-1) || f.relativePath;
              const sizeLabel = formatBytes(f.sizeBytes);
              return (
                <button
                  type="button"
                  key={f.relativePath}
                  onClick={() =>
                    s.task(async () => {
                      const raw = await invoke<number[] | ArrayBuffer>('vault_read_fcs', {
                        relativePath: f.relativePath,
                      });
                      await s.importFiles([{ name: fileName, bytes: new Uint8Array(raw) }]);
                      setStatus('Opened ' + f.relativePath + ' from vault');
                    })
                  }
                >
                  {f.relativePath}
                  {sizeLabel ? ` (${sizeLabel})` : ''}
                </button>
              );
            })}
          </div>
        )}
      </details>

      <div className="row wrap">
        <input
          aria-label="Vault workspace path"
          placeholder="workspace.flowcyto.json"
          value={path}
          onChange={(e) => setPath(e.target.value)}
        />
        <button
          type="button"
          disabled={!validWorkspacePath}
          title="Save current gates, compensation, transforms, and study settings into the pinned vault"
          onClick={() =>
            s.task(async () => {
              await invoke('vault_write_workspace', { relativePath, workspace: s.workspace() });
              s.markSaved();
              setStatus('Saved workspace to ' + relativePath);
            })
          }
        >
          Save to Vault
        </button>
        <button
          type="button"
          disabled={!validWorkspacePath}
          title="Load saved gates, compensation, and study settings from the pinned vault"
          onClick={() =>
            s.task(async () => {
              const workspace = await invoke('vault_read_workspace', { relativePath });
              const fileName = relativePath.split(/[\\/]/).at(-1) || 'workspace.flowcyto.json';
              await s.importFiles([
                {
                  name: fileName,
                  bytes: new TextEncoder().encode(JSON.stringify(workspace)),
                },
              ]);
              setStatus('Opened workspace ' + relativePath + ' from vault');
            })
          }
        >
          Open from Vault
        </button>
      </div>
      {relativePath && !validWorkspacePath ? (
        <small>Workspace path must end with .flowcyto.json or .flowcyto.</small>
      ) : (
        <small>
          Save/Open stores gates, transforms, and compensation in your vault. Click an event file above to load raw FCS/LMD/ACS data.
        </small>
      )}

      <div className="row wrap">
        <select
          aria-label="Agent target"
          value={target}
          onChange={(e) => {
            setTarget(e.target.value);
            setPendingInstall(null);
          }}
        >
          {AGENT_TARGETS.map((t) => (
            <option key={t} value={t}>
              {t}
            </option>
          ))}
          <option value="all">all (9 agents)</option>
        </select>
        <button
          type="button"
          onClick={() =>
            s.task(async () => {
              const reports = await invoke<InstallReport[]>('install_agent_configs', {
                targets: resolvedTargets,
                dryRun: true,
              });
              setPendingInstall({
                label: target,
                targets: resolvedTargets,
                reports: reports ?? [],
              });
              setStatus(
                `Preview ready for ${target} (${(reports ?? []).length} config path${(reports ?? []).length === 1 ? '' : 's'}). Review and click Confirm Install.`,
              );
            })
          }
        >
          Preview Config Paths
        </button>
      </div>

      {pendingInstall && (
        <div className="diagBox" data-testid="agent-install-preview">
          <div className="row spread wrap">
            <strong>
              Confirm MCP setup for {pendingInstall.label} ({pendingInstall.reports.length} file
              {pendingInstall.reports.length === 1 ? '' : 's'})
            </strong>
            <small>Existing files are backed up (.bak) with 0600 permissions</small>
          </div>
          <div className="list">
            {pendingInstall.reports.map((rep, idx) => (
              <div key={`${rep.configPath}-${idx}`}>
                <code>{rep.configPath}</code>{' '}
                <small>
                  {rep.created === false ? '(merge + backup)' : rep.created === true ? '(create)' : ''}
                </small>
                {rep.command && (
                  <div>
                    <small>
                      Launcher: <code>{[rep.command, ...(rep.args ?? [])].join(' ')}</code>
                    </small>
                  </div>
                )}
              </div>
            ))}
          </div>
          <div className="row wrap">
            <button
              type="button"
              className="primary"
              onClick={() =>
                s.task(async () => {
                  const applied = await invoke<InstallReport[]>('install_agent_configs', {
                    targets: pendingInstall.targets,
                    dryRun: false,
                  });
                  const backups = (applied ?? []).filter((r) => Boolean(r.backupPath)).length;
                  const label = pendingInstall.label;
                  setPendingInstall(null);
                  setStatus(
                    `Installed for ${label}${backups > 0 ? ` (${backups} backup${backups === 1 ? '' : 's'} created)` : ''}`,
                  );
                })
              }
            >
              Confirm Install
            </button>
            <button
              type="button"
              onClick={() => {
                setPendingInstall(null);
                setStatus('AI agent install cancelled');
              }}
            >
              Cancel
            </button>
          </div>
        </div>
      )}

      {status && <p>{status}</p>}
    </section>
  );
}
