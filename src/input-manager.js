/** Global keyboard shortcuts for the web shell around the game stage. */
export class InputManager {
  constructor(handlers) {
    this.handlers = handlers;
    this.bound = this.onKeyDown.bind(this);
  }

  attach(target = window) {
    target.addEventListener('keydown', this.bound);
    return () => target.removeEventListener('keydown', this.bound);
  }

  isTypingTarget(target) {
    if (!target || !(target instanceof Element)) return false;
    const tag = target.tagName;
    return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target.isContentEditable;
  }

  onKeyDown(event) {
    if (event.defaultPrevented || event.ctrlKey || event.metaKey || event.altKey) return;
    const typing = this.isTypingTarget(event.target);
    if (event.key === 'Escape') {
      this.handlers.onCloseDrawers?.();
      return;
    }
    if (typing) return;
    const key = event.key.toLowerCase();
    if (key === 'g') {
      event.preventDefault();
      this.handlers.onToggleGames?.();
    } else if (key === 's') {
      event.preventDefault();
      this.handlers.onToggleSaves?.();
    } else if (key === 'm') {
      event.preventDefault();
      this.handlers.onToggleMute?.();
    } else if (key === 'f') {
      event.preventDefault();
      this.handlers.onToggleFullscreen?.();
    } else if (key === 'd') {
      event.preventDefault();
      this.handlers.onToggleDiagnostics?.();
    }
  }
}
