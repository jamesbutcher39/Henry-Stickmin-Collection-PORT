import { GAME_CATALOG, SESSION_INFO } from '../game-manager.js';
import { formatBytes, formatWhen } from '../save-manager.js';

const $ = (id) => document.getElementById(id);

export async function copyText(text) {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // fall through to legacy copy
  }
  try {
    const area = document.createElement('textarea');
    area.value = text;
    area.setAttribute('readonly', '');
    area.style.position = 'fixed';
    area.style.opacity = '0';
    document.body.appendChild(area);
    area.select();
    const ok = document.execCommand('copy');
    area.remove();
    return ok;
  } catch {
    return false;
  }
}

export class Shell {
  constructor(callbacks) {
    this.callbacks = callbacks;
    this.openDrawerName = null;
    this.loadingStart = 0;
    this.loadingTimer = null;
    this.loadingHideTimer = null;
    this.loadingHintStage = 0;
    this.loadingPct = 0;
    this.loadingTargetMB = 1810;
    this.loadingEstimateSeconds = 38;
    this.loadingMode = 'prep';
    this.loadingChunkPct = 0;
    this.loadingLastMemoryMB = 0;
    this.loadingLastMemoryChangeAt = 0;
    this.loadingReady = false;
    this.loadingBuildPhase = 'Building menu';
    this.loadingReadyLabel = 'Ready';
    this.toastTimer = null;
    this.resetArmTimer = null;

    this.els = {
      app: $('app'),
      sessionLabel: $('session-label'),
      sessionChip: $('session-chip'),
      saveDot: $('save-dot'),
      stageFrame: $('stage-frame'),
      playerMount: $('player-mount'),
      loadingOverlay: $('loading-overlay'),
      loadingKicker: $('loading-kicker-text'),
      loadingTitle: $('loading-title'),
      loadingDetail: $('loading-detail'),
      loadingBar: document.querySelector('.loading-bar'),
      loadingBarFill: $('loading-bar-fill'),
      loadingPhase: $('loading-phase'),
      loadingProgress: $('loading-progress'),
      loadingElapsed: $('loading-elapsed'),
      loadingHint: $('loading-hint'),
      errorOverlay: $('error-overlay'),
      errorTitle: $('error-title'),
      errorMessage: $('error-message'),
      errorDetailsBox: $('error-details-box'),
      errorDetails: $('error-details'),
      gamesDrawer: $('games-drawer'),
      savesDrawer: $('saves-drawer'),
      diagnosticsPanel: $('diagnostics-panel'),
      gamesList: $('games-list'),
      gamesProgress: $('games-progress'),
      gamesNote: $('games-note'),
      skipIntro: $('skip-intro'),
      btnGames: $('btn-games'),
      btnSaves: $('btn-saves'),
      btnMute: $('btn-mute'),
      btnFullscreen: $('btn-fullscreen'),
      btnDiagnostics: $('btn-diagnostics'),
      btnReturnMenu: $('btn-return-menu'),
      btnExportSaves: $('btn-export-saves'),
      btnImportSaves: $('btn-import-saves'),
      importFile: $('import-file'),
      btnResetSaves: $('btn-reset-saves'),
      saveSummary: $('save-summary'),
      saveFileList: $('save-file-list'),
      diagnosticsList: $('diagnostics-list'),
      diagnosticsLog: $('diagnostics-log'),
      btnCopyDiagnostics: $('btn-copy-diagnostics'),
      btnReloadSession: $('btn-reload-session'),
      btnErrorRetry: $('btn-error-retry'),
      btnErrorCopy: $('btn-error-copy'),
      btnErrorHub: $('btn-error-hub'),
      toast: $('toast'),
    };
    this.errorDetailsText = '';
    this.bind();
  }

  bind() {
    const cb = this.callbacks;
    this.els.btnGames.addEventListener('click', () => this.toggleDrawer('games'));
    this.els.btnSaves.addEventListener('click', () => this.toggleDrawer('saves'));
    this.els.btnDiagnostics.addEventListener('click', () => this.toggleDrawer('diagnostics'));
    this.els.btnMute.addEventListener('click', () => cb.onToggleMute?.());
    this.els.btnFullscreen.addEventListener('click', () => cb.onToggleFullscreen?.());
    this.els.btnReturnMenu.addEventListener('click', () => {
      this.closeDrawers();
      cb.onReturnMenu?.();
    });
    this.els.skipIntro.addEventListener('change', () => cb.onSkipIntroChange?.(this.els.skipIntro.checked));
    for (const btn of document.querySelectorAll('[data-close-drawer]')) {
      btn.addEventListener('click', () => this.closeDrawers());
    }
    this.els.app.addEventListener('pointerdown', (event) => {
      if (this.openDrawerName && !event.target.closest?.('.drawer') && !event.target.closest?.('.control-dock')) {
        this.closeDrawers();
      }
      if (event.target.closest?.('.player-mount')) {
        this.els.stageFrame.classList.add('is-focused');
      }
    });
    this.els.btnExportSaves.addEventListener('click', () => cb.onExportSaves?.());
    this.els.btnImportSaves.addEventListener('click', () => this.els.importFile.click());
    this.els.importFile.addEventListener('change', () => {
      const file = this.els.importFile.files?.[0];
      this.els.importFile.value = '';
      if (file) cb.onImportSaves?.(file);
    });
    this.els.btnResetSaves.addEventListener('click', () => this.resetClicked());
    this.els.btnCopyDiagnostics.addEventListener('click', () => cb.onCopyDiagnostics?.());
    this.els.btnReloadSession.addEventListener('click', () => window.location.reload());
    this.els.btnErrorRetry.addEventListener('click', () => cb.onErrorRetry?.());
    this.els.btnErrorCopy.addEventListener('click', () => cb.onErrorCopy?.());
    this.els.btnErrorHub.addEventListener('click', () => cb.onErrorHub?.());
  }

  /* ---------- Session / loading ---------- */

  setSession(sessionInfo) {
    this.els.sessionLabel.textContent = sessionInfo.label;
    this.els.sessionChip.textContent = `Ruffle 0.8.0 · ${sessionInfo.shortLabel}`;
    document.title = `${sessionInfo.loadingTitle} - Henry Stickmin Browser Port`;
  }

  showLoading(sessionInfo, { switching = false } = {}) {
    clearTimeout(this.loadingHideTimer);
    this.els.loadingOverlay.hidden = false;
    this.els.loadingOverlay.classList.remove('is-leaving');
    this.els.loadingBar.classList.remove('is-done', 'has-progress');
    this.els.loadingBarFill.style.width = '0%';
    this.els.loadingProgress.textContent = '0%';
    this.loadingPct = 0;
    this.loadingTargetMB = sessionInfo.memoryTargetMB || 1810;
    this.loadingEstimateSeconds = sessionInfo.loadingEstimateSeconds || 38;
    this.loadingMode = 'prep';
    this.loadingChunkPct = 0;
    this.loadingLastMemoryMB = 0;
    this.loadingLastMemoryChangeAt = performance.now();
    this.loadingReady = false;
    this.loadingBuildPhase = sessionInfo.id === 'ctm'
      ? 'Building mission'
      : 'Building menu';
    this.els.loadingKicker.textContent = switching ? 'Switching session' : sessionInfo.kicker;
    this.els.loadingTitle.textContent = sessionInfo.loadingTitle;
    this.els.loadingDetail.textContent = switching
      ? 'Loading the other original runtime session. Saves and progress carry across sessions in this browser.'
      : sessionInfo.loadingDetail;
    this.els.loadingHint.textContent = '';
    this.loadingHintStage = 0;
    this.loadingStart = performance.now();
    this.els.loadingPhase.textContent = switching ? 'Switching session' : 'Preparing';
    this.updateLoadingBar();
    clearInterval(this.loadingTimer);
    this.loadingTimer = setInterval(() => this.tickLoading(), 250);
  }

  setLoadingPhase(text) {
    if (text) this.els.loadingPhase.textContent = text;
    this.updateLoadingBar();
  }

  setLoadingChunkProgress(percent, phaseText) {
    this.loadingMode = 'chunks';
    this.loadingChunkPct = Math.min(100, Math.max(0, Number(percent) || 0));
    if (phaseText) this.els.loadingPhase.textContent = phaseText;
    this.updateLoadingBar();
  }

  finishLoadingChunks() {
    if (this.loadingMode === 'runtime') return;
    this.loadingMode = 'runtime';
    this.loadingLastMemoryMB = 0;
    this.loadingLastMemoryChangeAt = performance.now();
    this.updateLoadingBar();
  }

  formatElapsed(elapsedSec) {
    const total = Math.max(0, Math.floor(elapsedSec));
    const mins = Math.floor(total / 60);
    const secs = total % 60;
    return `${mins}:${String(secs).padStart(2, '0')}`;
  }

  tickLoading() {
    const elapsedSec = (performance.now() - this.loadingStart) / 1000;
    this.els.loadingElapsed.textContent = this.formatElapsed(elapsedSec);
    this.updateLoadingBar();
  }

  updateLoadingBar() {
    const now = performance.now();
    const elapsedSec = Math.max(0, (now - this.loadingStart) / 1000);
    const memoryMB = Number(this.callbacks.getLoadingMemoryMB?.() || 0);
    const target = Math.max(400, this.loadingTargetMB);
    let pct;
    if (this.loadingReady) {
      pct = 100;
    } else if (this.loadingMode === 'chunks') {
      // 1–15%: fetching the 19.8 MB chunk parts and rebuilding SWF Blobs.
      pct = 1 + 14 * (this.loadingChunkPct / 100);
    } else if (this.loadingMode === 'runtime' && memoryMB > 0) {
      if (this.loadingLastMemoryMB === 0) {
        this.loadingLastMemoryMB = memoryMB;
        this.loadingLastMemoryChangeAt = now;
      }
      if (memoryMB > this.loadingLastMemoryMB + 4) {
        this.loadingLastMemoryMB = memoryMB;
        this.loadingLastMemoryChangeAt = now;
      }
      const ratio = Math.min(1, Math.max(0, (memoryMB - 140) / Math.max(1, target - 140)));
      pct = 15 + 77 * ratio;
      // Keep the percentage moving even if WASM heap growth pauses while
      // Ruffle finishes building scene graphs; real heap progress still wins.
      const timeFloor = 15 + 80 * (1 - Math.exp(-elapsedSec / Math.max(8, this.loadingEstimateSeconds)));
      pct = Math.max(pct, timeFloor);
      const stallSec = Math.max(0, (now - this.loadingLastMemoryChangeAt) / 1000);
      if (ratio >= 0.80) {
        const creep = pct + 6 * (1 - Math.exp(-stallSec / 25));
        pct = Math.max(pct, creep);
        this.els.loadingPhase.textContent = this.loadingBuildPhase;
      }
    } else {
      // Short prep / runtime-boot window before WASM memory is available.
      const base = this.loadingMode === 'runtime' ? 15 : 1;
      const span = this.loadingMode === 'runtime' ? 80 : 8;
      const tau = this.loadingMode === 'runtime'
        ? Math.max(8, this.loadingEstimateSeconds)
        : 4;
      pct = base + span * (1 - Math.exp(-elapsedSec / tau));
    }
    pct = Math.min(this.loadingReady ? 100 : 98, Math.max(0.5, pct));
    if (pct > this.loadingPct || this.loadingReady) {
      this.loadingPct = Math.max(this.loadingPct, pct);
      this.els.loadingBarFill.style.width = `${this.loadingPct.toFixed(1)}%`;
      if (this.loadingPct > 1) this.els.loadingBar.classList.add('has-progress');
      this.els.loadingProgress.textContent = `${Math.floor(this.loadingPct)}%`;
    }
  }

  hideLoading() {
    clearInterval(this.loadingTimer);
    this.loadingTimer = null;
    this.loadingReady = true;
    this.loadingPct = 100;
    this.els.loadingProgress.textContent = '100%';
    this.els.loadingPhase.textContent = 'Ready';
    this.els.loadingBarFill.style.width = '100%';
    this.els.loadingBar.classList.add('is-done', 'has-progress');
    this.els.loadingElapsed.textContent = this.formatElapsed((performance.now() - this.loadingStart) / 1000);
    this.els.loadingOverlay.classList.add('is-leaving');
    clearTimeout(this.loadingHideTimer);
    this.loadingHideTimer = setTimeout(() => {
      this.els.loadingOverlay.hidden = true;
      this.els.loadingOverlay.classList.remove('is-leaving');
    }, 420);
  }

  hideLoadingImmediately() {
    clearInterval(this.loadingTimer);
    this.loadingTimer = null;
    clearTimeout(this.loadingHideTimer);
    this.els.loadingOverlay.hidden = true;
    this.els.loadingOverlay.classList.remove('is-leaving');
  }

  /* ---------- Error ---------- */

  showError({ title, message, details = '' }) {
    this.hideLoadingImmediately();
    this.errorDetailsText = details || '';
    this.els.errorTitle.textContent = title || 'The game runtime could not start';
    this.els.errorMessage.textContent = message || 'An unknown error occurred while loading the original runtime.';
    if (details) {
      this.els.errorDetails.textContent = details;
      this.els.errorDetailsBox.hidden = false;
    } else {
      this.els.errorDetailsBox.hidden = true;
      this.els.errorDetails.textContent = '';
    }
    this.els.errorOverlay.hidden = false;
  }

  hideError() {
    this.els.errorOverlay.hidden = true;
  }

  getErrorDetailsText() {
    return `${this.els.errorTitle.textContent}\n${this.els.errorMessage.textContent}\n\n${this.errorDetailsText}`.trim();
  }

  /* ---------- Drawers ---------- */

  toggleDrawer(name) {
    if (this.openDrawerName === name) this.closeDrawers();
    else this.openDrawer(name);
  }

  openDrawer(name) {
    this.setDrawerVisibility(null);
    this.openDrawerName = name;
    this.callbacks.onOpenDrawer?.(name);
    if (name === 'games') this.els.gamesDrawer.hidden = false;
    if (name === 'saves') {
      this.disarmReset();
      this.els.savesDrawer.hidden = false;
    }
    if (name === 'diagnostics') this.els.diagnosticsPanel.hidden = false;
    this.els.app.dataset.drawer = name;
    this.els.btnGames.setAttribute('aria-expanded', name === 'games' ? 'true' : 'false');
    this.els.btnSaves.setAttribute('aria-expanded', name === 'saves' ? 'true' : 'false');
    this.els.btnDiagnostics.setAttribute('aria-expanded', name === 'diagnostics' ? 'true' : 'false');
  }

  setDrawerVisibility(name) {
    this.els.gamesDrawer.hidden = name !== 'games';
    this.els.savesDrawer.hidden = name !== 'saves';
    this.els.diagnosticsPanel.hidden = name !== 'diagnostics';
  }

  closeDrawers() {
    this.openDrawerName = null;
    delete this.els.app.dataset.drawer;
    this.setDrawerVisibility(null);
    this.els.btnGames.setAttribute('aria-expanded', 'false');
    this.els.btnSaves.setAttribute('aria-expanded', 'false');
    this.els.btnDiagnostics.setAttribute('aria-expanded', 'false');
    this.disarmReset();
  }

  /* ---------- Games ---------- */

  renderGames({ sessionId, unlockedLabel = -1, currentGameId = null, skipIntro = false } = {}) {
    this.els.skipIntro.checked = Boolean(skipIntro);
    this.els.gamesList.replaceChildren();
    if (unlockedLabel >= 0) {
      const unlockedCount = Math.min(GAME_CATALOG.length, Math.max(0, unlockedLabel + 1));
      this.els.gamesProgress.hidden = false;
      this.els.gamesProgress.textContent = `Collection menu progress: ${unlockedCount} of ${GAME_CATALOG.length} cases unlocked in main.sav`;
    } else if (sessionId === 'ctm') {
      this.els.gamesProgress.hidden = false;
      this.els.gamesProgress.textContent = 'Completing the Mission runs in its own original runtime session; jumps to other cases switch sessions.';
    } else {
      this.els.gamesProgress.hidden = true;
    }
    for (const game of GAME_CATALOG) {
      const li = document.createElement('li');
      li.className = 'game-item';
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'game-card';
      btn.dataset.game = game.id;
      btn.style.setProperty('--game-accent', game.accent);
      if (currentGameId === game.id) btn.classList.add('is-current');

      const num = document.createElement('span');
      num.className = 'game-num';
      num.textContent = String(game.index + 1).padStart(2, '0');

      const copy = document.createElement('span');
      copy.className = 'game-copy';
      const name = document.createElement('span');
      name.className = 'game-name';
      name.textContent = game.title;
      const blurb = document.createElement('span');
      blurb.className = 'game-blurb';
      blurb.textContent = game.blurb;
      const tags = document.createElement('span');
      tags.className = 'game-tags';
      const isUnlocked = unlockedLabel >= 0 && game.index <= unlockedLabel;
      if (unlockedLabel >= 0) {
        const tag = document.createElement('span');
        tag.className = `game-tag${isUnlocked ? ' unlocked' : ''}`;
        tag.textContent = isUnlocked ? 'Menu unlocked' : 'Direct jump';
        tags.appendChild(tag);
      }
      if (game.id === 'ctm' && sessionId !== 'ctm') {
        const tag = document.createElement('span');
        tag.className = 'game-tag';
        tag.textContent = 'Opens CtM session';
        tags.appendChild(tag);
      }
      if (sessionId === 'ctm' && game.id !== 'ctm') {
        const tag = document.createElement('span');
        tag.className = 'game-tag';
        tag.textContent = 'Returns to hub session';
        tags.appendChild(tag);
      }
      copy.append(name, blurb, tags);

      const play = document.createElement('span');
      play.className = 'game-play';
      play.innerHTML = `<span>${currentGameId === game.id ? 'Running' : 'Play'}</span><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8 5l11 7-11 7z"/></svg>`;

      btn.append(num, copy, play);
      btn.addEventListener('click', () => this.callbacks.onSelectGame?.(game.id));
      li.appendChild(btn);
      this.els.gamesList.appendChild(li);
    }
  }

  /* ---------- Saves ---------- */

  renderSaves({ files, summary }) {
    this.els.saveSummary.replaceChildren();
    const stats = [
      ['Original save files', `${summary.filesCount}`],
      ['Browser storage', summary.storedSize ? formatBytes(summary.storedSize) : '0 KB'],
    ];
    for (const [label, value] of stats) {
      const box = document.createElement('div');
      box.className = 'save-stat';
      const l = document.createElement('span');
      l.className = 'label';
      l.textContent = label;
      const v = document.createElement('span');
      v.className = 'value';
      v.textContent = value;
      box.append(l, v);
      this.els.saveSummary.appendChild(box);
    }
    this.els.saveFileList.replaceChildren();
    const presentFiles = files.filter((file) => file.present);
    if (presentFiles.length === 0) {
      const empty = document.createElement('p');
      empty.className = 'save-empty';
      empty.textContent = 'No save files yet. Starting a case creates its original .sav file here and updates the shared collection save when you finish routes.';
      this.els.saveFileList.appendChild(empty);
      return;
    }
    for (const file of files) {
      const row = document.createElement('div');
      row.className = `save-row${file.present ? '' : ' missing'}`;
      const name = document.createElement('span');
      name.className = 'file';
      name.textContent = file.name;
      const when = document.createElement('span');
      when.className = 'when';
      if (!file.present) {
        when.textContent = 'not created yet';
      } else {
        const bits = [];
        if (file.size != null) bits.push(formatBytes(file.size));
        if (file.when) bits.push(formatWhen(file.when));
        when.textContent = bits.join(' · ') || 'stored';
      }
      row.append(name, when);
      this.els.saveFileList.appendChild(row);
    }
  }

  setSaveDot(hasSaves) {
    this.els.saveDot.classList.toggle('has-save', Boolean(hasSaves));
  }

  disarmReset() {
    clearTimeout(this.resetArmTimer);
    this.els.btnResetSaves.classList.remove('is-armed');
    this.els.btnResetSaves.textContent = 'Reset all progress';
  }

  resetClicked() {
    if (!this.els.btnResetSaves.classList.contains('is-armed')) {
      this.els.btnResetSaves.classList.add('is-armed');
      this.els.btnResetSaves.textContent = 'Click again to erase all browser saves';
      clearTimeout(this.resetArmTimer);
      this.resetArmTimer = setTimeout(() => this.disarmReset(), 4000);
      return;
    }
    this.disarmReset();
    this.callbacks.onResetSaves?.();
  }

  /* ---------- Diagnostics ---------- */

  renderDiagnostics({ rows, logText }) {
    this.els.diagnosticsList.replaceChildren();
    for (const [label, value] of rows) {
      const dt = document.createElement('dt');
      dt.textContent = label;
      const dd = document.createElement('dd');
      dd.textContent = value ?? '-';
      this.els.diagnosticsList.append(dt, dd);
    }
    this.els.diagnosticsLog.textContent = logText || 'No runtime events recorded yet.';
    this.els.diagnosticsLog.scrollTop = this.els.diagnosticsLog.scrollHeight;
  }

  /* ---------- Misc ---------- */

  setFullscreen(active) {
    this.els.btnFullscreen.setAttribute('aria-pressed', active ? 'true' : 'false');
    this.els.btnFullscreen.title = active ? 'Exit fullscreen (F)' : 'Toggle fullscreen (F)';
  }

  toast(message, kind = 'info', ms = 2800) {
    clearTimeout(this.toastTimer);
    this.els.toast.hidden = false;
    this.els.toast.className = `toast${kind === 'error' ? ' is-error' : kind === 'ok' ? ' is-ok' : ''}`;
    this.els.toast.textContent = message;
    // Restart entry animation if a toast is replaced quickly.
    this.els.toast.style.animation = 'none';
    void this.els.toast.offsetWidth;
    this.els.toast.style.animation = '';
    this.toastTimer = setTimeout(() => {
      this.els.toast.hidden = true;
    }, ms);
  }
}
