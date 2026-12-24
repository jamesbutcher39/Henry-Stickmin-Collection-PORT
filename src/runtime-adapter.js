/**
 * Thin adapter around Ruffle 0.8.0.
 *
 * Responsibilities:
 *  - load the pinned runtime and create exactly one player per page session;
 *  - install a <base> so sibling SWF requests (which Ruffle 0.8.0 resolves
 *    against the document base rather than the SWF URL) hit the right folder;
 *  - preflight required game assets for clear error messages;
 *  - bridge Ruffle's ExternalInterface callbacks to the shell.
 */

const RUFFLE_VERSION = '0.8.0';

export class RuntimeAdapter {
  constructor({ appBase, mount, log = () => {} }) {
    this.appBase = appBase;
    this.mount = mount;
    this.log = log;
    this.listeners = new Map();
    this.playerEl = null;
    this.api = null;
    this.session = null;
    this.muted = false;
    this.skipHubIntro = false;
    this.ready = false;
    this.eventsLog = [];
    this.assetObjectUrls = [];
    this.fetchMapKeys = [];
    this.chunkStats = { assets: 0, parts: 0, bytes: 0, ms: 0 };
    this.nativeFetch = window.__henryNativeFetch || window.fetch.bind(window);
    this.installFetchInterceptor();
    this.installWasmMemoryHook();
    this.installAudioContextHook();
  }

  installAudioContextHook() {
    if (window.__henryAudioHooked) return;
    window.__henryAudioHooked = true;
    window.__henryAudioContexts = [];
    for (const name of ['AudioContext', 'webkitAudioContext']) {
      const Original = window[name];
      if (typeof Original !== 'function') continue;
      try {
        window[name] = new Proxy(Original, {
          construct(target, args, newTarget) {
            const ctx = Reflect.construct(target, args, newTarget);
            try {
              window.__henryAudioContexts.push(ctx);
            } catch {
              // ignore tracking failure
            }
            return ctx;
          },
        });
      } catch {
        // Leave the original constructor in place if it cannot be wrapped.
      }
    }
  }

  unlockAudio() {
    let resumed = 0;
    for (const ctx of window.__henryAudioContexts || []) {
      if (ctx && ctx.state === 'suspended' && typeof ctx.resume === 'function') {
        try {
          const result = ctx.resume();
          if (result && typeof result.catch === 'function') result.catch(() => {});
          resumed += 1;
        } catch {
          // Browser will retry on a later gesture.
        }
      }
    }
    return resumed;
  }

  getPlaybackState() {
    const contexts = window.__henryAudioContexts || [];
    const last = contexts.length ? contexts[contexts.length - 1] : null;
    let playing = null;
    try {
      if (this.api && typeof this.api.isPlaying === 'boolean') {
        playing = this.api.isPlaying;
      }
    } catch {
      playing = null;
    }
    return {
      playing,
      audioState: last ? last.state : 'none',
      audioContexts: contexts.length,
      visibility: document.visibilityState,
    };
  }

  resumePlayback() {
    if (!this.api) return false;
    try {
      if (this.api.isPlaying === true) return true;
      if (typeof this.api.resume === 'function') this.api.resume();
      else if (typeof this.api.play === 'function') this.api.play();
      return this.api.isPlaying === true;
    } catch (err) {
      this.log('warn', { message: 'Could not resume Ruffle playback', error: String(err) });
      return false;
    }
  }

  installFetchInterceptor() {
    if (window.__henryNativeFetch) return;
    // Ruffle fetches the main SWF and sibling Loader SWFs through window.fetch.
    // Keep the logical URL as the movie URL, but serve the reconstructed Blob
    // for any large asset that was split into chunks under public/chunks/.
    window.__henryNativeFetch = window.fetch.bind(window);
    window.__henryChunkFetchMap = new Map();
    window.fetch = function henryChunkAwareFetch(input, init) {
      try {
        const raw = typeof input === 'string'
          ? input
          : (input && typeof input.url === 'string' ? input.url : null);
        if (raw) {
          const abs = new URL(raw, document.baseURI).href;
          const map = window.__henryChunkFetchMap;
          const mapped = map.get(abs) || map.get(abs.split('?')[0]);
          if (mapped) {
            // Serve the rebuilt Blob, but wrap the response so Ruffle sees the
            // original logical SWF URL as response.url. Ruffle 0.8.0 uses that
            // URL as the movie URL (important for SharedObject save storage and
            // relative Loader references); a blob: URL would lose the hostname.
            return window.__henryNativeFetch(mapped, init).then((response) => {
              if (!response || !response.ok) return response;
              try {
                const wrapped = new Response(response.body, {
                  status: response.status,
                  statusText: response.statusText,
                  headers: response.headers,
                });
                Object.defineProperty(wrapped, 'url', { value: abs });
                return wrapped;
              } catch {
                return response;
              }
            });
          }
        }
      } catch {
        // fall through to the native request
      }
      return window.__henryNativeFetch(input, init);
    };
  }

  on(type, handler) {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set());
    this.listeners.get(type).add(handler);
    return () => this.listeners.get(type)?.delete(handler);
  }

  emit(type, detail = {}) {
    const entry = { type, t: Date.now(), ...detail };
    this.eventsLog.push(entry);
    if (this.eventsLog.length > 120) this.eventsLog.shift();
    this.log(type, detail);
    for (const handler of this.listeners.get(type) || []) {
      try {
        handler(detail);
      } catch (err) {
        console.error('[runtime listener]', err);
      }
    }
  }

  installWasmMemoryHook() {
    if (window.__henryWasmHooked) return;
    window.__henryWasmHooked = true;
    const hook = (name) => {
      const original = WebAssembly[name];
      if (typeof original !== 'function') return;
      WebAssembly[name] = function patchedWasm(...args) {
        const result = original.apply(this, args);
        return Promise.resolve(result).then((res) => {
          const instance = res && res.instance ? res.instance : res;
          if (instance?.exports?.memory) window.__henryWasmMemory = instance.exports.memory;
          else if (res?.memory) window.__henryWasmMemory = res.memory;
          return res;
        });
      };
    };
    hook('instantiate');
    hook('instantiateStreaming');
  }

  wasmMemoryMB() {
    const bytes = window.__henryWasmMemory?.buffer?.byteLength || 0;
    return Math.round(bytes / (1024 * 1024));
  }

  async waitForRuffle(timeoutMs = 15000) {
    const start = performance.now();
    while (typeof window.RufflePlayer?.newest !== 'function') {
      if (performance.now() - start > timeoutMs) {
        throw new Error('Ruffle runtime did not load. Check that runtime/ruffle/0.8.0/ruffle.js is being served.');
      }
      await new Promise((resolve) => setTimeout(resolve, 60));
    }
  }

  installBase(baseFolder) {
    const old = document.querySelector('base[data-henry-session]');
    if (old) old.remove();
    const base = document.createElement('base');
    base.dataset.henrySession = this.session?.id || 'session';
    base.href = new URL(baseFolder, this.appBase).href;
    document.head.prepend(base);
    this.baseEl = base;
  }

  async loadChunkManifest() {
    const manifestUrl = new URL('chunks/manifest.json', this.appBase).href;
    let response;
    try {
      response = await this.nativeFetch(manifestUrl, { cache: 'no-store' });
    } catch (err) {
      throw new Error(`Could not reach chunks/manifest.json. Serve the public folder over HTTP (any plain static server works). (${err.message})`);
    }
    if (!response.ok) {
      throw new Error(`Missing chunks/manifest.json (HTTP ${response.status}). Run tools/build_shim.py before serving the port.`);
    }
    const manifest = await response.json();
    if (!manifest || !manifest.files || !Number(manifest.chunkSize)) {
      throw new Error('chunks/manifest.json is malformed. Run tools/build_shim.py to regenerate the chunks.');
    }
    return manifest;
  }

  async prepareSessionAssets(sessionInfo, manifest) {
    const chunked = sessionInfo.assets
      .map((asset) => ({ asset, entry: manifest.files[asset] }))
      .filter(({ entry }) => entry && Array.isArray(entry.parts) && entry.parts.length > 0);
    const totalBytes = chunked.reduce((sum, { entry }) => sum + Number(entry.size || 0), 0);
    const rebuilt = [];
    const started = performance.now();
    if (!chunked.length) {
      this.chunkStats = { assets: 0, parts: 0, bytes: 0, ms: 0 };
      this.emit('chunksReady', { assets: rebuilt, totalBytes: 0, ms: 0 });
      return;
    }
    let loadedBytes = 0;
    for (const { asset, entry } of chunked) {
      const parts = entry.parts;
      const blobs = [];
      const assetStarted = performance.now();
      for (let index = 0; index < parts.length; index += 1) {
        const part = parts[index];
        this.emit('chunkProgress', {
          asset,
          partNumber: index + 1,
          partCount: parts.length,
          loadedBytes,
          totalBytes,
          percent: totalBytes > 0 ? (loadedBytes / totalBytes) * 100 : 0,
        });
        const partUrl = new URL(part.path, this.appBase).href;
        let response;
        try {
          response = await this.nativeFetch(partUrl, { cache: 'no-store' });
        } catch (err) {
          throw new Error(`Could not download ${part.path} for ${asset}: ${err.message}`);
        }
        if (!response.ok) {
          throw new Error(`Missing chunk ${part.path} for ${asset} (HTTP ${response.status}). Run tools/build_shim.py to rebuild the chunk set.`);
        }
        const blob = await response.blob();
        if (Number(part.size) && blob.size !== Number(part.size)) {
          throw new Error(`Chunk size mismatch for ${part.path}: expected ${part.size} bytes, received ${blob.size}.`);
        }
        blobs.push(blob);
        loadedBytes += blob.size;
        this.emit('chunkProgress', {
          asset,
          partNumber: index + 1,
          partCount: parts.length,
          loadedBytes,
          totalBytes,
          percent: totalBytes > 0 ? (loadedBytes / totalBytes) * 100 : 0,
        });
      }
      const blob = new Blob(blobs, { type: 'application/x-shockwave-flash' });
      if (blob.size !== Number(entry.size)) {
        throw new Error(`Rebuilt ${asset} has ${blob.size} bytes, expected ${entry.size}. One or more chunks are missing.`);
      }
      const objectUrl = URL.createObjectURL(blob);
      this.assetObjectUrls.push(objectUrl);
      const logicalUrl = new URL(asset, this.appBase).href;
      window.__henryChunkFetchMap.set(logicalUrl, objectUrl);
      this.fetchMapKeys.push(logicalUrl);
      rebuilt.push({ asset, size: blob.size, parts: parts.length, ms: Math.round(performance.now() - assetStarted) });
      this.emit('assetRebuilt', { asset, size: blob.size, parts: parts.length, ms: Math.round(performance.now() - assetStarted) });
    }
    const totalMs = Math.round(performance.now() - started);
    this.chunkStats = {
      assets: rebuilt.length,
      parts: rebuilt.reduce((count, item) => count + item.parts, 0),
      bytes: totalBytes,
      ms: totalMs,
    };
    this.emit('chunksReady', {
      assets: rebuilt,
      totalBytes,
      ms: totalMs,
    });
  }

  getChunkStats() {
    return { ...this.chunkStats };
  }

  async preflightAssets(assets, manifest) {
    const results = [];
    for (const asset of assets) {
      const url = new URL(asset, this.appBase).href;
      const chunkEntry = manifest?.files?.[asset];
      if (chunkEntry && Array.isArray(chunkEntry.parts) && chunkEntry.parts.length) {
        results.push({
          asset,
          url,
          size: Number(chunkEntry.size) || null,
          chunked: true,
          parts: chunkEntry.parts.length,
        });
        continue;
      }
      let response;
      try {
        response = await this.nativeFetch(url, { method: 'HEAD', cache: 'no-store' });
        if (response.status === 405 || response.status === 501) {
          response = await this.nativeFetch(url, { method: 'GET', cache: 'no-store' });
        }
      } catch (err) {
        throw new Error(`Could not reach ${asset}. Make sure the web port is served over HTTP from this folder. (${err.message})`);
      }
      if (!response.ok) {
        throw new Error(`Missing runtime asset: ${asset} (HTTP ${response.status}). Run tools/build_shim.py before serving the port.`);
      }
      const sizeHeader = response.headers.get('content-length');
      results.push({ asset, url, size: sizeHeader ? Number(sizeHeader) : null });
    }
    return results;
  }

  installBridge() {
    const call = (type, detail) => this.emit(type, detail);
    window.HenryBridge = {
      shouldSkipHubIntro: () => Boolean(this.skipHubIntro),
      onIntroShown: () => call('introShown'),
      onHubReady: () => call('hubReady'),
      onHubDepsReady: () => call('hubDepsReady'),
      onFtcLoading: () => call('ftcLoading'),
      onCtMReady: () => call('ctmReady'),
      onRequestCtMSession: () => call('requestCtM'),
      onRequestHubSession: (game, skip) => call('requestHubSession', { game: game || null, skip: Boolean(skip) }),
      onGameLaunched: (id) => call('gameLaunched', { id }),
      onMenuOpened: () => call('menuOpened'),
      onCtMRestarted: () => call('ctmRestarted'),
      onSaveChanged: (name) => call('saveChanged', { name }),
    };
  }

  async start(sessionInfo) {
    this.destroy();
    this.session = sessionInfo;
    this.ready = false;
    this.emit('boot', { session: sessionInfo.id, ruffle: RUFFLE_VERSION });
    const manifest = await this.loadChunkManifest();
    await this.prepareSessionAssets(sessionInfo, manifest);
    await this.waitForRuffle();

    this.installBase(sessionInfo.base);
    const assets = await this.preflightAssets(sessionInfo.assets, manifest);
    this.emit('assetsChecked', { assets });

    const ruffle = window.RufflePlayer.newest();
    const player = ruffle.createPlayer();
    player.className = 'henry-ruffle-player';
    player.setAttribute('aria-label', 'Henry Stickmin game stage');
    this.playerEl = player;
    this.mount.replaceChildren(player);
    this.api = player.ruffle();

    this.installBridge();

    try {
      this.api.addEventListener?.('loadedmetadata', () => {
        this.emit('loadedmetadata');
        if (this.api && this.api.isPlaying === false) this.resumePlayback();
      });
      this.api.addEventListener?.('loadeddata', () => this.emit('loadeddata'));
      this.api.addEventListener?.('loaderror', (event) => this.emit('loaderror', { detail: safeEventDetail(event) }));
      this.api.addEventListener?.('error', (event) => this.emit('loaderror', { detail: safeEventDetail(event) }));
      this.api.addEventListener?.('panic', (event) => this.emit('panic', { detail: safeEventDetail(event) }));
    } catch (err) {
      this.log('warn', { message: 'Could not attach all Ruffle listeners', error: String(err) });
    }

    this.applyVolume();
    const swfUrl = new URL(sessionInfo.swf, this.appBase).href;
    const loadStart = performance.now();
    this.emit('loadStart', { url: swfUrl });
    try {
      await this.api.load(swfUrl);
      this.emit('loadResolved', { ms: Math.round(performance.now() - loadStart) });
      // Start playback explicitly even when the browser blocks audio until a
      // user gesture. With autoplay "on" Ruffle normally does this itself, but
      // resuming here keeps the movie running if the player paused on setup.
      const playing = this.resumePlayback();
      this.log('info', { message: 'Ruffle playback requested after load', playing, state: this.getPlaybackState() });
    } catch (err) {
      this.emit('loadRejected', { error: String(err?.message || err) });
      throw new Error(`Ruffle could not load ${sessionInfo.swf}: ${err?.message || err}`);
    }
  }

  markReady(sessionId) {
    this.ready = true;
    this.emit('ready', { session: sessionId });
  }

  call(name, ...args) {
    try {
      if (!this.api || typeof this.api.callExternalInterface !== 'function') return undefined;
      return this.api.callExternalInterface(name, ...args);
    } catch (err) {
      this.log('warn', { message: `ExternalInterface ${name} failed`, error: String(err) });
      return undefined;
    }
  }

  getState() {
    const raw = this.call('henryGetState');
    if (typeof raw !== 'string' || !raw) return null;
    try {
      return JSON.parse(raw);
    } catch {
      return null;
    }
  }

  getMenuState() {
    const raw = this.call('henryGetMenuState');
    if (typeof raw !== 'string' || !raw) return null;
    try {
      return JSON.parse(raw);
    } catch {
      return null;
    }
  }

  listSaves() {
    const raw = this.call('henryListSaves');
    if (typeof raw !== 'string' || !raw) return null;
    try {
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed : null;
    } catch {
      return null;
    }
  }

  launchGame(id, skip = false) {
    const result = this.call('henryLaunchGame', id, Boolean(skip));
    this.emit('launchRequested', { id, skip: Boolean(skip), result });
    return result;
  }

  returnToMenu() {
    return this.call('henryReturnToMenu');
  }

  restartCtM() {
    return this.call('henryRestartCtM');
  }

  applyVolume() {
    if (!this.api) return;
    try {
      this.api.volume = this.muted ? 0 : 1;
    } catch {
      // Ruffle may not expose volume until a movie is loaded; retry on metadata.
    }
  }

  setMuted(muted) {
    this.muted = Boolean(muted);
    this.applyVolume();
  }

  playerFullscreen() {
    try {
      if (this.api?.isFullscreen) this.api.exitFullscreen();
      else this.api?.requestFullscreen();
    } catch {
      // handled by browser UI when unavailable
    }
  }

  destroy() {
    if (this.playerEl) {
      try {
        this.playerEl.remove();
      } catch {
        // ignore
      }
    }
    this.playerEl = null;
    this.api = null;
    this.ready = false;
    this.chunkStats = { assets: 0, parts: 0, bytes: 0, ms: 0 };
    for (const key of this.fetchMapKeys || []) {
      window.__henryChunkFetchMap?.delete(key);
    }
    this.fetchMapKeys = [];
    for (const url of this.assetObjectUrls || []) {
      try {
        URL.revokeObjectURL(url);
      } catch {
        // ignore
      }
    }
    this.assetObjectUrls = [];
    if (this.baseEl) {
      this.baseEl.remove();
      this.baseEl = null;
    }
  }
}

function safeEventDetail(event) {
  if (!event) return '';
  if (typeof event === 'string') return event;
  if (event.error) return String(event.error?.message || event.error);
  if (event.message) return String(event.message);
  try {
    return JSON.stringify(event);
  } catch {
    return String(event);
  }
}
