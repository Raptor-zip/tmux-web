import type { DesktopSettings } from '../desktop-settings';

type Scale = DesktopSettings['scale'];
const SCALES: Scale[] = ['1', '0.75', '0.5'];

/** H.264 の上限。NVENC と多くのハードウェア復号は 1 辺 4096、レベル 5.2 で 16×16 のブロック 36864 個まで */
const fits = (width: number, height: number) =>
  width <= 4096 && height <= 4096 && Math.ceil(width / 16) * Math.ceil(height / 16) <= 36864;

/** 映像で受け取る大きさ。設定を上限に、GPU で扱えて、手元の画面に映せる画素数を下回らない最小の縮小率を選ぶ。
 * 5K などの画面をそのまま送ると GPU で圧縮できず、CPU での圧縮・復号になって大きく遅れる。
 * display は手元の画面の画素数。原寸で表示するときは縮小すると粗く見えるので null を渡し、上限だけを守る
 */
export function videoScale(limit: Scale, source: { width: number; height: number }, display: { width: number; height: number } | null): Scale {
  const allowed = SCALES.slice(SCALES.indexOf(limit)).filter(scale => fits(source.width * Number(scale), source.height * Number(scale)));
  if (!allowed.length) return '0.5';
  if (!display) return allowed[0];
  // 縦横比を保って収めるので、どちらかの辺が足りていれば、それ以上の画素は映らない
  return [...allowed].reverse().find(scale => source.width * Number(scale) >= display.width || source.height * Number(scale) >= display.height) ?? allowed[0];
}

/** この端末の画面の画素数。タイルの大きさではなく画面全体で決め、広げたときに繋ぎ直さずに済ませる */
export function displayPixels() {
  const ratio = window.devicePixelRatio || 1;
  // 横長の画面を映すので、端末を横に持ったときの向きで数える
  const long = Math.max(screen.width, screen.height), short = Math.min(screen.width, screen.height);
  return { width: Math.round(long * ratio), height: Math.round(short * ratio) };
}
