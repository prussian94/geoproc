import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App';
import type { UiConfig } from './auth';
import './styles.css';

// config.json is written next to index.html at deploy time (CDK), so one build serves any stack.
fetch('/config.json')
  .then((r) => {
    if (!r.ok) throw new Error(`config.json: HTTP ${r.status}`);
    return r.json() as Promise<UiConfig>;
  })
  .then((cfg) => {
    createRoot(document.getElementById('root')!).render(
      <StrictMode>
        <App cfg={cfg} />
      </StrictMode>,
    );
  })
  .catch((e) => {
    document.getElementById('root')!.textContent = `Configuration error: ${e}`;
  });
