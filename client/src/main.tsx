import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { BrowserRouter } from 'react-router-dom';
import './styles/shell.css';
import './styles/cloche.css';
import { App } from './App';
import { PwaUpdates } from './pwa/PwaUpdates';
import { applyStoredTheme } from './theme';

// The light or dark choice made on the landing, before the first paint of any page.
applyStoredTheme();

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <BrowserRouter>
      <App />
      {import.meta.env.PROD && <PwaUpdates />}
    </BrowserRouter>
  </StrictMode>,
);
