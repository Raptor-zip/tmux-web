export interface DesktopSettings {
  /** GPU で圧縮した H.264 の映像で受け取る。接続先かブラウザが対応していなければ VNC を使う */
  video: boolean;
  lossless: boolean;
  quality: number;
  compression: number;
  scale: '1' | '0.75' | '0.5';
  interval: '16' | '33' | '66' | '100';
}

export const desktopPresets = {
  gpu: { label: 'GPU 映像', video: true, lossless: false, quality: 7, compression: 1, scale: '1', interval: '16' },
  lan: { label: 'LAN 高画質', video: false, lossless: false, quality: 8, compression: 0, scale: '1', interval: '16' },
  responsive: { label: '低遅延', video: false, lossless: false, quality: 3, compression: 1, scale: '0.5', interval: '33' },
  balanced: { label: 'バランス', video: false, lossless: false, quality: 6, compression: 1, scale: '0.75', interval: '33' },
  sharp: { label: '文字くっきり', video: false, lossless: true, quality: 9, compression: 1, scale: '1', interval: '33' },
} as const;

export const DESKTOP_SETTINGS_KEY = 'tmux-web:desktop-settings:v1';

export function parseDesktopSettings(value: unknown): DesktopSettings {
  const defaults = desktopPresets.gpu;
  const raw = value && typeof value === 'object' ? value as Partial<DesktopSettings> : {};
  const level = (n: unknown, fallback: number) => typeof n === 'number' && Number.isInteger(n) && n >= 0 && n <= 9 ? n : fallback;
  const lossless = typeof raw.lossless === 'boolean' ? raw.lossless : defaults.lossless;
  // 映像方式ができる前に保存した設定は映像に移す。可逆圧縮を選んでいた人は、文字の鮮明さを優先して VNC のまま
  const video = typeof raw.video === 'boolean' ? raw.video : !lossless;
  const settings: DesktopSettings = {
    video,
    lossless: lossless && !video,
    quality: level(raw.quality, defaults.quality),
    compression: level(raw.compression, defaults.compression),
    scale: ['1', '0.75', '0.5'].includes(raw.scale!) ? raw.scale! : defaults.scale,
    interval: ['16', '33', '66', '100'].includes(raw.interval!) ? raw.interval! : defaults.interval,
  };
  // 以前のプリセットの縮小や間引きは VNC の重さに合わせた値なので、映像には持ち込まない。手で調整した値は残す
  if (typeof raw.video !== 'boolean' && video && [desktopPresets.lan, desktopPresets.responsive, desktopPresets.balanced].some(preset =>
    (['quality', 'compression', 'scale', 'interval'] as const).every(key => preset[key] === settings[key]))) {
    const { label: _label, ...gpu } = defaults;
    return { ...gpu };
  }
  return settings;
}

/** 映像を使えないときの VNC の設定。「GPU 映像」の値は VNC には重いので、これまでの既定（バランス）にする */
export function vncSettings(value: DesktopSettings): DesktopSettings {
  const { label: _label, ...gpu } = desktopPresets.gpu;
  const untouched = value.video && value.quality === gpu.quality && value.scale === gpu.scale && value.interval === gpu.interval;
  const { label: _balanced, ...balanced } = desktopPresets.balanced;
  return untouched ? { ...balanced } : { ...value, video: false };
}

export function loadDesktopSettings(): DesktopSettings {
  try { return parseDesktopSettings(JSON.parse(localStorage.getItem(DESKTOP_SETTINGS_KEY) || 'null')); }
  catch { return parseDesktopSettings(null); }
}
