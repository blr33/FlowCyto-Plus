import { useState } from 'react';
import { useStudio } from '../store/workspaceStore';
import { Icon } from './UI';

/** Files that can start a project on their own: event files or a saved FlowCyto workspace. */
export function canStartProject(files: FileList | File[]): boolean {
  return Array.from(files).some((f) => /\.(fcs|lmd|acs|flowcyto|json)$/i.test(f.name));
}

/** Clean start screen shown on launch instead of a demo dataset (fork change). */
export function Welcome() {
  const s = useStudio();
  const [name, setName] = useState('');
  const open = (files: FileList | File[]) => {
    if (!files.length) return;
    if (!canStartProject(files)) {
      s.notify('Add the .fcs files together with the workspace file to start a project.', 'warn');
      return;
    }
    s.upload(files, s.importSource, 'replace', name);
  };
  return (
    <div className="welcome" data-testid="welcome">
      <div className="welcomeTop row">
        <div className="brand row">
          <span>FlowCyto-Plus</span>
        </div>
        <div className="row ml-auto">
          <button
            type="button"
            className="flat headerTutorialBtn"
            data-testid="welcome-tutorial"
            onClick={() => s.setDialog('tutorial')}
          >
            <Icon name="book" size={14} />
            <span>Tutorial</span>
          </button>
          <button
            type="button"
            className="flat iconOnly"
            aria-label="Settings"
            title="Settings: import format, desktop vault, AI setup"
            onClick={() => s.setDialog('settings')}
          >
            <Icon name="settings" size={15} />
          </button>
          <button
            type="button"
            className="flat iconOnly"
            data-testid="theme-toggle"
            aria-label={s.light ? 'Dark Mode' : 'Light Mode'}
            onClick={() => s.setLight(!s.light)}
          >
            <Icon name={s.light ? 'moon' : 'sun'} size={15} />
          </button>
        </div>
      </div>
      <div className="welcomeBody">
        <h1>New project</h1>
        <input
          className="projectNameInput"
          data-testid="project-name"
          aria-label="Project name"
          placeholder="Project name"
          value={name}
          autoFocus
          onChange={(e) => setName(e.target.value)}
        />
        <label
          className="drop welcomeDrop"
          onDragOver={(e) => {
            if (e.dataTransfer?.types?.includes('Files')) {
              e.preventDefault();
              e.stopPropagation();
            }
          }}
          onDrop={(e) => {
            e.preventDefault();
            e.stopPropagation();
            open(e.dataTransfer.files);
          }}
        >
          <Icon name="import" size={28} />
          <strong>Drop your data here or click to choose files</strong>
          <span className="smallText">
            .fcs, .lmd, .acs, or a saved .flowcyto.json · FlowJo .wsp together with its .fcs files
          </span>
          <input
            className="sr-only"
            data-testid="welcome-file-input"
            type="file"
            multiple
            accept=".fcs,.lmd,.acs,.wsp,.xml,.csv,.tsv,.mtx,.json,.flowcyto"
            onChange={(e) => {
              if (e.target.files?.length) open(e.target.files);
              e.target.value = '';
            }}
          />
        </label>
        <p className="smallText">Files stay on this computer.</p>
      </div>
    </div>
  );
}
