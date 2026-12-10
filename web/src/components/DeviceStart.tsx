import { GlassButton } from '@/components/liquid-glass/glass-button';
import { WorkspaceArtwork } from './WorkspaceBrand';
import { Icon } from './Icon';
import { useRef, useState } from 'react';
import { startProject, type StartedProject } from '../api';
import type { Device } from '../devices';

export function DeviceStart({ devices, ready, onStarted, onManageDevices }: {
  devices: Device[];
  ready: boolean;
  onStarted(deviceId: string, project: StartedProject): void;
  onManageDevices(): void;
}) {
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState('');
  const lock = useRef(false);

  return <section className="device-start" aria-label="ターミナルを開くデバイス">
    <WorkspaceArtwork />
    <div className="launch-content">
      <h2>ターミナルを開く</h2>
      <p className="dim">選んだデバイスのホームディレクトリで開きます。</p>
      {!ready && <p role="status">デバイスを読み込んでいます…</p>}
      <div className="device-start-list">
        {ready && devices.map(device => <button
          key={device.id}
          className="btn device-start-option"
          disabled={busy !== null || !device.connected}
          onClick={async () => {
            if (lock.current) return;
            lock.current = true; setBusy(device.id); setError('');
            try {
              const project = await startProject({ mode: 'existing', dir: '~', agent: 'shell' }, device.id);
              onStarted(device.id, project);
            } catch (err) { setError((err as Error).message); }
            finally { lock.current = false; setBusy(null); }
          }}
        >
          <span className="launch-device-icon"><Icon name="screen" /></span>
          <span className="launch-device-name">
            <strong>{device.name}</strong>
            <small>{busy === device.id ? '開いています…' : device.connected ? device.server?.home || '~' : device.error || '接続待ち'}</small>
          </span>
          <Icon name="chevron-right" />
        </button>)}
      </div>
      {error && <p className="inline-error" role="alert">{error}</p>}
    </div>
    <footer className="launch-actions">
      <GlassButton size="lg" tint={0.12} icon={<Icon name="settings" />} iconPosition="start"
        disabled={busy !== null} onClick={onManageDevices}>デバイス接続を管理</GlassButton>
    </footer>
  </section>;
}
