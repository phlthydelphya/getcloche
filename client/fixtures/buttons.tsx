import { createRoot } from 'react-dom/client';
import '../src/styles/shell.css';
import '../src/styles/cloche.css';

// Every class the app puts on a button. button-check.cjs fails if the app uses one not listed.
export const VARIANTS = ['btn', 'btn btn-secondary', 'btn btn-quiet', 'btn btn-danger'];
document.documentElement.dataset.latchTheme = new URLSearchParams(location.search).get('edition') ?? 'consumer';

createRoot(document.getElementById('root')!).render(
  <main style={{ display: 'grid', gap: 16, padding: 16 }}>
    {VARIANTS.map(cls => (
      <div key={cls} style={{ display: 'flex', gap: 8 }}>
        <button className={cls} data-variant={cls} data-state="default">Pull up a chair</button>
        <button className={cls} data-variant={cls} data-state="disabled" disabled>Pull up a chair</button>
        <button className={cls} data-variant={cls} data-state="busy" aria-busy="true">Pull up a chair</button>
      </div>
    ))}
  </main>,
);
