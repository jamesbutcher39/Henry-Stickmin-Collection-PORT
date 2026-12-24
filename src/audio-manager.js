/** Master mute preference for the Ruffle player, persisted in localStorage. */
const MUTE_KEY = 'henryStickminWeb.muted.v1';

export class AudioManager {
  constructor({ runtime, button, onToast = () => {} }) {
    this.runtime = runtime;
    this.button = button;
    this.onToast = onToast;
    this.muted = localStorage.getItem(MUTE_KEY) === '1';
    runtime.muted = this.muted;
    // Click handling is wired once by Shell (onToggleMute -> Application.audio.toggle).
    this.render();
  }

  toggle() {
    this.setMuted(!this.muted, { announce: true });
  }

  setMuted(muted, { announce = false } = {}) {
    this.muted = Boolean(muted);
    try {
      localStorage.setItem(MUTE_KEY, this.muted ? '1' : '0');
    } catch {
      // preference is optional
    }
    this.runtime.setMuted(this.muted);
    this.render();
    if (announce) this.onToast(this.muted ? 'Game audio muted.' : 'Game audio on.');
  }

  render() {
    if (!this.button) return;
    this.button.setAttribute('aria-pressed', this.muted ? 'true' : 'false');
    const label = this.muted ? 'Unmute game audio' : 'Mute game audio';
    this.button.setAttribute('aria-label', label);
    this.button.title = `${label} (M)`;
  }
}
