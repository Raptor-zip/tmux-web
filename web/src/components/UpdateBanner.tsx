import { useEffect, useState } from 'react';
import { fetchVersion } from '../api';

/**
 * サーバー側の画面が更新されたら、開いたままの古い画面に再読み込みを促す。
 * 古い画面のままだと、承認画面の表示などの修正が届かないため。
 * 入力中の作業を壊さないよう、自動では再読み込みしない。
 */
export function useStaleBuild(active = true) {
  const [stale, setStale] = useState(false);
  useEffect(() => {
    if (!active) return;
    const controller = new AbortController();
    let first: string | null | undefined;
    let timer: ReturnType<typeof setTimeout>;
    async function poll() {
      try {
        const { build } = await fetchVersion(controller.signal);
        if (first === undefined) first = build;
        else if (build && first && build !== first) { setStale(true); return; }
      } catch { /* 切断中は次回に確認する */ }
      if (!controller.signal.aborted) timer = setTimeout(poll, 30000);
    }
    void poll();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [active]);
  return stale;
}

export function UpdateBanner() {
  return <div className="update-banner" role="status">
    <span>tmux-web が更新されました。新しい表示にするには再読み込みしてください。</span>
    <button type="button" className="btn primary" onClick={() => location.reload()}>再読み込み</button>
  </div>;
}
