/**
 * Browser-side save management for the shim's root SharedObject.
 *
 * The SWFs themselves own the real save data: deflated UTF records written
 * through FileStream and persisted by SaveStore into SharedObject
 * "henryStickminSaves_v1". This module never decodes or rewrites those files;
 * it snapshots the browser storage entry, restores it for the current origin,
 * and reports which original save files exist via the AS3 bridge.
 */

export const SAVE_STORE_NAME = 'henryStickminSaves_v1';
export const SAVE_SNAPSHOT_FORMAT = 'henry-stickmin-web-saves';
export const SAVE_LOG_KEY = 'henryStickminWeb.saveLog.v1';

const KNOWN_SAVE_FILES = [
  'main.sav',
  'btb.sav',
  'etp.sav',
  'std.sav',
  'ita.sav',
  'ftc.sav',
  'ctm.sav',
  'bios.sav',
  'ach.sav',
  'settings.txt',
];

export function formatBytes(bytes) {
  if (bytes == null || Number.isNaN(bytes)) return '-';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10240 ? 1 : 0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function formatWhen(ts) {
  if (!ts) return '';
  try {
    const date = new Date(ts);
    return date.toLocaleString(undefined, {
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    });
  } catch {
    return '';
  }
}

export class SaveManager {
  constructor({ onChange = () => {}, onToast = () => {}, onReloadRequested = () => {}, runtime = null } = {}) {
    this.onChange = onChange;
    this.onToast = onToast;
    this.onReloadRequested = onReloadRequested;
    this.runtime = runtime;
    this._saveChangedTimer = null;
  }

  setRuntime(runtime) {
    this.runtime = runtime;
  }

  /** Ruffle maps SharedObject.getLocal(name, "/") to "<hostname>//<name>". */
  getCurrentStoreKey() {
    return `${window.location.hostname}//${SAVE_STORE_NAME}`;
  }

  matchingStoreKeys() {
    const keys = [];
    for (let i = 0; i < localStorage.length; i += 1) {
      const key = localStorage.key(i);
      if (key && key !== SAVE_LOG_KEY && key.includes(SAVE_STORE_NAME)) {
        keys.push(key);
      }
    }
    return keys;
  }

  getActiveStoreKey() {
    const current = this.getCurrentStoreKey();
    const keys = this.matchingStoreKeys();
    if (keys.includes(current)) return current;
    return keys[0] || current;
  }

  readStoreValue() {
    const keys = this.matchingStoreKeys();
    const current = this.getCurrentStoreKey();
    if (localStorage.getItem(current) != null) return localStorage.getItem(current);
    for (const key of keys) {
      const value = localStorage.getItem(key);
      if (value != null) return value;
    }
    return null;
  }

  storageBytes() {
    const value = this.readStoreValue();
    if (!value) return 0;
    // localStorage holds base64 text; report approximate decoded byte length.
    return Math.floor((value.replace(/=+$/, '').length * 3) / 4);
  }

  hasSaves() {
    const value = this.readStoreValue();
    return Boolean(value && value.length > 4);
  }

  readLog() {
    try {
      const raw = localStorage.getItem(SAVE_LOG_KEY);
      if (!raw) return { files: {} };
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed.files === 'object' && parsed.files) return parsed;
    } catch {
      // ignore malformed UI log
    }
    return { files: {} };
  }

  writeLog(log) {
    try {
      localStorage.setItem(SAVE_LOG_KEY, JSON.stringify(log));
    } catch {
      // storage may be full or disabled; save data itself is still handled by Ruffle
    }
  }

  saveChanged(name) {
    if (!name || name.startsWith('__')) return;
    const log = this.readLog();
    log.files[name] = Date.now();
    log.updated = Date.now();
    this.writeLog(log);
    this.onChange();
    // The shared object flush happens right before this notification; re-read
    // shortly afterwards so size totals reflect the new localStorage value.
    clearTimeout(this._saveChangedTimer);
    this._saveChangedTimer = setTimeout(() => this.onChange(), 180);
  }

  async listFiles() {
    const log = this.readLog().files || {};
    const sizes = new Map();
    let bridged = null;
    if (this.runtime) {
      bridged = this.runtime.listSaves();
    }
    if (Array.isArray(bridged)) {
      for (const entry of bridged) {
        if (entry && typeof entry.name === 'string') {
          sizes.set(entry.name, Number(entry.size) || 0);
        }
      }
    }
    const names = new Set([...Object.keys(log), ...sizes.keys()]);
    if (!this.hasSaves()) names.clear();
    const known = KNOWN_SAVE_FILES.filter((name) => names.has(name));
    const extra = [...names].filter((name) => !KNOWN_SAVE_FILES.includes(name)).sort();
    const ordered = [...known, ...extra];
    if (ordered.length === 0) {
      // Fresh profile: still show the original save files as not created yet.
      return KNOWN_SAVE_FILES.map((name) => ({ name, present: false, size: null, when: null }));
    }
    return KNOWN_SAVE_FILES.map((name) => ({
      name,
      present: names.has(name),
      size: sizes.get(name) ?? null,
      when: log[name] ?? null,
    }));
  }

  getSummary(files = []) {
    const present = files.filter((f) => f.present);
    const log = this.readLog();
    const timestamps = present.map((f) => f.when).filter(Boolean);
    const updated = timestamps.length ? Math.max(...timestamps) : log.updated || null;
    return {
      filesCount: present.length,
      storedSize: this.storageBytes(),
      updated,
      hasSaves: this.hasSaves(),
    };
  }

  buildSnapshot() {
    const storeKey = this.getActiveStoreKey();
    const value = this.readStoreValue();
    return {
      format: SAVE_SNAPSHOT_FORMAT,
      version: 1,
      exportedAt: new Date().toISOString(),
      origin: window.location.origin,
      sharedObjectName: SAVE_STORE_NAME,
      sharedObjectKey: storeKey,
      sharedObjectValue: value ?? '',
      uiLog: this.readLog(),
    };
  }

  exportSaves() {
    if (!this.hasSaves() && Object.keys(this.readLog().files || {}).length === 0) {
      this.onToast('Nothing to export yet. Play a case first.');
      return;
    }
    const snapshot = this.buildSnapshot();
    const blob = new Blob([JSON.stringify(snapshot, null, 2)], { type: 'application/json' });
    const stamp = new Date().toISOString().replace(/[:T]/g, '-').slice(0, 16);
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `henry-stickmin-saves-${stamp}.json`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 2000);
    this.onToast(`Exported ${snapshot.sharedObjectValue ? 'browser saves' : 'empty save log'}.`, 'ok');
  }

  async importFromText(text) {
    let data;
    try {
      data = JSON.parse(text);
    } catch {
      throw new Error('That file is not valid JSON.');
    }
    if (!data || typeof data !== 'object') {
      throw new Error('That file is not a Henry Stickmin save snapshot.');
    }
    let value = null;
    if (data.format === SAVE_SNAPSHOT_FORMAT && typeof data.sharedObjectValue === 'string') {
      value = data.sharedObjectValue;
    } else if (data.entries && typeof data.entries === 'object') {
      // Accept a raw localStorage-style snapshot exported from an earlier build.
      const key = Object.keys(data.entries).find((k) => k.includes(SAVE_STORE_NAME));
      if (key && typeof data.entries[key] === 'string') value = data.entries[key];
    }
    if (value == null) {
      throw new Error('This file does not contain Henry Stickmin browser saves.');
    }
    for (const key of this.matchingStoreKeys()) {
      localStorage.removeItem(key);
    }
    if (value.length > 0) {
      localStorage.setItem(this.getCurrentStoreKey(), value);
    }
    if (data.uiLog && typeof data.uiLog === 'object' && data.uiLog.files) {
      this.writeLog({ files: data.uiLog.files, updated: Date.now() });
    }
    this.onToast('Saves imported. Reloading the original runtime…', 'ok');
    this.onReloadRequested();
  }

  async importFromFile(file) {
    if (!file) return;
    if (file.size > 5 * 1024 * 1024) {
      throw new Error('That snapshot is larger than 5 MB and does not look like a save export.');
    }
    const text = await file.text();
    await this.importFromText(text);
  }

  resetSaves() {
    for (const key of this.matchingStoreKeys()) {
      localStorage.removeItem(key);
    }
    localStorage.removeItem(SAVE_LOG_KEY);
    this.onToast('Browser saves cleared. Reloading the original runtime…', 'ok');
    this.onReloadRequested();
  }
}
