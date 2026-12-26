import { useEffect, useMemo, useRef, useState } from 'react';
import { deviceOf, unscoped, scoped, devicePath, scopeState, routeAction, type Device } from './devices';
import type { ActionName, TmuxState } from './types';
import { subscribeState, type StateRecord } from './state-subscription';

// 古いブックマークに含まれた固定トークンは読み取らず、URLから取り除く。
const cleanUrl = new URL(location.href);
if (cleanUrl.searchParams.has('token')) {
  cleanUrl.searchParams.delete('token');
  history.replaceState(history.state, '', cleanUrl.pathname + cleanUrl.search + cleanUrl.hash);
}

export class AuthError extends Error {
  constructor(message: string, publicUrl?: string) { super(message); this.publicUrl = publicUrl; }
  publicUrl?: string;
}

async function request<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, {
    ...init,
    headers: {
      'Content-Type': 'application/json',
      ...(init?.headers || {}),
    },
  });
  const body = await res.json().catch(() => ({}));
  if (res.status === 401 || res.status === 403) throw new AuthError(body.error || 'Tailscaleによる本人確認が必要です', body.publicUrl);
  if (!res.ok) throw new Error((body as { error?: string }).error || res.statusText);
  return body as T;
}

export async function runAction(action: ActionName, params: Record<string, unknown> = {}): Promise<{ ok: true; result: string | null }> {
  // 一括片付けはデバイスごとに送り、それ以外の混在操作は拒否する。
  if (action === 'killIdleWindows' && Array.isArray(params.targets)) {
    const ids = params.targets as string[];
    if (new Set(ids.map(deviceOf)).size > 1) {
      const results = await Promise.all([...new Set(ids.map(deviceOf))].map(device => runAction(action, { targets: ids.filter(id => deviceOf(id) === device) })));
      return { ok: true as const, result: String(results.reduce((n, r) => n + Number(r.result || 0), 0)) };
    }
  }
  const route = routeAction(params);
  const result = await request<{ ok: true; result: string | null }>(devicePath(route.device, '/api/action'), {
    method: 'POST', body: JSON.stringify({ action, params: route.params }),
  });
  if (result.result && ['newSession', 'newWindow', 'launchAgent', 'splitPane'].includes(action)) result.result = scoped(route.device, result.result);
  return result;
}

export function fetchState(device = 'local') {
  return request<TmuxState>(devicePath(device, '/api/state'));
}

export function fetchCapture(target: string, lines = 2000, plain = false) {
  return request<{ target: string; text: string }>(devicePath(deviceOf(target),
    `/api/capture?target=${encodeURIComponent(unscoped(target))}&lines=${lines}${plain ? '&plain=1' : ''}`));
}


export function wsUrl(path: string, params: Record<string, string | number> = {}, device = 'local') {
  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  const values = { ...params };
  if (typeof values.session === 'string') device = deviceOf(values.session);
  for (const key of ['session', 'window']) if (typeof values[key] === 'string') values[key] = unscoped(values[key] as string);
  const qs = new URLSearchParams(Object.entries(values).map(([k, v]) => [k, String(v)]));
  const route = device === 'local' ? path : `/ws/devices/${encodeURIComponent(device)}/${path.slice('/ws/'.length)}`;
  return `${proto}//${location.host}${route}?${qs.toString()}`;
}

export const listDevices = (signal?: AbortSignal) => request<{ devices: Device[] }>('/api/devices', { signal });
export const addDevice = (device: { name: string; url: string }) => request<{ id: string }>('/api/devices', { method: 'POST', body: JSON.stringify(device) });
export const updateDevice = (id: string, device: { name: string; url: string }) => request('/api/devices/' + encodeURIComponent(id), { method: 'PUT', body: JSON.stringify(device) });
export const removeDevice = (id: string) => request('/api/devices/' + encodeURIComponent(id), { method: 'DELETE' });

/** デバイスごとに状態と接続を保持する。一台の切断で他の端末を巻き込まない。 */
export function useTmuxState() {
  const [devices, setDevices] = useState<Device[]>([{ id: 'local', name: 'このPC', local: true }]);
  const [devicesReady, setDevicesReady] = useState(false);
  const [records, setRecords] = useState<Record<string, StateRecord & { receivedAt: number }>>({});
  const [unauthorized, setUnauthorized] = useState(false);
  const [authUrl, setAuthUrl] = useState<string | undefined>();
  const [revision, setRevision] = useState(0);
  const subscriptions = useRef(new Map<string, ReturnType<typeof subscribeState>>());
  const reloadDevices = () => setRevision(v => v + 1);
  useEffect(() => {
    let stopped = false;
    let retry: ReturnType<typeof setTimeout> | undefined;
    let controller: AbortController | undefined;
    const reload = async () => {
      controller?.abort();
      controller = new AbortController();
      const attempt = controller;
      const signal = controller.signal;
      let timedOut = false;
      const timeout = setTimeout(() => { timedOut = true; attempt.abort(); }, 10000);
      try {
        const data = await listDevices(signal);
        if (!stopped && !signal.aborted) { setDevices(data.devices); setDevicesReady(true); setUnauthorized(false); }
      } catch (err) {
        if (!stopped && attempt === controller && (timedOut || !signal.aborted)) {
          setUnauthorized(err instanceof AuthError);
          setAuthUrl((err as AuthError).publicUrl);
          retry = setTimeout(reload, 5000);
        }
      } finally { clearTimeout(timeout); }
    };
    void reload();
    const wake = () => { clearTimeout(retry); void reload(); };
    window.addEventListener('online', wake);
    return () => { stopped = true; clearTimeout(retry); controller?.abort(); window.removeEventListener('online', wake); };
  }, [revision]);
  const signature = JSON.stringify(devices.map(({ id, name, url }) => ({ id, name, url })));
  useEffect(() => {
    for (const device of devices) {
      subscriptions.current.set(device.id, subscribeState({
        open: () => new WebSocket(wsUrl('/ws/events', {}, device.id)),
        read: signal => request<TmuxState>(devicePath(device.id, '/api/state'), { signal }),
        update: record => {
          setRecords(prev => ({ ...prev, [device.id]: { ...record, receivedAt: Date.now(),
            state: record.state ? scopeState(device, record.state) : prev[device.id]?.state } }));
          if (device.local && record.connected) setUnauthorized(false);
        },
        onError: err => {
          if (device.local && err instanceof AuthError) { setUnauthorized(true); setAuthUrl(err.publicUrl); }
          if (err instanceof AuthError) return 'disconnect';
        },
      }));
    }
    const wake = () => {
      if (document.visibilityState !== 'hidden') for (const subscription of subscriptions.current.values()) subscription.reconnect();
    };
    window.addEventListener('online', wake);
    document.addEventListener('visibilitychange', wake);
    return () => {
      window.removeEventListener('online', wake);
      document.removeEventListener('visibilitychange', wake);
      for (const subscription of subscriptions.current.values()) subscription.dispose();
      subscriptions.current.clear();
    };
  }, [signature]);
  const { available, state } = useMemo(() => {
    const available = devices.map(d => ({ ...d, connected: records[d.id]?.connected || false, error: records[d.id]?.error, server: records[d.id]?.state?.server, serverPid: records[d.id]?.state?.serverPid, receivedAt: records[d.id]?.receivedAt }));
    const snapshots = devices.flatMap(d => records[d.id]?.state ? [records[d.id].state!] : []);
    const state: TmuxState | null = snapshots.length ? {
      sessions: snapshots.flatMap(s => s.sessions), windows: snapshots.flatMap(s => s.windows), panes: snapshots.flatMap(s => s.panes),
      ts: Date.now(), server: records.local?.state?.server, serverPid: records.local?.state?.serverPid,
    } : null;
    return { available, state };
  }, [devices, records]);
  const refresh = () => { for (const subscription of subscriptions.current.values()) subscription.refresh(); };
  /** 接続状態のポップオーバーの『再接続』：デバイス一覧を取り直し、各デバイスの状態の購読を張り直す */
  const reconnect = () => { reloadDevices(); for (const subscription of subscriptions.current.values()) subscription.reconnect(); };
  return { state, devices: available, devicesReady, connected: !!records.local?.connected, unauthorized, authUrl, refresh, reconnect, reloadDevices };
}

export interface FileEntry {
  name: string;
  path: string;
  directory: boolean;
  size: number;
  modified: number;
  mime: string;
}
export interface FileListing {
  root: string;
  path: string;
  items: FileEntry[];
}
export function fetchFiles(pane: string, path = '', signal?: AbortSignal) {
  return request<FileListing>(devicePath(deviceOf(pane), `/api/files?${new URLSearchParams({ pane: unscoped(pane), path })}`), { signal });
}
export async function openFile(pane: string, path: string, root: string, signal?: AbortSignal) {
  const device = deviceOf(pane);
  const result = await request<{ url: string }>(devicePath(device, '/api/files/open'), { method: 'POST', body: JSON.stringify({ pane: unscoped(pane), path, root }), signal });
  return { url: devicePath(device, result.url) };
}

export interface ScreenStatus {
  available: boolean;
  width?: number;
  height?: number;
  fps?: number;
  viewers: number;
  streaming: boolean;
  error?: string | null;
}
export function fetchScreenStatus(signal?: AbortSignal) {
  return request<ScreenStatus>('/api/screen/status', { signal });
}
export function screenStreamUrl(attempt: number) {
  return `/api/screen/stream?attempt=${attempt}`;
}

export interface DesktopStatus {
  available: boolean;
  width?: number;
  height?: number;
  viewers: number;
  error?: string;
  /** H.264 の映像配信。古いサーバーにはない */
  video?: { available: boolean; encoder?: string; error?: string };
}
export function fetchDesktopStatus(signal?: AbortSignal, device = 'local') {
  return request<DesktopStatus>(devicePath(device, '/api/desktop/status'), { signal });
}

export async function measureDesktopRoundTrip(signal?: AbortSignal, device = 'local') {
  const start = performance.now();
  await request<{ ok: boolean }>(devicePath(device, '/api/desktop/ping'), { signal, cache: 'no-store' });
  return Math.round(performance.now() - start);
}

export function readDesktopClipboard(device = 'local', signal?: AbortSignal) {
  return request<{ text: string }>(devicePath(device, '/api/desktop/clipboard'), { signal, cache: 'no-store' });
}
export function writeDesktopClipboard(text: string, device = 'local', signal?: AbortSignal) {
  return request<{ ok: true }>(devicePath(device, '/api/desktop/clipboard'), { method: 'POST', body: JSON.stringify({ text }), signal });
}

export interface RecentProject { agent?: 'claude' | 'codex'; name: string; cwd: string; sessionId: string; modified: number; summary: string }
export interface StartedProject { sessionId: string; windowId: string; paneId: string; cwd: string }
export interface StartProjectOptions {
  mode: 'new' | 'existing'; name?: string; parent?: string; dir?: string;
  template?: 'none' | 'node' | 'python'; agent?: 'claude' | 'codex' | 'shell';
  prompt?: string; resumeId?: string; remoteControl?: boolean;
}
export const recentProjects = (signal?: AbortSignal, device = 'local') => request<{ projects: RecentProject[] }>(devicePath(device, '/api/projects/recent'), { signal });
export const startProject = async (options: StartProjectOptions, device = 'local') => {
  const result = await request<StartedProject>(devicePath(device, '/api/projects/start'), { method: 'POST', body: JSON.stringify(options) });
  return { ...result, sessionId: scoped(device, result.sessionId), windowId: scoped(device, result.windowId), paneId: scoped(device, result.paneId) };
};
export const remoteControl = (pane: string, connect = true) => request<{ url?: string; pending?: boolean }>(devicePath(deviceOf(pane), '/api/claude/remote-control'), { method: 'POST', body: JSON.stringify({ pane: unscoped(pane), connect }) });
export async function uploadFile(pane: string, path: string, root: string, file: File, signal?: AbortSignal, sync = false) {
  const query = new URLSearchParams({ pane: unscoped(pane), path, root, name: file.name });
  if (sync) query.set('sync', '1');
  const res = await fetch(devicePath(deviceOf(pane), `/api/files/upload?${query}`), {
    method: 'POST', body: file, signal, headers: { 'Content-Type': 'application/octet-stream' },
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(res.status === 413 ? '1ファイルは50MBまでです。' : body.error || 'アップロードできませんでした');
  return body as { name: string };
}
export function createTransferFolder(pane: string, path: string, root: string, name: string, merge: boolean, signal: AbortSignal) {
  return request<{ name: string }>(devicePath(deviceOf(pane), '/api/files/folder'), {
    method: 'POST', body: JSON.stringify({ pane: unscoped(pane), path, root, name, merge }), signal,
  });
}
export async function isSameFile(pane: string, path: string, root: string, file: File, signal: AbortSignal) {
  if (!globalThis.crypto?.subtle) return false;
  const hash = await crypto.subtle.digest('SHA-256', await file.arrayBuffer());
  const sha256 = Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, '0')).join('');
  const result = await request<{ unchanged: boolean }>(devicePath(deviceOf(pane), '/api/files/check'), {
    method: 'POST', body: JSON.stringify({ pane: unscoped(pane), path, root, name: file.name, size: file.size, sha256 }), signal,
  });
  return result.unchanged;
}
export const archiveFiles = async (pane: string, path: string, root: string, signal?: AbortSignal) => {
  const device = deviceOf(pane);
  const result = await request<{ url: string }>(devicePath(device, '/api/files/archive'), { method: 'POST', body: JSON.stringify({ pane: unscoped(pane), path, root }), signal });
  return { url: devicePath(device, result.url) };
};
/** sudo の承認要求。device は登録デバイスからの要求のときだけ付く（このPCの要求には無い）。 */
export interface Approval {
  id: string; cmd: string; cwd: string; detail: string; attempt: number; expiresAt: number;
  /** sudo を実行しているPCのホスト名と、パスワードを求められているユーザー（サーバーが自分で調べた値） */
  host?: string; user?: string;
  device?: { id: string; name: string; url?: string };
}
export const fetchApproval = (signal?: AbortSignal, device = 'local') => request<{ pending: Approval | null; secure: boolean }>(devicePath(device, '/api/approvals'), { signal, cache: 'no-store' });
export const answerApproval = (id: string, password: string, device = 'local') => request(devicePath(device, '/api/approvals/answer'), { method: 'POST', body: JSON.stringify({ id, password }) });
export const cancelApproval = (id: string, device = 'local') => request(devicePath(device, '/api/approvals/cancel'), { method: 'POST', body: JSON.stringify({ id }) });

/** 貼り付けた画像をサーバーへ送り、端末に貼れるファイルパスを受け取る */
export async function uploadPasteImage(scopedId: string, image: Blob) {
  const res = await fetch(devicePath(deviceOf(scopedId), '/api/paste-image'), {
    method: 'POST', body: image, headers: { 'Content-Type': image.type },
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(res.status === 413 ? '画像は20MBまでです。' : body.error || '画像を貼り付けできませんでした');
  return (body as { path: string }).path;
}

/** 添付したファイルをサーバーへ送り、端末に貼れるファイルパスを受け取る */
export async function uploadAttachment(scopedId: string, file: File) {
  const res = await fetch(devicePath(deviceOf(scopedId), `/api/paste-file?${new URLSearchParams({ name: file.name })}`), {
    method: 'POST', body: file, headers: { 'Content-Type': 'application/octet-stream' },
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(res.status === 413 ? '1ファイルは50MBまでです。' : body.error || '添付できませんでした');
  return (body as { path: string }).path;
}

export async function fetchAgentActivity(device: string, from: number, to: number, signal: AbortSignal) {
  const data = await request<{ metric?: string; turns: import('./agent-activity').AgentTurn[] }>(
    devicePath(device, `/api/agents/activity?from=${from}&to=${to}`), { signal },
  );
  if (data.metric !== 'progress-v1') throw new Error('接続先の tmux-web を更新してください。');
  return data.turns;
}

export const fetchVersion = (signal?: AbortSignal) => request<{ build: string | null }>('/api/version', { signal, cache: 'no-store' });

/** 別の PC の Files（Nautilus など）から SFTP で開くための接続情報。 */
export interface SftpInfo {
  user: string;
  host: string;
  home: string;
  label: string;
  /** このPCで SSH サーバーが待ち受けているか */
  ssh: boolean;
  url: string;
  /** 接続元の PC で実行する設定コマンド */
  setupCommand: string;
  keys: { type: string; comment: string }[];
}
const sftpCache = new Map<string, Promise<SftpInfo>>();
export function fetchSftpInfo(device = 'local', fresh = false) {
  if (fresh || !sftpCache.has(device)) {
    const pending = request<SftpInfo>(devicePath(device, '/api/sftp'));
    pending.catch(() => sftpCache.delete(device));
    sftpCache.set(device, pending);
  }
  return sftpCache.get(device)!;
}
/** sftp://ユーザー@ホスト/絶対パス */
export function sftpFolderUrl(info: Pick<SftpInfo, 'user' | 'host'>, dir: string) {
  const path = (dir.startsWith('/') ? dir : `/${dir}`).split('/').map(encodeURIComponent).join('/');
  return `sftp://${encodeURIComponent(info.user)}@${info.host}${path}`;
}
