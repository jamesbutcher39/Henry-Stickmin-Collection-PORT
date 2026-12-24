import { Application } from './application.js';

try {
  const app = new Application();
  window.__henryApp = app;
  app.start().catch((err) => {
    console.error('[HenryStickmin] startup failed', err);
  });
} catch (err) {
  console.error('[HenryStickmin] initialization failed', err);
  const overlay = document.getElementById('error-overlay');
  const title = document.getElementById('error-title');
  const message = document.getElementById('error-message');
  if (overlay) overlay.hidden = false;
  if (title) title.textContent = 'The web port shell could not start';
  if (message) message.textContent = String(err?.message || err);
}
