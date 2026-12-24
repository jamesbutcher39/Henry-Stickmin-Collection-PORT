import {
  SESSION_INFO,
  GAME_BY_ID,
  readRoute,
  buildSessionUrl,
} from './game-manager.js';
import { RuntimeAdapter } from './runtime-adapter.js';
import { SaveManager, formatBytes } from './save-manager.js';
import { AudioManager } from './audio-manager.js';
import { InputManager } from './input-manager.js';
import { Shell, copyText } from './ui/shell.js';

const SKIP_PREF_KEY = 'henryStickminWeb.skipIntro.v1';

export class Application {
  constructor() {
    this.appBase = window.HENRY_APP_BASE || new URL('./', window.location.href).href;
    const route = readRoute();
    this.state = {
      sessionId: route.session,
      route,
      ready: false,
      switching: false,
      currentGameId: null,
      unlockedLabel: -1,
      skipIntro: route.skip || localStorage.getItem(SKIP_PREF_KEY) === '1',
      menuOnReady: route.menu,
      pendingPlay: route.play,
      loadedAt: 0,
      crashed: false,
      stallResumed: false,
    };
    this.logs = [];
    this.runtimeLogBuffer = [];
    this.startTime = Date.now();
    this.watchdogTimer = null;

    this.runtime = new RuntimeAdapter({
      appBase: this.appBase,
      mount: document.getElementById('player-mount'),
      log: (type, detail) => this.recordLog(`runtime:${type}`, detail),
    });
    // Deep links and return-to-menu routes go straight to the menu; a normal
    // launch plays the original intro screen first.
    this.runtime.skipHubIntro = Boolean(route.menu || route.play);

    this.saveManager = new SaveManager({
      onChange: () => this.handleSaveChange(),
      onToast: (message, kind) => this.shell?.toast(message, kind),
      onReloadRequested: () => window.location.reload(),
      runtime: this.runtime,
    });

    this.shell = new Shell({
      onToggleMute: () => this.audio?.toggle(),
      onToggleFullscreen: () => this.toggleFullscreen(),
      onReturnMenu: () => this.returnToMenu(),
      onSkipIntroChange: (checked) => {
        this.state.skipIntro = Boolean(checked);
        try {
          localStorage.setItem(SKIP_PREF_KEY, checked ? '1' : '0');
        } catch {
          // preference only
        }
      },
      onOpenDrawer: (name) => this.handleOpenDrawer(name),
      onSelectGame: (id) => this.selectGame(id),
      onExportSaves: () => this.saveManager.exportSaves(),
      onImportSaves: (file) => this.importSaves(file),
      onResetSaves: () => this.saveManager.resetSaves(),
      onErrorRetry: () => window.location.reload(),
      onErrorCopy: () => this.copyErrorDetails(),
      onErrorHub: () => this.tryHubFromError(),
      onCopyDiagnostics: () => this.copyDiagnostics(),
      getLoadingMemoryMB: () => this.runtime.wasmMemoryMB(),
    });

    this.audio = new AudioManager({
      runtime: this.runtime,
      button: this.shell.els.btnMute,
      onToast: (message, kind) => this.shell.toast(message, kind),
    });

    this.input = new InputManager({
      onToggleGames: () => this.toggleDrawer('games'),
      onToggleSaves: () => this.toggleDrawer('saves'),
      onToggleMute: () => this.audio.toggle(),
      onToggleFullscreen: () => this.toggleFullscreen(),
      onToggleDiagnostics: () => this.toggleDrawer('diagnostics'),
      onCloseDrawers: () => this.shell.closeDrawers(),
    });

    this.attachRuntimeEvents();
    this.attachGlobalEvents();
    this.initialSaveRender();
  }

  async start() {
    const sessionInfo = SESSION_INFO[this.state.sessionId];
    this.shell.setSession(sessionInfo);
    this.shell.setFullscreen(Boolean(document.fullscreenElement));
    this.shell.renderGames({ sessionId: this.state.sessionId, skipIntro: this.state.skipIntro });
    this.shell.showLoading(sessionInfo, { switching: false });
    this.shell.setLoadingPhase('Preparing');
    this.input.attach(window);
    this.armWatchdog(300000);
    try {
      await this.runtime.start(sessionInfo);
    } catch (err) {
      this.showFatalError(err, 'The game runtime could not start');
    }
  }

  recordLog(type, detail) {
    const detailText = normalizeDetail(detail);
    const line = `${new Date().toISOString().slice(11, 23)} ${type}${detailText ? ' ' + detailText : ''}`;
    this.runtimeLogBuffer.push(line);
    if (this.runtimeLogBuffer.length > 180) this.runtimeLogBuffer.shift();
    this.logs.push(line);
    if (this.logs.length > 220) this.logs.shift();
    if (this.shell?.openDrawerName === 'diagnostics') {
      this.refreshDiagnostics();
    }
  }

  attachRuntimeEvents() {
    const rt = this.runtime;
    rt.on('boot', () => {
      this.shell.setLoadingPhase('Preparing');
    });
    rt.on('chunkProgress', ({ asset, percent }) => {
      const name = String(asset).split('/').pop();
      this.shell.setLoadingChunkProgress(percent, `Loading ${name}`);
    });
    rt.on('assetRebuilt', ({ asset, size, parts, ms }) => {
      this.recordLog('chunks', `rebuilt ${asset} from ${parts} chunks in ${ms}ms (${formatBytes(size)})`);
    });
    rt.on('chunksReady', ({ assets, totalBytes, ms }) => {
      this.shell.finishLoadingChunks();
      this.shell.setLoadingPhase('Starting runtime');
      this.recordLog('chunks', `reassembled ${assets.length} file(s), ${formatBytes(totalBytes)} in ${ms}ms`);
    });
    rt.on('assetsChecked', ({ assets }) => {
      const total = assets.reduce((sum, item) => sum + (item.size || 0), 0);
      this.shell.setLoadingPhase('Starting runtime');
      this.recordLog('assets', `${assets.length} files${total ? `, ${formatBytes(total)} declared` : ''}`);
    });
    rt.on('loadStart', () => {
      this.shell.setLoadingPhase('Starting runtime');
    });
    rt.on('loadResolved', ({ ms }) => {
      this.shell.setLoadingPhase('Unpacking game data');
      this.recordLog('load', `SWF handed to Ruffle in ${ms}ms`);
    });
    rt.on('loadedmetadata', () => {
      this.recordLog('load', 'SWF metadata ready');
    });
    rt.on('loadeddata', () => {
      this.recordLog('load', 'SWF data decoded');
    });
    rt.on('introShown', () => {
      this.recordLog('hub', 'original intro screen shown');
    });
    rt.on('hubReady', () => this.handleSessionReady('hub'));
    rt.on('hubDepsReady', () => {
      this.recordLog('hub', 'Fleeing the Complex finished loading in background');
    });
    rt.on('ftcLoading', () => {
      this.shell.toast('Fleeing the Complex is still loading. It will start as soon as it is ready.', 'info', 3600);
    });
    rt.on('ctmReady', () => this.handleSessionReady('ctm'));
    rt.on('requestCtM', () => {
      if (this.state.sessionId === 'ctm') return;
      this.switchSession({ session: 'ctm', play: 'ctm' });
    });
    rt.on('requestHubSession', ({ game, skip }) => {
      this.switchSession({ session: 'hub', play: game || null, skip: Boolean(skip), menu: !game });
    });
    rt.on('gameLaunched', ({ id }) => {
      this.state.currentGameId = id;
      this.shell.closeDrawers();
      this.shell.renderGames({
        sessionId: this.state.sessionId,
        unlockedLabel: this.state.unlockedLabel,
        currentGameId: id,
        skipIntro: this.state.skipIntro,
      });
      const game = GAME_BY_ID[id];
      if (game) this.shell.toast(`${game.title} started.`, 'ok', 2200);
      this.recordLog('game', `launched ${id}`);
    });
    rt.on('menuOpened', () => {
      this.state.currentGameId = null;
      const menu = rt.getMenuState();
      if (menu && typeof menu.unlocked === 'number') this.state.unlockedLabel = menu.unlocked;
      this.shell.renderGames({
        sessionId: this.state.sessionId,
        unlockedLabel: this.state.unlockedLabel,
        currentGameId: null,
        skipIntro: this.state.skipIntro,
      });
      this.refreshSaves();
    });
    rt.on('ctmRestarted', () => {
      this.state.currentGameId = 'ctm';
      this.shell.closeDrawers();
      this.shell.renderGames({
        sessionId: 'ctm',
        unlockedLabel: -1,
        currentGameId: 'ctm',
        skipIntro: this.state.skipIntro,
      });
      this.shell.toast('Returned to the Completing the Mission hub map.', 'ok', 2400);
    });
    rt.on('saveChanged', ({ name }) => {
      this.saveManager.saveChanged(name);
    });
    rt.on('panic', ({ detail }) => {
      this.handleRuntimeCrash(
        'Ruffle stopped with an internal runtime panic (WASM trap). This usually means the browser ran out of memory or lost its graphics context.',
        detail
      );
    });
    rt.on('loaderror', ({ detail }) => {
      this.showFatalError(
        new Error(`Ruffle reported a load error while opening the original SWF.${detail ? ` ${detail}` : ''}`),
        'The original game files could not be loaded'
      );
    });
    rt.on('loadRejected', ({ error }) => {
      this.recordLog('loadRejected', error);
    });
  }

  armWatchdog(ms = 300000) {
    clearTimeout(this.watchdogTimer);
    this.watchdogTimer = setTimeout(() => this.handleLoadingStall(), ms);
  }

  attachGlobalEvents() {
    document.addEventListener('fullscreenchange', () => {
      this.shell.setFullscreen(Boolean(document.fullscreenElement));
    });
    const unlockAudio = () => this.runtime.unlockAudio?.();
    window.addEventListener('pointerdown', unlockAudio, { capture: true, passive: true });
    window.addEventListener('keydown', unlockAudio, { capture: true });
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) return;
      if (this.state.ready || this.state.crashed) return;
      this.recordLog('visibility', 'tab returned while loading; watchdog reset');
      this.armWatchdog(300000);
      this.runtime.resumePlayback?.();
    });
    window.addEventListener('error', (event) => {
      const message = event?.message || '';
      if (/RuntimeError|unreachable|wasm/i.test(message) || /wasm/i.test(event?.filename || '')) {
        this.handleRuntimeCrash(message || 'RuntimeError: unreachable (WASM)', event?.error?.stack || '');
      }
    });
    window.addEventListener('unhandledrejection', (event) => {
      const reason = event?.reason;
      const text = String(reason?.message || reason || '');
      if (/RuntimeError|unreachable|wasm/i.test(text)) {
        this.handleRuntimeCrash(text, reason?.stack || '');
      }
    });
    window.addEventListener('beforeunload', () => {
      if (this.state.switching) return;
      // A page unload disposes the wasm runtime; nothing else is required.
    });
  }

  async handleSessionReady(sessionId) {
    if (this.state.ready || this.state.crashed) return;
    clearTimeout(this.watchdogTimer);
    this.state.ready = true;
    this.state.sessionId = sessionId;
    this.state.loadedAt = Date.now();
    this.runtime.markReady(sessionId);
    this.shell.setSession(SESSION_INFO[sessionId]);
    this.shell.hideLoading();
    this.recordLog('ready', `${sessionId} session ready in ${Math.round((Date.now() - this.startTime) / 1000)}s`);

    const menu = sessionId === 'hub' ? this.runtime.getMenuState() : null;
    this.state.unlockedLabel = menu && typeof menu.unlocked === 'number' ? menu.unlocked : -1;

    if (sessionId === 'ctm') {
      this.state.currentGameId = 'ctm';
    }
    this.shell.renderGames({
      sessionId,
      unlockedLabel: this.state.unlockedLabel,
      currentGameId: this.state.currentGameId,
      skipIntro: this.state.skipIntro,
    });
    await this.refreshSaves();

    if (sessionId === 'hub') {
      if (this.state.menuOnReady) {
        this.state.menuOnReady = false;
        this.cleanUrl({ session: 'hub' });
      } else if (this.state.pendingPlay && this.state.pendingPlay !== 'ctm') {
        const playId = this.state.pendingPlay;
        this.state.pendingPlay = null;
        const result = this.runtime.launchGame(playId, this.state.skipIntro);
        this.recordLog('launch', `initial ${playId}: ${result}`);
        this.cleanUrl({ session: 'hub' });
      } else {
        if (this.state.pendingPlay === 'ctm') {
          this.state.pendingPlay = null;
          this.switchSession({ session: 'ctm', play: 'ctm' });
          return;
        }
        this.state.pendingPlay = null;
        this.cleanUrl({ session: 'hub' });
      }
    } else {
      this.cleanUrl({ session: 'ctm' });
    }
  }

  cleanUrl({ session }) {
    try {
      const url = buildSessionUrl({ session });
      window.history.replaceState(null, '', url);
    } catch {
      // history may be unavailable in embedded contexts
    }
  }

  switchSession({ session, play = null, skip = false, menu = false }) {
    if (this.state.switching) return;
    this.state.switching = true;
    const target = SESSION_INFO[session === 'ctm' ? 'ctm' : 'hub'];
    this.shell.closeDrawers();
    this.shell.showLoading(target, { switching: true });
    this.shell.setLoadingPhase('Switching session');
    this.recordLog('switch', `to ${target.id}${play ? ` (${play})` : menu ? ' (menu)' : ''}`);
    const url = buildSessionUrl({ session: target.id, play, skip, menu });
    window.setTimeout(() => {
      window.location.assign(url);
    }, 220);
  }

  async selectGame(id) {
    if (!GAME_BY_ID[id]) return;
    if (!this.state.ready) {
      this.shell.toast('The collection is still loading. One moment...');
      return;
    }
    const skip = this.state.skipIntro;
    if (this.state.sessionId === 'ctm') {
      if (id === 'ctm') {
        const result = this.runtime.restartCtM();
        this.recordLog('game', `restart ctm: ${result}`);
        if (result !== 'ok') {
          this.switchSession({ session: 'ctm', play: 'ctm' });
        } else {
          this.shell.closeDrawers();
        }
      } else {
        this.switchSession({ session: 'hub', play: id, skip, menu: false });
      }
      return;
    }
    // Hub session
    if (id === 'ctm') {
      this.switchSession({ session: 'ctm', play: 'ctm' });
      return;
    }
    const result = this.runtime.launchGame(id, skip);
    this.recordLog('game', `launch ${id}: ${result}`);
    if (result === 'ok') {
      // gameLaunched event handles UI state; close immediately as well.
      this.shell.closeDrawers();
    } else if (result === 'queued') {
      this.shell.toast('Queued. The game starts when the hub finishes loading.');
      this.shell.closeDrawers();
    } else if (typeof result === 'string' && result.startsWith('error')) {
      this.shell.toast(`Could not start that game (${result}).`, 'error', 3400);
    } else {
      this.shell.toast('Could not start that game from the selector.', 'error', 3200);
    }
  }

  returnToMenu() {
    if (!this.state.ready) return;
    if (this.state.sessionId === 'ctm') {
      // The standalone CtM SWFs ship an empty MainScene stub; open the real
      // collection menu in the hub session instead.
      this.switchSession({ session: 'hub', menu: true });
      return;
    }
    const result = this.runtime.returnToMenu();
    this.recordLog('menu', `return: ${result}`);
    if (result === 'ok') {
      this.state.currentGameId = null;
      this.shell.closeDrawers();
    } else if (typeof result === 'string' && result.startsWith('error')) {
      this.shell.toast(`Could not return to the collection menu (${result}).`, 'error', 3400);
    } else {
      this.shell.toast('Could not return to the collection menu.', 'error', 3200);
    }
  }

  toggleDrawer(name) {
    this.shell.toggleDrawer(name);
  }

  async handleOpenDrawer(name) {
    if (name === 'games') {
      if (this.state.sessionId === 'hub' && this.state.ready) {
        const menu = this.runtime.getMenuState();
        if (menu && typeof menu.unlocked === 'number') this.state.unlockedLabel = menu.unlocked;
      }
      this.shell.renderGames({
        sessionId: this.state.sessionId,
        unlockedLabel: this.state.sessionId === 'hub' ? this.state.unlockedLabel : -1,
        currentGameId: this.state.currentGameId,
        skipIntro: this.state.skipIntro,
      });
    } else if (name === 'saves') {
      await this.refreshSaves();
    } else if (name === 'diagnostics') {
      this.refreshDiagnostics();
    }
  }

  /* ---------- Saves ---------- */

  async initialSaveRender() {
    try {
      const files = await this.saveManager.listFiles();
      const summary = this.saveManager.getSummary(files);
      this.shell.renderSaves({ files, summary });
      this.shell.setSaveDot(summary.hasSaves);
    } catch (err) {
      this.recordLog('save:init', String(err));
    }
  }

  async refreshSaves() {
    try {
      const files = await this.saveManager.listFiles();
      const summary = this.saveManager.getSummary(files);
      this.shell.renderSaves({ files, summary });
      this.shell.setSaveDot(summary.hasSaves);
    } catch (err) {
      this.recordLog('save:refresh', String(err));
    }
  }

  handleSaveChange() {
    const has = this.saveManager.hasSaves();
    this.shell.setSaveDot(has);
    if (this.shell.openDrawerName === 'saves') {
      this.refreshSaves();
    }
    if (this.shell.openDrawerName === 'diagnostics') {
      this.refreshDiagnostics();
    }
  }

  async importSaves(file) {
    try {
      await this.saveManager.importFromFile(file);
    } catch (err) {
      this.shell.toast(err.message || 'Could not import that save file.', 'error', 3800);
    }
  }

  /* ---------- Diagnostics / errors ---------- */

  refreshDiagnostics() {
    const state = this.runtime.getState();
    const memoryMB = this.runtime.wasmMemoryMB();
    const jsHeapMB = performance.memory
      ? Math.round(performance.memory.usedJSHeapSize / (1024 * 1024))
      : null;
    const chunkStats = this.runtime.getChunkStats?.() || { assets: 0, parts: 0, bytes: 0, ms: 0 };
    const playback = this.runtime.getPlaybackState?.() || null;
    const playbackText = playback
      ? `${playback.playing === true ? 'playing' : playback.playing === false ? 'paused' : 'unknown'}, audio ${playback.audioState}, tab ${playback.visibility}`
      : 'unavailable';
    const rows = [
      ['Runtime', 'Ruffle 0.8.0 (WebGL)'],
      ['Session', `${this.state.sessionId} - ${SESSION_INFO[this.state.sessionId].label}`],
      ['Status', this.state.crashed ? 'crashed' : this.state.ready ? 'ready' : 'loading'],
      ['Ruffle playback', playbackText],
      ['Bridge state', state ? JSON.stringify(state) : 'not registered yet'],
      ['WASM memory', memoryMB ? `${memoryMB} MB` : 'not captured'],
      ['JS heap', jsHeapMB != null ? `${jsHeapMB} MB` : 'unavailable'],
      ['Elapsed', `${((Date.now() - this.startTime) / 1000).toFixed(1)}s`],
      ['SWF', SESSION_INFO[this.state.sessionId].swf],
      ['Base folder', SESSION_INFO[this.state.sessionId].base],
      ['Chunked rebuild', chunkStats.assets
        ? `${chunkStats.assets} SWFs from ${chunkStats.parts} parts, ${formatBytes(chunkStats.bytes)} in ${chunkStats.ms}ms`
        : 'not rebuilt yet'],
      ['Audio', `${this.audio.muted ? 'muted' : 'on'}, context ${playback?.audioState || 'unknown'}`],
      ['Save storage', formatBytes(this.saveManager.storageBytes())],
      ['Viewport', `${window.innerWidth}x${window.innerHeight} @ ${window.devicePixelRatio}x`],
      ['Page', window.location.href],
      ['User agent', navigator.userAgent],
    ];
    this.shell.renderDiagnostics({
      rows,
      logText: this.runtimeLogBuffer.slice(-70).join('\n'),
    });
  }

  async copyDiagnostics() {
    this.refreshDiagnostics();
    const rows = [...this.shell.els.diagnosticsList.children];
    const lines = [];
    for (let i = 0; i + 1 < rows.length; i += 2) {
      lines.push(`${rows[i].textContent}: ${rows[i + 1].textContent}`);
    }
    lines.push('', '--- recent log ---', this.runtimeLogBuffer.slice(-70).join('\n'));
    const ok = await copyText(lines.join('\n'));
    this.shell.toast(ok ? 'Diagnostics copied to the clipboard.' : 'Could not access the clipboard.', ok ? 'ok' : 'error');
  }

  async copyErrorDetails() {
    const ok = await copyText(this.shell.getErrorDetailsText());
    this.shell.toast(ok ? 'Error details copied.' : 'Could not access the clipboard.', ok ? 'ok' : 'error');
  }

  tryHubFromError() {
    if (this.state.sessionId === 'hub') {
      window.location.reload();
      return;
    }
    window.location.assign(buildSessionUrl({ session: 'hub', menu: true }));
  }

  handleLoadingStall() {
    if (this.state.ready || this.state.crashed) return;
    const bridge = this.runtime.getState();
    const memoryMB = this.runtime.wasmMemoryMB();
    const playback = this.runtime.getPlaybackState?.();
    if (document.hidden) {
      this.recordLog('watchdog', `deferred while tab hidden (wasm ${memoryMB}MB)`);
      this.armWatchdog(300000);
      return;
    }
    if (playback && playback.playing === false && !this.state.stallResumed) {
      this.state.stallResumed = true;
      const resumed = this.runtime.resumePlayback?.();
      this.recordLog('watchdog', `player paused at ${memoryMB}MB; resume requested (${resumed})`);
      this.armWatchdog(60000);
      return;
    }
    this.recordLog('watchdog', `no ready signal after 300s (wasm ${memoryMB}MB, bridge ${JSON.stringify(bridge)}, playback ${JSON.stringify(playback)})`);
    this.showFatalError(
      new Error(
        'The runtime did not finish loading the original game files after five minutes. ' +
        'This can happen if the browser is low on memory or is using slow software graphics. ' +
        'Reload to try again, or open Diagnostics to inspect the runtime log.'
      ),
      'The runtime is taking too long to load'
    );
  }

  handleRuntimeCrash(message, detail = '') {
    if (this.state.crashed) return;
    clearTimeout(this.watchdogTimer);
    this.state.crashed = true;
    this.state.ready = false;
    const details = [
      detail ? `Detail: ${detail}` : '',
      `Session: ${this.state.sessionId} / ${SESSION_INFO[this.state.sessionId].swf}`,
      `WASM memory at crash: ${this.runtime.wasmMemoryMB()} MB`,
      `Elapsed: ${((Date.now() - this.startTime) / 1000).toFixed(1)}s`,
      `URL: ${window.location.href}`,
      '',
      '--- recent runtime log ---',
      ...this.runtimeLogBuffer.slice(-40),
    ].filter(Boolean).join('\n');
    this.recordLog('crash', message);
    this.runtime.destroy();
    this.shell.showError({
      title: 'The game runtime stopped unexpectedly',
      message: `${message}\n\nReload the game to try again. If this keeps happening in Completing the Mission, close other heavy tabs or try the hub session first.`,
      details,
    });
  }

  showFatalError(error, title = 'The game runtime could not start') {
    if (this.state.crashed) return;
    clearTimeout(this.watchdogTimer);
    this.state.crashed = true;
    this.state.ready = false;
    const message = String(error?.message || error || 'Unknown error');
    this.recordLog('fatal', message);
    const details = [
      error?.stack || '',
      `Session: ${this.state.sessionId} / ${SESSION_INFO[this.state.sessionId].swf}`,
      `WASM memory: ${this.runtime.wasmMemoryMB()} MB`,
      `URL: ${window.location.href}`,
      '',
      '--- recent runtime log ---',
      ...this.runtimeLogBuffer.slice(-40),
    ].filter(Boolean).join('\n');
    this.runtime.destroy();
    this.shell.showError({ title, message, details });
  }

  /* ---------- Fullscreen ---------- */

  async toggleFullscreen() {
    try {
      if (document.fullscreenElement) {
        await document.exitFullscreen();
      } else if (this.shell.els.app.requestFullscreen) {
        await this.shell.els.app.requestFullscreen();
      } else if (this.runtime.api?.requestFullscreen) {
        this.runtime.api.requestFullscreen();
      } else {
        this.shell.toast('Fullscreen is not available in this browser.', 'error');
      }
    } catch (err) {
      this.shell.toast('Fullscreen was blocked by the browser.', 'error');
      this.recordLog('fullscreen', String(err));
    }
  }
}

function normalizeDetail(detail) {
  if (detail == null) return '';
  if (typeof detail === 'string') return detail;
  if (detail.error) return String(detail.error);
  if (detail.message) return String(detail.message);
  try {
    return JSON.stringify(detail);
  } catch {
    return String(detail);
  }
}
