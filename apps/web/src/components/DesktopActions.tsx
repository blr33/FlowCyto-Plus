import { useEffect, useState } from 'react';
import { invoke } from '../store/desktop';
import { useStudio } from '../store/workspaceStore';

export function DesktopActions() {
  const s = useStudio();
  const [root, setRoot] = useState(''),
    [path, setPath] = useState('workspace.flowcyto.json');
  const [files, list] = useState<string[]>([]),
    [status, show] = useState('');
  const [target, select] = useState('codex');
  async function refresh() {
    setRoot((await invoke<string>('vault_get_root')) ?? '');
    const items = await invoke<{ relativePath: string }[]>('vault_list_fcs');
    list((items ?? []).map((item) => item.relativePath));
  }
  useEffect(() => {
    void refresh().catch((e) => show(String(e)));
    void invoke<{ running: boolean }>('ws_bridge_status')
      .then((status) => {
        if (status) show(status.running ? 'Bridge running' : 'Bridge offline');
      })
      .catch((e) => show(String(e)));
  }, []);
  const relativePath = path.trim();
  return (
    <section className="desktopActions">
      <div className="row">
        <input aria-label="Vault root" value={root} onChange={(e) => setRoot(e.target.value)} />
        <button
          onClick={() =>
            s.task(async () => {
              await invoke('vault_set_root', { path: root });
              await refresh();
            })
          }
        >
          Set vault root
        </button>
      </div>
      <details>
        <summary>{files.length} vault event files</summary>
        {files.map((f) => (
          <div key={f}>{f}</div>
        ))}
      </details>
      <div className="row wrap">
        <input aria-label="Vault workspace path" value={path} onChange={(e) => setPath(e.target.value)} />
        <button
          disabled={!relativePath}
          onClick={() =>
            s.task(async () => {
              await invoke('vault_write_workspace', { relativePath, workspace: s.workspace() });
              s.markSaved();
              show('Saved ' + relativePath);
            })
          }
        >
          Save to Vault
        </button>
        <button
          disabled={!relativePath}
          onClick={() =>
            s.task(async () => {
              const workspace = await invoke('vault_read_workspace', { relativePath });
              await s.importFiles([
                {
                  name: 'workspace.flowcyto.json',
                  bytes: new TextEncoder().encode(JSON.stringify(workspace)),
                },
              ]);
            })
          }
        >
          Open from Vault
        </button>
      </div>
      <div className="row">
        <select aria-label="Agent target" value={target} onChange={(e) => select(e.target.value)}>
          {[
            'codex',
            'claude-code',
            'claude-desktop',
            'antigravity',
            'chatgpt',
            'cursor',
            'windsurf',
            'gemini-cli',
            'vscode',
          ].map((t) => (
            <option key={t}>{t}</option>
          ))}
        </select>
        <button
          onClick={() =>
            s.task(async () => {
              const targets = [target];
              const reports = await invoke<{ configPath: string }[]>('install_agent_configs', {
                targets,
                dryRun: true,
              });
              if (
                !confirm(
                  'Install FlowCyto for ' +
                    target +
                    ' in ' +
                    reports.map((r) => r.configPath).join(', ') +
                    '?',
                )
              )
                return;
              await invoke('install_agent_configs', { targets, dryRun: false });
              show('Installed for ' + target);
            })
          }
        >
          Install AI Agents
        </button>
      </div>
      <p>{status}</p>
    </section>
  );
}
