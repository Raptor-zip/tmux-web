import { useCallback, useEffect, useRef, useState } from 'react';
import { answerApproval, cancelApproval, fetchApproval, type Approval } from '../api';
import type { Device } from '../devices';
import { approvalNotificationPermission, syncApprovalNotification } from '../approval-notifications';
import { Modal } from './Modal';

/**
 * このPCと、接続中の登録デバイスの sudo 承認待ちを集める。
 * 同時に複数あるときは、このPCの要求を先に、次に期限の近いものを出す。
 */
/**
 * パスワードを入れる相手の表示。登録デバイスのホスト名は、デバイスの自己申告ではなく
 * このPCに登録した URL から出す（デバイスが「このPC」を名乗っても見分けられるように）。
 */
/** 承認要求の識別子。ID は要求元のデバイスごとに独立なので、デバイスと組にする。 */
export const approvalKey = (pending: Approval) => `${pending.device?.id ?? 'local'}:${pending.id}`;

export function approvalAccount(pending: Approval) {
  if (pending.device) {
    let host = pending.device.name;
    try { if (pending.device.url) host = new URL(pending.device.url).hostname; } catch { /* 登録名を使う */ }
    return { where: `登録デバイス「${pending.device.name}」（${host}）`, user: pending.user || '(不明)', remote: true };
  }
  return { where: `このPC（${pending.host || 'ホスト名不明'}）`, user: pending.user || '(不明)', remote: false };
}

export function useApproval(active = true, devices: Pick<Device, 'id' | 'name' | 'local' | 'connected' | 'url'>[] = []) {
  const [pending, setPending] = useState<Approval | null>(null);
  const [secure, setSecure] = useState(false);
  const [revision, setRevision] = useState(0);
  const remote = devices.filter(d => !d.local && d.connected).map(d => `${d.id}\n${d.name}\n${d.url ?? ''}`).join('\0');
  useEffect(() => {
    if (!active) return;
    const controller = new AbortController();
    const targets = [{ id: 'local', name: '' }, ...(remote ? remote.split('\0').map(item => { const [id, name, url] = item.split('\n'); return { id, name, url }; }) : [])];
    const last = new Map<string, { pending: Approval | null; secure: boolean }>();
    let timer: ReturnType<typeof setTimeout>;
    async function poll() {
      if (!document.hidden || approvalNotificationPermission() === 'granted') {
        await Promise.all(targets.map(async target => {
          try {
            const data = await fetchApproval(controller.signal, target.id);
            // 登録デバイスの要求には、このPCが知っている名前と URL を付ける（ホスト名は自己申告を使わない）
            const found = data.pending && target.id !== 'local' ? { ...data.pending, host: undefined, device: target } : data.pending;
            last.set(target.id, { pending: found, secure: data.secure });
          } catch { /* existing request remains visible until expiry or reconnection */ }
        }));
        if (controller.signal.aborted) return;
        const local = last.get('local');
        const waiting = targets.map(t => last.get(t.id)).filter((r): r is { pending: Approval; secure: boolean } => !!r?.pending);
        const first = waiting.find(r => !r.pending.device) ?? waiting.sort((a, b) => a.pending.expiresAt - b.pending.expiresAt)[0];
        setPending(first?.pending ?? null);
        // 別デバイスの要求は、ブラウザ→このPC と このPC→デバイス の両方が暗号化されているときだけ承認できる
        setSecure(first ? (!first.pending.device ? first.secure : !!local?.secure && first.secure) : !!local?.secure);
        void syncApprovalNotification(first?.pending ?? null);
      }
      if (!controller.signal.aborted) timer = setTimeout(poll, 2500);
    }
    void poll();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [revision, active, remote]);
  const refresh = useCallback(() => setRevision(v => v + 1), []);
  return { pending, secure, refresh };
}

export function ApprovalDialog({ pending, secure, onClose, onDone }: { pending: Approval; secure: boolean; onClose(): void; onDone(): void }) {
  const [ready, setReady] = useState(false);
  const [hasPassword, setHasPassword] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [now, setNow] = useState(Date.now());
  const field = useRef<HTMLInputElement>(null);
  const lock = useRef(false);
  const left = Math.max(0, Math.ceil((pending.expiresAt - now) / 1000));
  const account = approvalAccount(pending);
  useEffect(() => {
    const timer = setTimeout(() => setReady(true), 800);
    const tick = setInterval(() => setNow(Date.now()), 1000);
    return () => { clearTimeout(timer); clearInterval(tick); if (field.current) field.current.value = ''; };
  }, []);
  const perform = async (approve: boolean) => {
    if (lock.current || (approve && (!ready || !secure || !hasPassword || left === 0))) return;
    lock.current = true; setBusy(true); setError('');
    try {
      if (approve) await answerApproval(pending.id, field.current?.value || '', pending.device?.id);
      else await cancelApproval(pending.id, pending.device?.id);
      onDone();
    } catch (error) { setError((error as Error).message); }
    finally { if (field.current) field.current.value = ''; setHasPassword(false); setBusy(false); lock.current = false; }
  };
  return <Modal title="管理者権限での実行を確認" busy={busy} onClose={onClose} className="approval-dialog">
    <form className="approval-form" onSubmit={e => { e.preventDefault(); void perform(true); }}>
      <dl className="approval-account">
        <dt>実行するPC</dt><dd><strong>{account.where}</strong></dd>
        <dt>ユーザー</dt><dd><strong>{account.user}</strong></dd>
      </dl>
      <p className="field-hint">上のPC・ユーザーの端末から、次のコマンドを root 権限で実行する許可が求められています。</p>
      <pre className="approval-command">{pending.cmd}</pre>
      <p className="approval-directory">{pending.cwd}</p>
      {pending.detail && <details><summary>スクリプトの内容</summary><pre className="approval-detail">{pending.detail}</pre></details>}
      {pending.attempt > 1 && <p className="inline-error">パスワードを確認して、もう一度入力してください（{pending.attempt}回目）。</p>}
      {!secure && <p className="inline-error" role="alert">承認するにはHTTPSのURLで接続してください。</p>}
      {left === 0 ? <p className="inline-error" role="alert">期限が切れました。端末からもう一度実行してください。</p> : <label className="project-field">{account.where} のユーザー {account.user} のログインパスワード<input ref={field} type="password" autoComplete="off" disabled={!secure || busy} onChange={e => setHasPassword(Boolean(e.target.value))} /></label>}
      {account.remote && <p className="field-hint">入力したパスワードは、このPCを経由して {account.where} に HTTPS で送られます。</p>}
      {error && <p className="inline-error" role="alert">{error}</p>}
      <footer className="app-modal-actions"><span className="field-hint">残り {left} 秒</span><button type="button" className="btn" disabled={busy} onClick={() => void perform(false)}>拒否する</button><button type="submit" className="btn primary" disabled={!ready || !secure || !hasPassword || busy || left === 0}>{busy ? '送信中…' : '承認して実行'}</button></footer>
    </form>
  </Modal>;
}

/**
 * 承認待ちの間ずっと画面上部に出す帯。トーストや小さなチップだけだと見落とすため、
 * 処理されるか期限が切れるまで消さない。押すと承認ダイアログを開く。
 */
export function ApprovalBanner({ pending, onOpen }: { pending: Approval; onOpen(): void }) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => { const tick = setInterval(() => setNow(Date.now()), 1000); return () => clearInterval(tick); }, []);
  const left = Math.max(0, Math.ceil((pending.expiresAt - now) / 1000));
  if (left === 0) return null;
  return <div className="approval-banner" role="alert">
    <span className="approval-banner-icon" aria-hidden="true">🔐</span>
    <span className="approval-banner-text">
      <strong>sudo の承認待ち：{approvalAccount(pending).where} のユーザー {approvalAccount(pending).user}</strong>
      <code>{pending.cmd}</code>
    </span>
    <span className="approval-banner-left">残り {left} 秒</span>
    <button type="button" className="btn primary" onClick={onOpen}>内容を確認して承認</button>
  </div>;
}
