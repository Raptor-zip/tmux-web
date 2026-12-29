import { GlassLens } from '@/components/liquid-glass/glass-lens';
import { GlassButton } from '@/components/liquid-glass/glass-button';
import { WorkspaceArtwork, WorkspaceBrand } from './components/WorkspaceBrand';
import { ContextMenu } from './components/ContextMenu';
import { buildMenu, type DesktopContext } from './commands';
import { DESKTOP_MENU } from './menus';
import { InstallHelp } from './components/InstallApp';
import { Settings } from './components/Settings';
import { Shortcuts } from './components/Shortcuts';
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import App from './App';
import { flushSync } from 'react-dom';
import type { DragPayload } from './components/SplitView';
import { Icon } from './components/Icon';
import { useWorkspaceStatus, useWorkspaceValue, workspaceStore } from './workspace-store';
import { newId } from './layout';
import { useTmuxState } from './api';
import { Dialog, type DialogSpec } from './components/Dialog';
import { useAltKeys, useLandscapeHideHeader, usePhoneTabs, useSharedSetting } from './shared-setting';
import { matches, PHONE_LANDSCAPE_QUERY, PHONE_QUERY, useMedia } from './phone';
import { useLongPress } from './hooks/useLongPress';
import { ConnectionStatus, connectionLabel, connectionSummary } from './components/ConnectionStatus';
import { Devices } from './components/Devices';
import { addDesktop, desktopKey, INITIAL_DESKTOPS, moveDesktop, removeDesktop, restoreDesktops, transferDesktopTab, type DesktopLayoutRegistry, type Desktops as DesktopState } from './desktops';

export default function Desktops() {
  const connection = useTmuxState();
  const sync = useWorkspaceStatus();
  useEffect(() => {
    workspaceStore.start();
    const wake = () => { if (document.visibilityState !== 'hidden') workspaceStore.wake(); };
    window.addEventListener('online', wake);
    document.addEventListener('visibilitychange', wake);
    return () => {
      window.removeEventListener('online', wake);
      document.removeEventListener('visibilitychange', wake);
      workspaceStore.stop();
    };
  }, []);
  if (!sync.ready) return <main className="startup-screen">
    <section className="workspace-loading">
      <WorkspaceArtwork />
      <div className="launch-content">
        <WorkspaceBrand />
        <h1>ワークスペースに接続</h1>
        <div role="status">
          <p>{connection.unauthorized ? 'Tailscale認証を確認してください。' : 'ワークスペースの配置を同期しています…'}</p>
          {sync.error && <p className="inline-error">{sync.error}</p>}
        </div>
        {connection.unauthorized && connection.authUrl && <a href={connection.authUrl}>接続先を開く</a>}
      </div>
      <footer className="launch-actions">
        <GlassButton size="lg" tint={0.12} icon={<Icon name="refresh" />} iconPosition="start"
          onClick={() => workspaceStore.reconnect()}>再接続</GlassButton>
      </footer>
    </section>
  </main>;
  return <SyncedDesktops connection={connection} />;
}

function SyncedDesktops({ connection }: { connection: ReturnType<typeof useTmuxState> }) {
  const sync = useWorkspaceStatus();
  const [devicesOpen, setDevicesOpen] = useState(false);
  /** 『表示と接続』。設定はワークスペースに依らないので、ここで 1 つだけ持つ */
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  /** 上バーの差し込み口。表示中のワークスペースの App が ≡・入力待ち・承認待ち・⌕ をここへ描く */
  const [leadSlot, setLeadSlot] = useState<HTMLElement | null>(null);
  const [statusSlot, setStatusSlot] = useState<HTMLElement | null>(null);
  const [trailSlot, setTrailSlot] = useState<HTMLElement | null>(null);
  /** スマホの見出し：現在のタブ ▾ n/m と、右端の ＋▾ ⋯。スマホの見出しのときだけ置く */
  const [phoneSlot, setPhoneSlot] = useState<HTMLElement | null>(null);
  const [phoneEndSlot, setPhoneEndSlot] = useState<HTMLElement | null>(null);
  const [dockSlot, setDockSlot] = useState<HTMLElement | null>(null);
  const [connectionOpen, setConnectionOpen] = useState(false);
  const phone = useMedia(PHONE_QUERY);
  // The lens owns horizontal drags. Touch devices use them to scroll the workspace list.
  const touchInput = useMedia('(any-pointer: coarse)');
  // 一覧の開閉はこのブラウザに保存し、全ワークスペースで同じ値を使う。
  const [sidebarOpen, setSidebarOpen] = useSharedSetting('tw.sidebar', !matches(PHONE_QUERY));
  const landscape = useMedia(PHONE_LANDSCAPE_QUERY) && phone;
  const [phoneTabs] = usePhoneTabs();
  const [hideHeaderSetting] = useLandscapeHideHeader();
  /** スマホでタブ列を表示しない（既定）なら、上バーとタブ列を見出し 1 行にまとめる */
  const phoneHead = phone && !phoneTabs;
  /** 横持ちで見出しを隠す。上端をタップするか、フォーカスが見出しへ移ると戻る */
  const hideHeader = landscape && hideHeaderSetting;
  const [headerShown, setHeaderShown] = useState(false);
  const bar = useRef<HTMLElement>(null);
  useEffect(() => {
    if (!hideHeader || !headerShown) return;
    const away = (event: PointerEvent) => {
      const target = event.target as Element | null;
      // 見出しと、見出しから開いたメニュー・シートの中では隠さない
      if (bar.current?.contains(target) || target?.closest?.('.ctxmenu, dialog, .head-reveal')) return;
      setHeaderShown(false);
    };
    window.addEventListener('pointerdown', away, true);
    return () => window.removeEventListener('pointerdown', away, true);
  }, [hideHeader, headerShown]);
  const [state, setState] = useWorkspaceValue<DesktopState>('tw.desktops', INITIAL_DESKTOPS, restoreDesktops);
  const [visited, setVisited] = useState(() => new Set([state.activeId]));
  useEffect(() => { setVisited(prev => prev.has(state.activeId) ? prev : new Set([...prev, state.activeId])); }, [state.activeId]);
  const [dialog, setDialog] = useState<DialogSpec | null>(null);
  const list = useRef<HTMLDivElement>(null);
  const [tabMenu, setTabMenu] = useState<{ id: string; x: number; y: number } | null>(null);
  // タッチの長押し（550ms・8px 以内・1 本指）でワークスペースのメニューを開く
  const longPress = useLongPress<string>((id, { x, y }) => setTabMenu({ id, x, y }));
  const cancelPress = longPress.cancel;
  const desktopLayouts = useRef<DesktopLayoutRegistry>(new Map());
  const [dropDesktopId, setDropDesktopId] = useState<string | null>(null);
  const dragCleanup = useRef<(() => void) | null>(null);
  useEffect(() => () => dragCleanup.current?.(), []);
  const moveDesktopTab = useCallback((sourceId: string, tabId: string, destinationId: string) => {
    const source = desktopLayouts.current.get(sourceId);
    const sourceState = source?.read();
    if (!source || !sourceState?.layout) return;
    flushSync(() => setVisited(prev => new Set([...prev, destinationId])));
    const destination = desktopLayouts.current.get(destinationId);
    if (!destination) return;
    const target = destination.read();
    const result = transferDesktopTab(sourceState.layout, target.layout, tabId, target.focusedId);
    if (!result) return;
    source.write(result.source, sourceState.focusedId);
    destination.write(result.destination, result.focusedId);
    setState(prev => ({ ...prev, activeId: destinationId }));
  }, []);
  const startDesktopDrag = useCallback((sourceId: string, payload: DragPayload, endSource: () => void) => {
    dragCleanup.current?.();
    if (!payload.fromTabId) return;
    const hit = (event: PointerEvent) => {
      const button = document.elementsFromPoint(event.clientX, event.clientY)
        .map(el => el.closest<HTMLElement>('[data-desktop-id]')).find(Boolean);
      const id = button?.dataset.desktopId;
      return id && id !== sourceId ? id : null;
    };
    const move = (event: PointerEvent) => setDropDesktopId(hit(event));
    const cleanup = () => {
      setDropDesktopId(null);
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', drop, true);
      window.removeEventListener('pointercancel', cleanup);
      window.removeEventListener('keydown', cancel, true);
      window.removeEventListener('blur', abort);
      dragCleanup.current = null;
    };
    const abort = () => { cleanup(); endSource(); };
    const cancel = (event: KeyboardEvent) => {
      if (event.key === 'Escape') { event.preventDefault(); event.stopImmediatePropagation(); abort(); }
    };
    const drop = (event: PointerEvent) => {
      const destinationId = hit(event);
      cleanup();
      if (!destinationId) return;
      const source = desktopLayouts.current.get(sourceId);
      const sourceState = source?.read();
      if (!source || !sourceState?.layout) return;
      // Mount an unvisited desktop before reading its saved layout.
      flushSync(() => setVisited(prev => new Set([...prev, destinationId])));
      const destination = desktopLayouts.current.get(destinationId);
      if (!destination) return;
      const target = destination.read();
      const result = transferDesktopTab(sourceState.layout, target.layout, payload.fromTabId!, target.focusedId);
      if (!result) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      endSource();
      source.write(result.source, sourceState.focusedId);
      destination.write(result.destination, result.focusedId);
      setState(prev => ({ ...prev, activeId: destinationId }));
    };
    dragCleanup.current = abort;
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', drop, true);
    window.addEventListener('pointercancel', cleanup);
    window.addEventListener('keydown', cancel, true);
    window.addEventListener('blur', abort);
  }, []);

  useLayoutEffect(() => {
    const viewport = window.visualViewport;
    if (!viewport) return;
    const root = document.documentElement;
    const standalonePhone = (navigator as Navigator & { standalone?: boolean }).standalone === true && /iPhone|iPod/.test(navigator.userAgent);
    root.toggleAttribute('data-ios-standalone', standalonePhone);
    const events = [[viewport, 'resize'], [viewport, 'scroll'], [window, 'resize'], [window, 'pageshow']] as const;
    let frame = 0;
    const update = () => {
      frame = 0;
      if (Math.abs(viewport.scale - 1) > 0.01 || viewport.height <= 0) return;
      let layoutHeight = Math.max(root.clientHeight, window.innerHeight);
      if (standalonePhone) {
        // Home Screen WebKit can report a viewport shorter by the status bar after dismissal.
        const shortSide = Math.min(screen.width, screen.height);
        const longSide = Math.max(screen.width, screen.height);
        const reportedHeight = Math.max(layoutHeight, viewport.height);
        layoutHeight = root.clientWidth > shortSide + 1 ? shortSide : longSide;
        root.style.setProperty('--layout-height', `${layoutHeight}px`);
        // Keep controls reachable even if WebKit still clips the canvas to the shorter viewport.
        const bottomInset = layoutHeight - reportedHeight;
        root.style.setProperty('--standalone-bottom-inset', `${bottomInset > 0 && bottomInset <= 100 ? bottomInset : 0}px`);
      }

      const keyboardOpen = layoutHeight - viewport.height > 100;
      root.toggleAttribute('data-keyboard-open', keyboardOpen);
      if (keyboardOpen) {
        root.style.setProperty('--app-height', `${viewport.height}px`);
        root.style.setProperty('--app-top', `${Math.max(0, viewport.offsetTop)}px`);
      } else {
        root.style.removeProperty('--app-height');
        root.style.removeProperty('--app-top');
      }
    };
    const schedule = () => { if (!frame) frame = requestAnimationFrame(update); };
    update();
    for (const [target, event] of events) target.addEventListener(event, schedule);
    return () => {
      cancelAnimationFrame(frame);
      for (const [target, event] of events) target.removeEventListener(event, schedule);
      root.style.removeProperty('--layout-height');
      root.style.removeProperty('--standalone-bottom-inset');
      root.style.removeProperty('--app-height');
      root.style.removeProperty('--app-top');
      root.removeAttribute('data-keyboard-open');
      root.removeAttribute('data-ios-standalone');
    };
  }, []);
  const select = (id: string) => {
    setVisited(prev => new Set([...prev, id]));
    setState(prev => ({ ...prev, activeId: id }));
  };
  const create = () => {
    const id = newId('desktop');
    // 新しい画面は自動で既存の端末を開かず、空の状態から使い始める。
    workspaceStore.set(desktopKey(id, 'tw.layout'), 'null');
    setVisited(prev => new Set([...prev, id]));
    setState(prev => addDesktop(prev, id));
  };
  const rename = (desktop: DesktopState['items'][number]) => setDialog({ kind: 'prompt', title: 'ワークスペースの名前を変更', defaultValue: desktop.name, confirmLabel: '変更', onSubmit: name => {
    if (name.trim()) setState(prev => ({ ...prev, items: prev.items.map(item => item.id === desktop.id ? { ...item, name: name.trim().slice(0, 60) } : item) }));
  } });
  const remove = (id: string) => {
    const item = state.items.find(item => item.id === id);
    if (!item || state.items.length === 1) return;
    // 削除…：保存している配置を消す。元に戻せないので、確認の最初のフォーカスはキャンセルに置く（danger）
    setDialog({ kind: 'confirm', title: `ワークスペース「${item.name}」を削除しますか？`, detail: 'このワークスペースのタブと分割配置を削除します。tmux の端末と実行中の処理はそのまま残り、他のワークスペースから開き直せます。', confirmLabel: '削除する', danger: true, onSubmit: () => {
      setState(prev => removeDesktop(prev, id));
      for (const key of ['tw.layout', 'tw.serverPid', 'tw.device', 'tw.focusedLeaf']) workspaceStore.set(desktopKey(id, key), null);
    } });
  };
  /** ワークスペースのメニューとパレットの『操作』に渡す文脈 */
  const workspaceContext = (id: string): DesktopContext => {
    const index = state.items.findIndex(item => item.id === id);
    return {
      index, count: state.items.length,
      rename: () => { const desktop = state.items.find(item => item.id === id); if (desktop) rename(desktop); },
      create,
      move: delta => setState(prev => moveDesktop(prev, id, delta)),
      remove: () => remove(id),
    };
  };
  useEffect(() => {
    const slot = list.current?.querySelector('[aria-selected="true"]')?.closest('.desktop-slot');
    if (!slot || !list.current) return;
    const parent = list.current.getBoundingClientRect(); const child = slot.getBoundingClientRect();
    if (child.width > parent.width || child.left < parent.left) list.current.scrollLeft -= parent.left - child.left;
    else if (child.right > parent.right) list.current.scrollLeft += child.right - parent.right;
  }, [state.activeId, phoneHead]);
  // tw.altKeys がオフなら、ワークスペースの Alt+Shift 操作も奪わず端末へ渡す
  const [altKeys] = useAltKeys();
  useEffect(() => {
    const handler = (event: KeyboardEvent) => {
      if (!altKeys || !event.altKey || !event.shiftKey || event.ctrlKey || event.metaKey || dialog || document.querySelector('dialog[open], [aria-modal="true"], .modal-backdrop, [role="menu"]')) return;
      if (event.code === 'KeyN') { event.preventDefault(); event.stopImmediatePropagation(); create(); return; }
      if (!['ArrowLeft', 'ArrowRight'].includes(event.key)) return;
      event.preventDefault(); event.stopImmediatePropagation();
      const index = state.items.findIndex(item => item.id === state.activeId);
      const next = state.items[(index + (event.key === 'ArrowLeft' ? -1 : 1) + state.items.length) % state.items.length];
      select(next.id);
    };
    window.addEventListener('keydown', handler, true);
    return () => window.removeEventListener('keydown', handler, true);
  }, [altKeys, state, dialog]);
  const connLabel = connectionLabel({ connected: connection.connected, unauthorized: connection.unauthorized, hasState: !!connection.state, syncOk: sync.connected && !sync.error });
  const shellClass = ['desktop-shell', phone && 'phone', phoneHead && 'phone-head', landscape && 'phone-landscape',
    hideHeader && 'hide-head', hideHeader && headerShown && 'head-shown'].filter(Boolean).join(' ');
  return <div className={shellClass}>
    <img className="workspace-wallpaper" src="/glass-current.webp" alt="" draggable={false} />
    {hideHeader && <div className="head-reveal" aria-hidden="true" onPointerDown={() => setHeaderShown(true)} />}
    <header className="desktop-bar" ref={bar}>
      <WorkspaceBrand />
      <span className="bar-slot" ref={setLeadSlot} />
      {phoneHead && <span className="bar-slot" ref={setPhoneSlot} />}
      <div className="desktop-tabs" data-glass-host="" role="tablist" aria-label="ワークスペース" ref={list} onScroll={cancelPress}
        // スクロールバーは出さないので、あふれたタブは縦ホイールでも送れるようにする（端末のタブ列と同じ）
        onWheel={e => { if (e.deltaX === 0) e.currentTarget.scrollLeft += e.deltaY; }}>
        {!phoneHead && !touchInput && <GlassLens value={state.activeId} />}
        {state.items.map((desktop, index) => <div className="desktop-slot" key={desktop.id}>
          <button id={`desktop-tab-${desktop.id}`} data-desktop-id={desktop.id} className={`desktop-tab ${desktop.id === state.activeId ? 'on' : ''} ${dropDesktopId === desktop.id ? 'drop-target' : ''}`} role="tab" aria-selected={desktop.id === state.activeId}
            aria-controls={`desktop-panel-${desktop.id}`} tabIndex={desktop.id === state.activeId ? 0 : -1}
            title={`${desktop.name}（右クリック・長押しでメニュー、ダブルクリックで名前を変更）`} aria-haspopup="menu" aria-expanded={tabMenu?.id === desktop.id}
            {...longPress.bind(desktop.id)}
            onClick={() => select(desktop.id)}
            onContextMenu={e => {
              e.preventDefault(); cancelPress();
              const box = e.currentTarget.getBoundingClientRect();
              setTabMenu({ id: desktop.id, x: e.clientX || box.left, y: e.clientY || box.bottom });
            }}
            onDoubleClick={() => { select(desktop.id); rename(desktop); }}
            onKeyDown={e => {
              if (e.key === 'ContextMenu' || (e.shiftKey && e.key === 'F10')) {
                e.preventDefault();
                const box = e.currentTarget.getBoundingClientRect();
                setTabMenu({ id: desktop.id, x: box.left, y: box.bottom });
                return;
              }
              let next: number;
              if (e.key === 'ArrowRight') next = (index + 1) % state.items.length;
              else if (e.key === 'ArrowLeft') next = (index - 1 + state.items.length) % state.items.length;
              else if (e.key === 'Home') next = 0;
              else if (e.key === 'End') next = state.items.length - 1;
              else return;
              e.preventDefault(); select(state.items[next].id);
              list.current?.querySelectorAll<HTMLButtonElement>('[role="tab"]')[next]?.focus();
            }}>
            {desktop.id === state.activeId && <span data-glass-highlight="" aria-hidden="true" />}
            <span className="desktop-number">{index + 1}</span><span>{desktop.name}</span>
          </button>
          {!phoneHead && desktop.id === state.activeId && (
            <button className="bar-btn desktop-tab-menu" aria-label={`${desktop.name} のワークスペース操作`}
              title="ワークスペースの操作" aria-haspopup="menu" aria-expanded={tabMenu?.id === desktop.id}
              onClick={e => {
                const box = e.currentTarget.getBoundingClientRect();
                setTabMenu({ id: desktop.id, x: box.left, y: box.bottom });
              }}><Icon name="more" /></button>
          )}
        </div>)}
      </div>
      <button className="desktop-add" aria-label="新しいワークスペース" title={altKeys ? '新しいワークスペース (Alt+Shift+N)' : '新しいワークスペース'} onClick={create}><Icon name="plus-square" /></button>
      <span className="bar-slot bar-status" ref={setStatusSlot} />
      <ConnectionStatus
        open={connectionOpen} onOpenChange={setConnectionOpen}
        label={connLabel}
        devices={connection.devices}
        syncError={sync.error || (!sync.connected ? '再接続中…' : undefined)}
        authUrl={connection.authUrl}
        version={connection.state?.server?.version}
        onReconnect={() => { connection.reconnect(); workspaceStore.reconnect(); }}
        onManageDevices={() => setDevicesOpen(true)}
        onOpenSettings={() => setSettingsOpen(true)} />
      <span className="bar-slot" ref={setTrailSlot} />
      {phoneHead && <span className="bar-slot" ref={setPhoneEndSlot} />}
    </header>
    <div className="desktop-panels">
      {state.items.map(desktop => <section id={`desktop-panel-${desktop.id}`} key={desktop.id} className="desktop-panel" role="tabpanel"
        aria-labelledby={`desktop-tab-${desktop.id}`} hidden={desktop.id !== state.activeId}>
        {(visited.has(desktop.id) || desktop.id === state.activeId) && <App workspaceId={desktop.id} workspaceName={desktop.name} active={desktop.id === state.activeId} connection={connection} desktopLayouts={desktopLayouts.current} onDesktopDrag={startDesktopDrag} desktopTargets={state.items} onMoveDesktopTab={moveDesktopTab}
          sidebarOpen={sidebarOpen} setSidebarOpen={setSidebarOpen}
          barSlots={desktop.id === state.activeId ? { leading: leadSlot, status: statusSlot, trailing: trailSlot, phone: phoneHead ? phoneSlot : null, phoneEnd: phoneHead ? phoneEndSlot : null, dock: phoneHead && !landscape ? dockSlot : null } : undefined}
          phone={desktop.id === state.activeId && phoneHead ? {
            workspaces: state.items, activeWorkspace: state.activeId, selectWorkspace: select,
            openWorkspaceMenu: (id, x, y) => setTabMenu({ id, x, y }),
            connection: connectionSummary(connLabel, connection.devices.some(d => !d.local && !d.connected)),
            connectionBad: !!connLabel,
            openConnection: () => setTimeout(() => setConnectionOpen(true)),
          } : undefined}
          workspace={desktop.id === state.activeId ? workspaceContext(desktop.id) : undefined}
          onOpenSettings={() => setSettingsOpen(true)} />}
      </section>)}
    </div>
    {phoneHead && !landscape && <nav className="phone-dock" aria-label="主要操作" ref={setDockSlot} />}
    {tabMenu && <ContextMenu x={tabMenu.x} y={tabMenu.y} title={state.items.find(item => item.id === tabMenu.id)?.name} onClose={() => setTabMenu(null)} items={buildMenu(DESKTOP_MENU, { desktop: workspaceContext(tabMenu.id) })} />}
    {devicesOpen && <Devices devices={connection.devices} onChanged={connection.reloadDevices} onClose={() => setDevicesOpen(false)} />}
    {settingsOpen && <Settings
      versions={connection.devices.filter(d => d.server?.version).map(d => ({ name: d.name, version: d.server?.version }))}
      onOpenShortcuts={() => { setSettingsOpen(false); setShortcutsOpen(true); }}
      onClose={() => setSettingsOpen(false)} />}
    {shortcutsOpen && <Shortcuts altKeys={altKeys} onClose={() => setShortcutsOpen(false)} />}
    <InstallHelp />
    {dialog && <Dialog spec={dialog} onClose={() => setDialog(null)} />}
  </div>;
}
