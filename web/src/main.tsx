import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import Desktops from './Desktops';
import '@fontsource-variable/noto-sans-jp';
import './utilities.css';
import './styles.css';
import './responsive.css';
import './materials.css';
import './launch.css';
import './surfaces.css';
import { registerAppWorker, watchInstall } from './pwa';

registerAppWorker();
watchInstall();

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <Desktops />
  </StrictMode>,
);
