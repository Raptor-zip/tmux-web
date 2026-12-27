import { useEffect, useLayoutEffect, useImperativeHandle, useRef, forwardRef } from 'react';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import { WebLinksAddon } from '@xterm/addon-web-links';
import { Unicode11Addon } from '@xterm/addon-unicode11';
import { BrowserClipboardProvider, ClipboardAddon, type ClipboardSelectionType } from '@xterm/addon-clipboard';
import type { WebglAddon } from '@xterm/addon-webgl';
import '@xterm/xterm/css/xterm.css';
import { uploadPasteImage, wsUrl } from '../api';
import { quotePath } from '../attachments';
import { unscoped } from '../devices';
import { TerminalSelection } from '../terminal-selection';
import { bindHistorySelection } from '../terminal-history-selection';
import { useLongPress } from '../hooks/useLongPress';
import { loadedWebglAddon, loadWebglAddon, markWebglUnavailable, shouldUseWebgl } from '../terminal-renderer';

/** GPU のコンテキストをこの回数失ったら、その端末は DOM 描画に固定する */
const MAX_WEBGL_LOSSES = 3;

/** WebGL 描画が使っている GPU コンテキスト（リンク下線用の 2D canvas は除く） */
function webglContexts(term: Terminal | null): WebGL2RenderingContext[] {
  const canvases = term?.element?.querySelectorAll<HTMLCanvasElement>('.xterm-screen canvas:not(.xterm-link-layer)') ?? [];
  const contexts: WebGL2RenderingContext[] = [];
  canvases.forEach((canvas) => {
    // 既に webgl2 で作られた canvas なので、新しいコンテキストは作られず同じものが返る
    const gl = canvas.getContext('webgl2');
    if (gl) contexts.push(gl);
  });
  return contexts;
}

// Tokyo Night (night) colors on a pure black background, with soft bright colors to avoid fluorescent highlights.
// Palette: https://github.com/folke/tokyonight.nvim
const THEME = {
  background: '#000000', foreground: '#c0caf5',
  cursor: '#c0caf5', cursorAccent: '#000000',
  selectionBackground: '#283457', selectionForeground: '#c0caf5',
  black: '#15161e', red: '#f7768e', green: '#9ece6a', yellow: '#e0af68',
  blue: '#7aa2f7', magenta: '#bb9af7', cyan: '#7dcfff', white: '#a9b1d6',
  brightBlack: '#414868', brightRed: '#f7768e', brightGreen: '#9ece6a',
  brightYellow: '#e0af68', brightBlue: '#7aa2f7', brightMagenta: '#bb9af7',
  brightCyan: '#7dcfff', brightWhite: '#c0caf5',
};

export interface TerminalHandle {
  /** ミラーセッション側で表示ウィンドウを切り替える */
  selectWindow(index: number, windowId: string): void;
  /** 生のキー列を tmux に送る（ツールバー用） */
  send(data: string): void;
  paste(data: string, target?: { sessionId: string; windowId: string | null }): boolean;
  focus(): void;
  fit(): void;
  /** xterm 側で選択されている文字列（tmux の選択はここには出ない） */
  getSelection(): string;
  clearSelection(): void;
}

export interface TerminalStatus {
  connected: boolean;
  message?: string;
  selecting?: boolean;
}

interface Props {
  retryToken?: number;
  /** 表示だけを切り替え、接続と描画済みの内容は保持する */
  visible?: boolean;
  sessionId: string | null;
  windowId: string | null;
  /** 表示したいウィンドウの番号。ミラーセッション側だけを切り替える */
  windowIndex: number | null;
  mode: 'mirror' | 'direct';
  showStatusBar: boolean;
  fontSize: number;
  lineHeight: number;
  /** 端末の上で右クリックされた。アプリ側のメニューを出す */
  onContextMenu?: (x: number, y: number) => void;
  onStatus?: (s: TerminalStatus) => void;
  /** クリップボードに入ったことを知らせる（選択したのに入っていないと分からないため） */
  onCopied?: (text: string) => void;
  /** 画像の貼り付けに失敗した等、ユーザーに知らせたい内容 */
  onNotice?: (text: string) => void;
}

export const TerminalView = forwardRef<TerminalHandle, Props>(function TerminalView(
  {
    retryToken,
    visible = true,
    sessionId,
    windowId,
    windowIndex,
    mode,
    showStatusBar,
    fontSize,
    lineHeight: rawLineHeight,
    onContextMenu,
    onStatus,
    onCopied,
    onNotice,
  },
  ref,
) {
  /**
   * xterm は lineHeight < 1 を例外で弾く。保存値が古かったり壊れていたりしても
   * 画面ごと落ちないよう、渡す手前で必ず有効な範囲に収める。
   */
  const lineHeight = Number.isFinite(rawLineHeight)
    ? Math.min(2, Math.max(1, rawLineHeight))
    : 1;
  const visibleRef = useRef(visible);
  visibleRef.current = visible;
  const hostRef = useRef<HTMLDivElement>(null);
  const innerRef = useRef<HTMLDivElement>(null);
  const termRef = useRef<Terminal | null>(null);
  const fitRef = useRef<FitAddon | null>(null);
  const wsRef = useRef<WebSocket | null>(null);
  const readyRef = useRef(false);
  const historySelectionRef = useRef(false);
  const rafRef = useRef(0);
  const webglRef = useRef<WebglAddon | null>(null);
  const webglLossesRef = useRef(0);

  /**
   * 描画方式を合わせる。WebGL は「画面に出ている端末」だけが持つ。
   *
   * - 非表示の端末やバックグラウンドのタブでは手放す。ブラウザが同時に持てる
   *   WebGL コンテキストは 16 個前後しかなく、裏の端末が抱えると足りなくなる。
   * - スリープ復帰で GPU のコンテキストが失われる問題（以前 canvas 描画をやめた理由）も、
   *   隠れている間は持たず、表示するときに作り直すことで避ける。
   * - それでも表示中に失われたら DOM 描画に戻す。端末の中身は xterm 側のバッファに
   *   あるので、描き直すだけで表示は元どおりになる。
   */
  const dropWebglRef = useRef(() => {});
  dropWebglRef.current = () => {
    const addon = webglRef.current;
    if (!addon) return;
    webglRef.current = null;
    // dispose() は canvas を外すだけで、GPU のコンテキストはガベージコレクションまで残る。
    // 残ったぶんが上限に数えられると、表示中の端末のコンテキストが古い順に奪われるので、
    // 外す前に掴んでおき、外したあとで明示的に手放す（もうリスナーが無いので喪失には数えない）。
    const contexts = webglContexts(termRef.current);
    try {
      addon.dispose();
    } catch {
      /* 既に壊れていても DOM 描画へは戻る */
    }
    for (const gl of contexts) {
      try {
        if (!gl.isContextLost()) gl.getExtension('WEBGL_lose_context')?.loseContext();
      } catch {
        /* ignore */
      }
    }
  };
  const syncRendererRef = useRef(() => {});
  syncRendererRef.current = () => {
    const term = termRef.current;
    if (!term) return;
    const want = visibleRef.current
      && document.visibilityState === 'visible'
      && webglLossesRef.current < MAX_WEBGL_LOSSES
      && shouldUseWebgl();
    if (!want) {
      // ここでは測り直さない。DOM 描画は文字の寸法がわずかに違い、測り直すと
      // 裏に回るたびに列数が変わって tmux 側のリサイズが往復してしまう。
      // 隠れている端末やページは描かれないので、寸法は WebGL のときのままでよい。
      dropWebglRef.current();
      return;
    }
    if (webglRef.current) return;
    // 本体と分けて配っているので、初回だけ読み込みを待ってからやり直す
    const Webgl = loadedWebglAddon();
    if (!Webgl) {
      void loadWebglAddon().then(() => syncRendererRef.current(), () => {
        webglLossesRef.current = MAX_WEBGL_LOSSES;
      });
      return;
    }
    let addon: WebglAddon | null = null;
    try {
      addon = new Webgl();
      const current = addon;
      current.onContextLoss(() => {
        if (webglRef.current !== current) return;
        webglLossesRef.current += 1;
        dropWebglRef.current();
        // DOM 描画に切り替わると文字の寸法がわずかに変わるので測り直す
        safeFitRef.current();
        try { termRef.current?.refresh(0, Math.max(0, (termRef.current?.rows ?? 1) - 1)); } catch { /* 破棄済み */ }
        // 一時的な喪失なら、次に表示し直すときにもう一度 WebGL を試す
      });
      term.loadAddon(current);
      webglRef.current = current;
      safeFitRef.current();
    } catch {
      // WebGL2 が作れない環境。この端末は DOM 描画のまま使い、ほかの端末にも試させない
      webglLossesRef.current = MAX_WEBGL_LOSSES;
      markWebglUnavailable();
      try { addon?.dispose(); } catch { /* ignore */ }
      webglRef.current = null;
      // 作りかけの描画層（リンク下線用の canvas）が残るので外す。DOM 描画は canvas を使わない
      term.element?.querySelectorAll('.xterm-screen canvas').forEach((canvas) => canvas.remove());
    }
  };

  /** IME で変換中か。途中経過の textarea は IME のものなので触らない */
  const composingRef = useRef(false);
  /** tmux への入力はここだけを通す。空文字は送らない（IME 確定後の空振りを弾く） */
  const sendInputRef = useRef((data: string) => {
    const s = wsRef.current;
    if (data && s?.readyState === WebSocket.OPEN) {
      s.send(JSON.stringify({ type: 'input', data }));
    }
  });

  /**
   * fit() は次のフレームにまとめ、実際にサイズが変わるときだけ呼ぶ。
   * こうしないと ResizeObserver と描画が延々と互いを呼び合ってタブが固まる。
   */
  const safeFitRef = useRef(() => {});
  safeFitRef.current = () => {
    cancelAnimationFrame(rafRef.current);
    rafRef.current = requestAnimationFrame(() => {
      const term = termRef.current;
      const fit = fitRef.current;
      if (!term || !fit || !hostRef.current?.offsetWidth || !hostRef.current?.offsetHeight) return;
      try {
        const dims = fit.proposeDimensions();
        if (!dims || !Number.isFinite(dims.cols) || !Number.isFinite(dims.rows)) return;
        if (dims.cols < 2 || dims.rows < 2) return;
        if (dims.cols === term.cols && dims.rows === term.rows) return;
        term.resize(dims.cols, dims.rows);
      } catch {
        /* 非表示のときは測定できないので何もしない */
      }
    });
  };
  // 接続完了時に「今どのウィンドウを見たいか」を参照するための最新値
  const windowIndexRef = useRef<number | null>(windowIndex);
  windowIndexRef.current = windowIndex;
  // 端末は一度だけ組み立てるので、最新のハンドラは ref 経由で見る
  const onStatusRef = useRef(onStatus);
  onStatusRef.current = onStatus;
  const onContextMenuRef = useRef(onContextMenu);
  onContextMenuRef.current = onContextMenu;
  /**
   * タッチで端末を長押ししたらタブメニュー（右クリックと同じ）。
   * 指を動かしたら取り消すので、スワイプでのスクロール（touchmove → wheel）とは混ざらない。
   * xterm が文字を選んでいるときは、選択の操作を邪魔しないよう長押しを取らない。
   */
  const longPress = useLongPress<null>((_target, point) => onContextMenuRef.current?.(point.x, point.y), {
    canStart: () => !termRef.current?.hasSelection(),
  });
  const onCopiedRef = useRef(onCopied);
  onCopiedRef.current = onCopied;
  const onNoticeRef = useRef(onNotice);
  onNoticeRef.current = onNotice;
  const sessionIdRef = useRef(sessionId);
  sessionIdRef.current = sessionId;
  const windowIdRef = useRef(windowId);
  windowIdRef.current = windowId;
  const selectionRef = useRef<TerminalSelection | null>(null);
  const requestSelectionRef = useRef<(index: number, windowId: string) => void>(() => {});
  const canPasteRef = useRef<() => boolean>(() => false);
  canPasteRef.current = () => readyRef.current && !!selectionRef.current?.canInput(windowIdRef.current ? unscoped(windowIdRef.current) : null);

  useImperativeHandle(ref, () => ({
    selectWindow(index: number, windowId: string) {
      requestSelectionRef.current(index, windowId);
    },
    send(data: string) {
      sendInputRef.current(data);
      if (!window.matchMedia('(pointer: coarse)').matches) termRef.current?.focus();
    },
    paste(data, target) {
      if (target && (sessionIdRef.current !== target.sessionId || windowIdRef.current !== target.windowId)) return false;
      if (!canPasteRef.current() || wsRef.current?.readyState !== WebSocket.OPEN || !termRef.current) return false;
      termRef.current.paste(data);
      return true;
    },
    focus() {
      if (!window.matchMedia('(pointer: coarse)').matches) termRef.current?.focus();
    },
    fit() {
      safeFitRef.current();
    },
    getSelection() {
      return termRef.current?.getSelection() ?? '';
    },
    clearSelection() {
      termRef.current?.clearSelection();
    },
  }));

  // xterm 本体は一度だけ作る
  useEffect(() => {
    if (!hostRef.current) return;
    const term = new Terminal({
      fontFamily:
        '"JetBrains Mono", "Fira Code", "Cascadia Code", "Noto Sans Mono CJK JP", "Menlo", monospace',
      fontSize,
      lineHeight,
      letterSpacing: 0,
      cursorBlink: true,
      allowProposedApi: true,
      scrollback: 0, // スクロールバックは tmux 側が持つ
      theme: THEME,
      macOptionIsMeta: true,
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.loadAddon(new WebLinksAddon());
    const uni = new Unicode11Addon();
    term.loadAddon(uni);
    term.unicode.activeVersion = '11';
    term.open(innerRef.current!);
    // Touch devices use the visible draft for every language. Prevent xterm's
    // hidden textarea from summoning the software keyboard, including focus().
    // 判定は「主な入力がタッチか」(pointer) で行う。any-pointer だとタッチパネルを
    // 繋いだだけのデスクトップでも読み取り専用になり、IME（半角/全角・変換）が効かなくなる。
    const touchKeyboard = window.matchMedia('(pointer: coarse)');
    const updateKeyboard = () => {
      if (!term.textarea) return;
      term.textarea.readOnly = touchKeyboard.matches;
      term.textarea.inputMode = touchKeyboard.matches ? 'none' : 'text';
      if (touchKeyboard.matches) term.blur();
    };
    updateKeyboard();
    touchKeyboard.addEventListener('change', updateKeyboard);
    /**
     * OSC 52 を受け取ってブラウザのクリップボードに入れる。
     * tmux 側でマウス選択してコピーしたとき（copy-selection）、tmux は
     * set-clipboard on なら OSC 52 でクライアント端末に渡してくる。それが
     * ここに届く。これが無いと「選択したのにブラウザには何も入らない」になる。
     */
    const clipboard = new BrowserClipboardProvider();
    term.loadAddon(new ClipboardAddon(undefined, {
      readText: selection => clipboard.readText(selection),
      // Some tmux builds leave the OSC 52 selection field empty when copying.
      writeText: (selection, text) => clipboard.writeText(selection || ('c' as ClipboardSelectionType), text),
    }));
    termRef.current = term;
    fitRef.current = fit;
    // 描画方式は syncRendererRef が決める（表示中かつハードウェア GPU なら WebGL）
    syncRendererRef.current();
    safeFitRef.current();

    // 復帰やモニタ変更後に、表示領域を測り直して端末全体を描き直す。
    let repaintTimer = 0;
    const repaint = () => {
      if (document.visibilityState !== 'visible') return;
      try {
        term.refresh(0, Math.max(0, term.rows - 1));
      } catch {
        /* 破棄済みなら何もしない */
      }
    };
    const scheduleRepaint = () => {
      window.clearTimeout(repaintTimer);
      repaintTimer = window.setTimeout(() => { syncRendererRef.current(); safeFitRef.current(); repaint(); }, 80);
    };
    const onVisible = () => {
      if (document.visibilityState === 'visible') scheduleRepaint();
      // 裏に回ったら WebGL を手放す（スリープ中のコンテキスト喪失を持ち越さない）
      else syncRendererRef.current();
    };
    // Web フォントが後から読み込まれたら、古い字形で作った WebGL の文字テクスチャを捨てる
    const onFontsLoaded = () => {
      if (!webglRef.current) return;
      try {
        webglRef.current.clearTextureAtlas();
      } catch {
        /* ignore */
      }
      scheduleRepaint();
    };
    document.fonts?.addEventListener('loadingdone', onFontsLoaded);
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('focus', onVisible);
    window.addEventListener('pageshow', onVisible);
    // 画面の拡大率（モニタの付け替え・ブラウザのズーム）が変わったら描き直す
    let dprQuery: MediaQueryList | null = null;
    const onDprChange = () => {
      scheduleRepaint();
      bindDpr();
    };
    const bindDpr = () => {
      dprQuery?.removeEventListener('change', onDprChange);
      dprQuery = window.matchMedia(`(resolution: ${window.devicePixelRatio}dppx)`);
      dprQuery.addEventListener('change', onDprChange);
    };
    bindDpr();
    // ResizeObserver が監視するのは外側の枠だけにする。
    // xterm が描画する内側を監視すると fit() → DOM 変化 → fit() の無限ループになる。
    const ro = new ResizeObserver(() => safeFitRef.current());
    ro.observe(hostRef.current);

    /**
     * 右クリックはアプリ側のメニューに回す。
     *
     * tmux の display-menu に任せると、マウス報告が届くかどうか・コピーモード中か
     * どうかで出たり出なかったりする。ブラウザ側で出せばどの状況でも同じに使える。
     * そのため右ボタンは tmux に送らない（capture 段階で xterm より先に止める）。
     * ブラウザ本来のメニューが要るときは Shift を押しながら右クリック。
     */
    const host = hostRef.current;
    const unbindHistorySelection = bindHistorySelection(term, () => {
      if (!historySelectionRef.current || !canPasteRef.current()) return null;
      const socket = wsRef.current;
      const target = windowIdRef.current;
      return data => {
        if (wsRef.current === socket && target === windowIdRef.current && canPasteRef.current()) {
          sendInputRef.current(data);
        }
      };
    });

    // tmux の mouse on 時、xterm の標準タッチスクロールは無効になる。
    // スワイプを wheel に変換し、tmux の履歴とアプリのスクロールに渡す。
    let touch: { x: number; y: number; pending: number } | null = null;
    const touchStart = (e: TouchEvent) => {
      touch = e.touches.length === 1
        ? { x: e.touches[0].clientX, y: e.touches[0].clientY, pending: 0 }
        : null;
    };
    const touchMove = (e: TouchEvent) => {
      if (!touch || e.touches.length !== 1) { touch = null; return; }
      const point = e.touches[0];
      const dy = touch.y - point.clientY;
      if (Math.abs(point.clientX - touch.x) > 30 && Math.abs(dy) < 8) return;
      touch.y = point.clientY;
      touch.pending += dy;
      if (Math.abs(touch.pending) < 12) return;
      e.preventDefault();
      e.stopPropagation();
      term.element?.dispatchEvent(new WheelEvent('wheel', {
        bubbles: true, cancelable: true,
        clientX: point.clientX, clientY: point.clientY,
        deltaY: touch.pending, deltaMode: WheelEvent.DOM_DELTA_PIXEL,
      }));
      touch.pending = 0;
    };
    const touchEnd = () => { touch = null; };
    host.addEventListener('touchstart', touchStart, { capture: true, passive: true });
    host.addEventListener('touchmove', touchMove, { capture: true, passive: false });
    host.addEventListener('touchend', touchEnd, true);
    host.addEventListener('touchcancel', touchEnd, true);


    /**
     * 選択したらそのままクリップボードに入れる（tmux のマウス選択と同じ感覚にする）。
     *
     * xterm 側の選択が起きるのは、tmux にマウス報告が渡らない場面
     * （mouse off の端末や、tmux 側の履歴選択に対応していない接続）。
     * ボタンを離した時点だけを見る。onSelectionChange はドラッグ中に何度も鳴るので、
     * そのたびに書き込むとクリップボードが途中経過で埋まる。
     */
    const copySelection = (e: MouseEvent) => {
      if (e.button !== 0) return;
      const text = termRef.current?.getSelection() ?? '';
      if (!text.trim()) return;
      navigator.clipboard
        ?.writeText(text)
        .then(() => onCopiedRef.current?.(text))
        .catch(() => {
          /* 権限が無い / HTTP で開いている場合は諦める。選択自体は残る */
        });
    };

    /**
     * Ctrl+Shift+C は端末の慣習どおりコピーに使う（Ctrl+C は SIGINT のまま送る）。
     * 選択が無いときは何もせず、キーはそのまま tmux へ流す。
     */
    term.attachCustomKeyEventHandler((e) => {
      if (e.type !== 'keydown') return true;
      const copyKey = e.ctrlKey && e.shiftKey && (e.key === 'C' || e.key === 'c');
      if (!copyKey || !term.hasSelection()) return true;
      const text = term.getSelection();
      navigator.clipboard
        ?.writeText(text)
        .then(() => onCopiedRef.current?.(text))
        .catch(() => {});
      return false;
    });

    const swallowRightButton = (e: MouseEvent) => {
      // Shift はブラウザのメニューを許可するだけで、tmuxには右ボタンを渡さない。
      if (e.button !== 2) return;
      e.preventDefault();
      e.stopPropagation();
    };
    const onContextMenu = (e: MouseEvent) => {
      if (e.shiftKey) return; // ブラウザのメニューへの逃げ道
      e.preventDefault();
      e.stopPropagation();
      // Android は長押しでも contextmenu を出す。タッチの長押しは useLongPress が開くので二重に開かない
      if ((e as PointerEvent).pointerType === 'touch') return;
      onContextMenuRef.current?.(e.clientX, e.clientY);
    };

    /**
     * 日本語入力（IME）の確定文字は、xterm ではなくここで送る。
     *
     * xterm には確定文字を送る経路が 4 つあり、どれが動くかはイベントが届く順で
     * 変わる。IME が絡むと同じ文字が 2 回、3 回と送られる。
     *
     * 1. CompositionHelper._finalizeComposition
     *    補助 textarea の `value.substring(start, end)` を切り出して送る。`start` は
     *    変換開始時に同期で決まるのに、`end` は compositionupdate の `setTimeout(0)`
     *    で遅れて更新される。変換で文字数が変わる（「おは」→「おはようございます」）と
     *    `end` が古いまま残り、次の変換では `start > end` になる。JS の `substring` は
     *    start > end だと**引数を入れ替える**ので、ひとつ前に入力した文章の断片が出る。
     * 2. CompositionHelper._handleAnyTextareaChanges
     *    IME が有効なときのキーは keyCode 229 で届く。xterm はそこで textarea の値を
     *    覚えておき、`setTimeout(0)` のあとに増えていたぶんを送る。「？」「、」のように
     *    IME が変換を挟まず即確定する文字がここを通る。
     * 3. Terminal._inputEvent
     *    input イベントの `data` をそのまま送る。keyup が input より先に来たときだけ
     *    通る（`_keyDownSeen` の判定）ので、出たり出なかったりする。
     * 4. Terminal._keyPress
     *    Linux の Chrome は、変換を挟まず確定した 1 文字を keypress でも届ける。
     *    xterm はそれを送るが既定の動作は止めないので、同じ文字の input も続く。
     *
     * 2〜4 は同じ文字を二重に送りうるし、こちらが compositionend で送ればさらに
     * 増える。「？」や「、」が 2 つ 3 つ並ぶのはこれ。そこで IME が絡む入力はすべて
     * こちらで引き受け、xterm には渡さない。確定文字は compositionend の `data`
     * （IME が確定した文字そのもの）から送り、そのあと textarea に書き戻された同じ
     * 文字は捨てる。補助 textarea は常に空にしておき、2 の差分検出を空振りさせる。
     *
     * IME が絡まない入力（絵文字パレットなど）は今までどおり xterm に任せる。
     * `data` を出さない環境の compositionend も同じく xterm の経路に戻す。
     */
    const clearHelper = () => {
      if (term.textarea) term.textarea.value = '';
    };

    composingRef.current = false;
    /** 直前の keydown が IME のものだったか（IME が有効なキーは keyCode 229 で届く） */
    let imeKey = false;
    /** compositionend で送った確定文字。同じものが input で戻ってきたら捨てる */
    let sent: { data: string; at: number } | null = null;

    const onKeyDown = (e: Event) => {
      const ev = e as KeyboardEvent;
      imeKey = ev.keyCode === 229 || ev.isComposing;
      // compositionend のあとに input が来ないブラウザでは sent が残る。そのまま
      // 通常キーへ移ると、xterm が keydown で送った文字を onInput でも送り直して
      // 最初の英字・記号だけ二重になる。非 IME の keydown は新しい入力の開始なので、
      // 直前の確定文字を捨てるためだけの印はここで失効させる。
      if (!imeKey) sent = null;
      // xterm はこの keydown の時点の textarea を覚えておき、あとで増減を見て
      // 差分（減っていれば DEL）を送る。変換中でなければ空が正しい状態なので、
      // 書き戻しの取りこぼしが残っていてもここで必ず空に揃える。
      if (imeKey && !composingRef.current) clearHelper();
    };
    /**
     * IME が確定した 1 文字の keypress。このあとの input で送るので xterm には見せない。
     * 既定の動作を止めると input が来なくなるため、伝播だけを止める。
     */
    const onKeyPress = (e: Event) => {
      if (imeKey && (e as KeyboardEvent).charCode >= 0x20) e.stopPropagation();
    };
    const onCompositionStart = () => {
      composingRef.current = true;
      sent = null;
      clearHelper();
    };
    const onCompositionEnd = (e: Event) => {
      composingRef.current = false;
      const data = (e as CompositionEvent).data;
      if (data == null) {
        // data を出さない環境。この確定は xterm の経路に任せる
        imeKey = false;
        return;
      }
      clearHelper();
      if (data) {
        sent = { data, at: Date.now() };
        sendInputRef.current(data);
      }
    };

    /**
     * 確定文字が補助 textarea に書き込まれたときに来る。ここで textarea を空に戻し、
     * xterm には渡さない。compositionend で送った直後なら二度目なので捨てる。
     */
    const onInput = (e: Event) => {
      if (composingRef.current) return; // 変換の途中経過。IME の下敷きを壊さない
      const data = (e as InputEvent).data;
      if (data == null) return; // 削除など、文字を伴わない変更は xterm に任せる
      if (!imeKey && !sent) return; // IME 由来でなければ今までどおり
      clearHelper();
      e.stopPropagation();
      // 確定直後に同じ文字が戻ってきただけなら送らない。時間で区切るのは、
      // 同じ文字を続けて打ったときに 2 文字目まで消さないため
      if (sent && sent.data === data && Date.now() - sent.at < 500) {
        sent = null;
        return;
      }
      sent = null;
      sendInputRef.current(data);
    };

    // xterm 自身のリスナーは textarea（イベントの target）に付いている。
    // 先に動かす必要があるので、祖先である host の capture 段階で受ける。
    host.addEventListener('keydown', onKeyDown, true);
    host.addEventListener('keypress', onKeyPress, true);
    host.addEventListener('compositionstart', onCompositionStart, true);
    host.addEventListener('compositionend', onCompositionEnd, true);
    host.addEventListener('input', onInput, true);
    host.addEventListener('mousedown', swallowRightButton, true);
    host.addEventListener('mouseup', swallowRightButton, true);
    host.addEventListener('contextmenu', onContextMenu, true);

    /**
     * 画像のペースト。xterm は文字しか扱わないので、クリップボードに画像があれば
     * サーバーの一時フォルダへ保存し、そのパスを貼り付ける（Claude / Codex は
     * 画像のパスを渡すと読み込める）。文字も一緒にあるときは通常のペーストに任せる。
     */
    const onPasteImage = (e: Event) => {
      const data = (e as ClipboardEvent).clipboardData;
      if (!data || data.getData('text/plain')) return;
      const image = [...data.files].find((f) => f.type.startsWith('image/'));
      if (!image) return;
      e.preventDefault();
      e.stopPropagation();
      const session = sessionIdRef.current;
      const window = windowIdRef.current;
      const socket = wsRef.current;
      if (!session || !canPasteRef.current() || socket?.readyState !== WebSocket.OPEN) {
        onNoticeRef.current?.('端末に接続してから画像を貼り付けてください。');
        return;
      }
      uploadPasteImage(session, image)
        .then((file) => {
          if (!canPasteRef.current() || sessionIdRef.current !== session || windowIdRef.current !== window || wsRef.current !== socket || socket.readyState !== WebSocket.OPEN) {
            onNoticeRef.current?.(`画像を保存しました。元の端末でこのパスを貼り付けてください：${quotePath(file)}`);
            return;
          }
          term.paste(quotePath(file));
        })
        .catch((err) => onNoticeRef.current?.((err as Error).message));
    };
    host.addEventListener('paste', onPasteImage, true);
    host.addEventListener('mouseup', copySelection);

    return () => {
      unbindHistorySelection();
      ro.disconnect();
      cancelAnimationFrame(rafRef.current);
      window.clearTimeout(repaintTimer);
      dprQuery?.removeEventListener('change', onDprChange);
      document.removeEventListener('visibilitychange', onVisible);
      document.fonts?.removeEventListener('loadingdone', onFontsLoaded);
      window.removeEventListener('focus', onVisible);
      window.removeEventListener('pageshow', onVisible);
      host.removeEventListener('touchstart', touchStart, true);
      host.removeEventListener('touchmove', touchMove, true);
      host.removeEventListener('touchend', touchEnd, true);
      host.removeEventListener('touchcancel', touchEnd, true);
      host.removeEventListener('keydown', onKeyDown, true);
      host.removeEventListener('keypress', onKeyPress, true);
      host.removeEventListener('compositionstart', onCompositionStart, true);
      host.removeEventListener('compositionend', onCompositionEnd, true);
      host.removeEventListener('input', onInput, true);
      host.removeEventListener('mousedown', swallowRightButton, true);
      host.removeEventListener('mouseup', swallowRightButton, true);
      host.removeEventListener('contextmenu', onContextMenu, true);
      host.removeEventListener('paste', onPasteImage, true);
      host.removeEventListener('mouseup', copySelection);
      touchKeyboard.removeEventListener('change', updateKeyboard);
      dropWebglRef.current();
      term.dispose();
      termRef.current = null;
      fitRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (termRef.current) {
      termRef.current.options.fontSize = fontSize;
      termRef.current.options.lineHeight = lineHeight;
      safeFitRef.current();
    }
  }, [fontSize, lineHeight]);

  // 接続（セッション・モードが変わったら張り直す）
  useEffect(() => {
    const term = termRef.current;
    const fit = fitRef.current;
    if (!term || !fit || !sessionId) return;

    onStatusRef.current?.({ connected: false, message: '接続中…' });

    let disposed = false;
    let ws: WebSocket | null = null;
    let retry: ReturnType<typeof setTimeout> | undefined;
    let readyTimeout: ReturnType<typeof setTimeout> | undefined;
    let attempt = 0;
    const disposables: { dispose(): void }[] = [];

    // 入出力の橋渡しは張り直しても増えないよう、接続の外で一度だけ繋ぐ
    disposables.push(
      term.onData((data) => {
        // 変換中に xterm が送ってくる補助 textarea の中身は、確定時に compositionend で送る。
        // 変換中に「。」を打つと前の文の確定と次の変換開始が続けて起き、xterm の遅れた
        // 確定処理（_finalizeComposition の setTimeout）が変換中の「。」まで送ってしまう。
        if (composingRef.current && data && term.textarea?.value.includes(data)) return;
        sendInputRef.current(data);
      }),
      term.onResize(({ cols: c, rows: r }) => {
        const s = wsRef.current;
        if (s?.readyState === WebSocket.OPEN) {
          s.send(JSON.stringify({ type: 'resize', cols: c, rows: r }));
        }
      }),
    );

    /**
     * 切れたら黙って張り直す。電車の中やスリープ復帰で WebSocket は普通に落ちるが、
     * tmux 側のセッションは生きているので、繋ぎ直せば続きから使える。
     */
    const scheduleRetry = () => {
      if (disposed) return;
      const delay = Math.min(500 * 2 ** attempt, 5000) * (0.75 + Math.random() * 0.25);
      attempt += 1;
      onStatusRef.current?.({ connected: false, message: '切断されました。再接続しています…' });
      retry = setTimeout(start, delay);
    };

    const start = () => {
      if (disposed) return;
      clearTimeout(readyTimeout);
      readyTimeout = undefined;
      readyRef.current = false;
      historySelectionRef.current = false;
      // 張り直しのたびに tmux が画面全体を描き直すので、二重描画を避けて消しておく
      term.reset();
      try {
        const dims = fit.proposeDimensions();
        if (dims && dims.cols > 1 && dims.rows > 1) term.resize(dims.cols, dims.rows);
      } catch {
        /* ignore */
      }
      const cols = term.cols;
      const rows = term.rows;
      ws = new WebSocket(
        wsUrl('/ws/terminal', {
          session: sessionId,
          ...(windowIdRef.current && (mode !== 'direct' || visibleRef.current) ? { window: windowIdRef.current } : {}),
          cols,
          rows,
          mode,
          status: showStatusBar ? 1 : 0,
        }),
      );
      ws.binaryType = 'arraybuffer';
      wsRef.current = ws;
      const socket = ws;
      const current = () => !disposed && wsRef.current === socket;
      const selection = new TerminalSelection();
      selectionRef.current = selection;
      const armTimeout = () => {
        if (readyTimeout !== undefined || (mode === 'direct' && !visibleRef.current)) return;
        readyTimeout = setTimeout(() => {
          if (!current()) return;
          readyTimeout = undefined;
          if (!readyRef.current && (mode !== 'direct' || visibleRef.current)) socket.close();
        }, 10000);
      };
      const publishSelection = () => {
        readyRef.current = selection.canInput(windowIdRef.current ? unscoped(windowIdRef.current) : null);
        if (readyRef.current) {
          clearTimeout(readyTimeout); readyTimeout = undefined;
          attempt = 0;
          onStatusRef.current?.({ connected: true });
        } else {
          armTimeout();
          const selecting = selection.phase !== 'connecting';
          onStatusRef.current?.({ connected: false, selecting, message: selecting ? '端末を切り替えています…' : '接続中…' });
        }
      };
      requestSelectionRef.current = (index, windowId) => {
        if (!current() || socket.readyState !== WebSocket.OPEN || (mode === 'direct' && !visibleRef.current)) return;
        const message = selection.request(index, unscoped(windowId));
        publishSelection();
        try { socket.send(JSON.stringify(message)); } catch { socket.close(); }
      };
      armTimeout();

      ws.onopen = () => {
        if (!current()) return;
        // 接続直後に、UI が選んでいるウィンドウへ合わせる
        if (windowIndexRef.current != null && windowIdRef.current) {
          requestSelectionRef.current(windowIndexRef.current, windowIdRef.current);
        }
      };
      ws.onmessage = (ev) => {
        if (!current()) return;
        if (ev.data instanceof ArrayBuffer) {
          term.write(new Uint8Array(ev.data));
          return;
        }
        try {
          const msg = JSON.parse(ev.data);
          if (msg.type === 'ready') {
            historySelectionRef.current = msg.historySelection === true;
            selection.receiveReady(msg.selectionAck === true, typeof msg.windowId === 'string' ? msg.windowId : null);
            publishSelection();
          } else if (msg.type === 'selectedWindow') {
            if (selection.confirm(msg.requestId, msg.windowId)) publishSelection();
          } else if (msg.type === 'error') {
            readyRef.current = false;
            onStatusRef.current?.({ connected: false, message: msg.message });
            term.writeln(`\r\n\x1b[31m接続エラー: ${msg.message}\x1b[0m`);
          } else if (msg.type === 'exit') {
            readyRef.current = false;
            onStatusRef.current?.({ connected: false, message: 'デタッチしました' });
          }
        } catch {
          /* ignore */
        }
      };
      ws.onclose = event => {
        if (!current()) return;
        clearTimeout(readyTimeout);
        readyTimeout = undefined;
        readyRef.current = false;
        selectionRef.current = null;
        if (event.code === 1009) onNoticeRef.current?.('端末への入力が大きすぎます。少量ずつ貼り付け直してください。');
        scheduleRetry();
      };
      ws.onerror = () => { if (current()) socket.close(); };
    };

    /** 復帰の合図が来たら、待ち時間を飛ばしてすぐ繋ぎに行く */
    const wake = () => {
      if (disposed || document.visibilityState !== 'visible') return;
      const s = wsRef.current;
      if (s && (s.readyState === WebSocket.OPEN || s.readyState === WebSocket.CONNECTING)) return;
      clearTimeout(retry);
      clearTimeout(readyTimeout);
      attempt = 0;
      start();
    };
    window.addEventListener('online', wake);
    document.addEventListener('visibilitychange', wake);

    const timer = setTimeout(start, 30);

    return () => {
      disposed = true;
      clearTimeout(timer);
      clearTimeout(retry);
      clearTimeout(readyTimeout);
      window.removeEventListener('online', wake);
      document.removeEventListener('visibilitychange', wake);
      disposables.forEach((d) => d.dispose());
      ws?.close();
      wsRef.current = null;
      readyRef.current = false;
      selectionRef.current = null;
      requestSelectionRef.current = () => {};
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionId, mode, showStatusBar, retryToken]);

  // 非表示の間も xterm と WebSocket を残す。復帰時は最後の画面をそのまま
  // 表示し、表示領域だけを再計測する（再接続や tmux の再描画を待たない）。
  useLayoutEffect(() => {
    // 表示中の端末だけが WebGL を持つ（隠したら手放し、出したら作り直す）
    syncRendererRef.current();
    if (!visible) return;
    safeFitRef.current();
    const term = termRef.current;
    if (term) term.refresh(0, Math.max(0, term.rows - 1));
    // direct は同じセッションの全クライアントがウィンドウ選択を共有する。
    // ほかのタブの選択後に戻ったときも、前面のタブを再選択する。
    if (mode === 'direct' && windowIndex != null && windowId) requestSelectionRef.current(windowIndex, windowId);
  }, [visible, mode]);

  // 同じセッション内のウィンドウ切り替えは、再接続せずミラー側の表示だけ変える
  useEffect(() => {
    if (windowIndex == null || !windowId) return;
    requestSelectionRef.current(windowIndex, windowId);
  }, [windowIndex, windowId]);

  return (
    <div className="terminal-host" ref={hostRef} hidden={!visible} {...longPress.bind(null)}>
      <div className="terminal-inner" ref={innerRef} />
    </div>
  );
});
