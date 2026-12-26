// desktop-video.cjs と desktop-video-real.cjs が使う、リモート画面だけのページ。?device= で中継先のデバイスを選び、?modal=1 でダイアログにする
import { StrictMode, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { RemoteScreen, type ScreenHandle } from '../src/components/RemoteScreen';
import '../src/utilities.css';
import '../src/styles.css';
import '../src/responsive.css';
import '../src/materials.css';
import '../src/surfaces.css';

const query = new URLSearchParams(location.search);
const deviceId = query.get('device') || 'local';
function Page() {
  const [visible, setVisible] = useState(true);
  Object.assign(window, { setScreenVisible: setVisible });
  return <div style={{ height: '100%', display: 'flex', flexDirection: 'column' }}>
    <RemoteScreen variant={query.has('modal') ? 'modal' : 'tile'} deviceId={deviceId} deviceName="テスト" clipboardEnabled={false} visible={visible}
      ref={(handle: ScreenHandle | null) => { if (handle) Object.assign(window, { screenHandle: handle }); }} />
  </div>;
}
const root = createRoot(document.getElementById('root')!);
Object.assign(window, { unmountScreen: () => root.unmount() });
root.render(<StrictMode><Page /></StrictMode>);
