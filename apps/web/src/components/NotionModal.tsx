import { useState } from 'react';
import { buildNotionEmbedUrl } from '@flowcyto/cyto-core';
import { useStudio } from '../store/workspaceStore';
import { run, useResult } from '../store/compute';
import { Icon, Modal, save } from './UI';

export function NotionModal({ close }: { close: () => void }) {
  const s = useStudio();
  const [targetType, setTargetType] = useState<'parentPageId' | 'databaseId' | 'appendToPageId'>('parentPageId');
  const [targetId, setTargetId] = useState('');
  const [title, setTitle] = useState(() => `${s.study.workspace.name || s.sample.name} · FlowCyto Report`);
  const [includeDiagnostics, setIncludeDiagnostics] = useState(true);
  const [includeComparison, setIncludeComparison] = useState(true);
  const [notes, setNotes] = useState('');

  const isWebOrigin =
    typeof window !== 'undefined' &&
    /^https?:\/\//i.test(window.location.origin) &&
    !/tauri\.localhost$/i.test(window.location.hostname);
  const origin = isWebOrigin
    ? window.location.origin + window.location.pathname
    : 'https://jameshyojaelee.github.io/FlowCyto/';

  const embedUrl = buildNotionEmbedUrl(origin, {
    fixture: s.study.fixture !== 'local' ? s.study.fixture : undefined,
    sample: s.index,
    gate: s.gateId !== 'root' ? s.gateId : undefined,
    x: s.view.x,
    y: s.view.y,
    theme: s.light ? 'light' : 'dark',
  });

  const cleanTarget = /^[0-9a-fA-F-]{32,36}$/.test(targetId.trim()) ? targetId.trim() : undefined;
  const report = useResult(
    () =>
      run('notionReport', s.study, s.index, {
        title,
        embedUrl,
        parentPageId: targetType === 'parentPageId' ? cleanTarget : undefined,
        databaseId: targetType === 'databaseId' ? cleanTarget : undefined,
        includeDiagnostics,
        includeComparison,
        notes: notes.trim() || undefined,
      }),
    [s.study, s.index, title, embedUrl, targetType, cleanTarget, includeDiagnostics, includeComparison, notes],
  );

  const cliFlag =
    targetType === 'databaseId'
      ? '--database'
      : targetType === 'appendToPageId'
        ? '--append-page'
        : '--parent-page';
  const cliCmd = `NOTION_TOKEN="secret_..." flowcyto notion publish *.fcs ${cliFlag} ${cleanTarget ?? '<notion-id>'} --title ${JSON.stringify(title)} --plots`;

  async function copyText(text: string, label: string) {
    try {
      await navigator.clipboard?.writeText(text);
      s.notify(label);
    } catch {
      s.notify('Prepared ' + label + ' (clipboard unavailable in this context)');
    }
  }

  return (
    <Modal id="notion-modal" title="Notion ELN Report & Embed" close={close}>
      <p>
        Export clean Notion Markdown, REST API JSON blocks, or a live interactive <code>?embed=notion</code>{' '}
        block for your Electronic Lab Notebook.
      </p>
      <div className="notionGrid">
        <label>
          Report title
          <input value={title} onChange={(e) => setTitle(e.target.value)} aria-label="Report title" />
        </label>
        <label>
          Target
          <select
            aria-label="Notion target type"
            value={targetType}
            onChange={(e) => setTargetType(e.target.value as 'parentPageId' | 'databaseId' | 'appendToPageId')}
          >
            <option value="parentPageId">Parent Page</option>
            <option value="databaseId">Database Row</option>
            <option value="appendToPageId">Append to Page</option>
          </select>
        </label>
        <label>
          Notion Page / DB ID
          <input
            value={targetId}
            onChange={(e) => setTargetId(e.target.value)}
            placeholder="32-char page or database ID (optional for Markdown)"
            aria-label="Notion ID"
          />
        </label>
        <label>
          Experiment notes
          <input
            value={notes}
            onChange={(e) => setNotes(e.target.value)}
            placeholder="Optional summary or gating rationale…"
            aria-label="Experiment notes"
          />
        </label>
      </div>
      <div className="row wrap">
        <label>
          <input
            type="checkbox"
            checked={includeDiagnostics}
            onChange={(e) => setIncludeDiagnostics(e.target.checked)}
          />
          Include panel diagnostics
        </label>
        <label>
          <input
            type="checkbox"
            checked={includeComparison}
            onChange={(e) => setIncludeComparison(e.target.checked)}
          />
          Include cohort comparison
        </label>
      </div>
      {report.value && <pre className="notionPreview">{report.value.markdown}</pre>}
      {report.error && <p className="warn">{report.error}</p>}
      <div className="row wrap">
        <button
          type="button"
          className="primary"
          data-testid="notion-copy-md"
          disabled={!report.value}
          onClick={() => report.value && void copyText(report.value.markdown, 'Copied Notion Markdown')}
        >
          <Icon name="check" size={14} />
          Copy for Notion
        </button>
        <button
          type="button"
          data-testid="notion-download-md"
          disabled={!report.value}
          onClick={() => report.value && save('flowcyto-notion-report.md', report.value.markdown, 'text/markdown')}
        >
          Download .md
        </button>
        <button
          type="button"
          data-testid="notion-download-json"
          disabled={!report.value}
          onClick={() =>
            report.value &&
            save(
              'flowcyto-notion-blocks.json',
              JSON.stringify(report.value.pagePayload ?? { title: report.value.title, blocks: report.value.blocks }, null, 2),
              'application/json',
            )
          }
        >
          Download .notion.json
        </button>
        <button
          type="button"
          data-testid="notion-copy-embed"
          onClick={() => void copyText(embedUrl, 'Copied Notion embed URL')}
        >
          Copy Embed URL
        </button>
      </div>
      <div className="notionCliBox">
        <span className="smallText">Direct CLI / Agent Publish Command</span>
        <code>{cliCmd}</code>
      </div>
    </Modal>
  );
}
