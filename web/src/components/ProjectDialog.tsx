import { useEffect, useState } from 'react';
import type { StartedProject } from '../api';
import { Modal } from './Modal';
import './project-launch.css';

type ProjectForms = typeof import('./ProjectStart');
let loadedForms: ProjectForms | undefined;

/** Load the project forms and their WebGL renderer only when a project is opened. */
export function ProjectDialog({ mode, ...props }: {
  mode: 'new' | 'existing' | 'resume';
  home: string;
  deviceId: string;
  deviceName: string;
  onClose(): void;
  onStarted(project: StartedProject): void;
}) {
  const [forms, setForms] = useState(loadedForms);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    if (forms) return;
    let active = true;
    import('./ProjectStart').then(module => {
      loadedForms = module;
      if (active) setForms(module);
    }, () => {
      if (active) setFailed(true);
    });
    return () => { active = false; };
  }, [forms]);

  if (!forms) {
    return <Modal title={mode === 'resume' ? '過去の会話を再開' : 'プロジェクトを開く'} onClose={props.onClose}>
      <p className="project-launch-fields" role={failed ? 'alert' : 'status'}>
        {failed ? '画面を読み込めませんでした。再読み込みしてから、もう一度開いてください。' : '読み込んでいます…'}
      </p>
    </Modal>;
  }
  return mode === 'resume'
    ? <forms.ResumeConversation {...props} />
    : <forms.ProjectStart {...props} initialMode={mode} />;
}
