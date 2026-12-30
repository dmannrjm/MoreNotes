// More Notes frontend source (Starlight). scripts/generate.mjs wraps this into frontend/index.tsx, which provides the
// `React` and `API` names. Plain JavaScript on purpose (no JSX), so it ports and tests the same everywhere.
const PLUGIN = 'MoreNotes';
const VERSION = '3.9.0';
const SHOW_DIAGNOSTICS = false; // @build:diagnostics
const h = React.createElement;

// ---------------------------------------------------------------------------
// Backend access + note store
// ---------------------------------------------------------------------------
function parseResult(r) {
  if (typeof r === 'string') {
    try { return JSON.parse(r); } catch (e) { return { ok: false, error: 'bad_json' }; }
  }
  return r && typeof r === 'object' ? r : { ok: false, error: 'empty_reply' };
}

// Everything sent to the Lua backend is ONE plain string (a JSON document): native conversion of boolean/number
// arguments crashed it. Callers pass either a plain object or { json: '<already packed>' }.
function packArgs(args) {
  const keys = Object.keys(args || {});
  if (!keys.length) return '';
  if (keys.length === 1 && keys[0] === 'json' && typeof args.json === 'string') return args.json;
  return JSON.stringify(args);
}

// NOTE: never call this `backend`: that name is Steam's own object (the Starlight bridge), and shadowing it breaks every
// call. Each call is also written out literally (`backend.get_all()`), because the Starlight compiler treats literal
// `backend.<fn>(...)` calls specially: `backend[fn]` would not work.
async function callBackend(fn, args) {
  try {
    const request = packArgs(args);
    let reply;
    switch (fn) {
      case 'get_all': reply = await backend.get_all(); break;
      case 'get_settings': reply = await backend.get_settings(); break;
      case 'set_settings': reply = await backend.set_settings(request); break;
      case 'set_note': reply = await backend.set_note(request); break;
      case 'delete_note': reply = await backend.delete_note(request); break;
      case 'get_info': reply = await backend.get_info(); break;
      case 'web_report': reply = await backend.web_report(request); break; // only for the page bridge: the webview script calls it itself
      case 'backup_info': reply = await backend.backup_info(); break;
      case 'backup_now': reply = await backend.backup_now(); break;
      case 'restore_backup': reply = await backend.restore_backup(request); break;
      default: return { ok: false, error: 'unknown_function', detail: String(fn) };
    }
    return parseResult(reply);
  } catch (e) {
    return { ok: false, error: 'backend_unreachable', detail: String((e && e.message) || e) };
  }
}

const MAX_NOTE = 4000; // characters; the backend enforces the same limit
const cpLen = s => Array.from(String(s || '')).length; // code points, so an emoji counts once like the backend counts it
const clampNote = s => { const a = Array.from(String(s || '')); return a.length > MAX_NOTE ? a.slice(0, MAX_NOTE).join('') : String(s || ''); };

const DEFAULT_SETTINGS = { pill: true, facing: 'right', vertical: 50, shape: 'pill', size: 'medium', color: '#1a9fff', inline: false, backup: true, backupdir: '', backupfile: '', snapdir: '', iconcolor: 'auto', libtab: false, libdock: true, pagebridge: true };
const ENUM_VALUES = { facing: ['left', 'right', 'top', 'bottom', 'topleft', 'topright', 'bottomleft', 'bottomright', 'addressbar'], shape: ['pill', 'circle', 'square', 'tab'], size: ['small', 'medium', 'large'], iconcolor: ['auto', 'light', 'dark'] };

function mergeSettings(base, incoming) {
  const out = { ...base };
  if (!incoming || typeof incoming !== 'object') return out;
  if (typeof incoming.pill === 'boolean') out.pill = incoming.pill;
  if (typeof incoming.inline === 'boolean') out.inline = incoming.inline;
  if (typeof incoming.backup === 'boolean') out.backup = incoming.backup;
  if (typeof incoming.libtab === 'boolean') out.libtab = incoming.libtab;
  if (typeof incoming.pagebridge === 'boolean') out.pagebridge = incoming.pagebridge;
  if (typeof incoming.libdock === 'boolean') out.libdock = incoming.libdock;
  if (typeof incoming.backupdir === 'string') out.backupdir = incoming.backupdir.slice(0, 240);
  if (typeof incoming.backupfile === 'string') out.backupfile = incoming.backupfile.slice(0, 240);
  if (typeof incoming.snapdir === 'string') out.snapdir = incoming.snapdir.slice(0, 240);
  for (const k of Object.keys(ENUM_VALUES)) if (ENUM_VALUES[k].includes(incoming[k])) out[k] = incoming[k];
  if (incoming.facing === undefined && (incoming.side === 'left' || incoming.side === 'right')) out.facing = incoming.side; // older versions
  const v = Number(incoming.vertical);
  if (Number.isFinite(v)) out.vertical = Math.max(0, Math.min(100, Math.round(v)));
  if (typeof incoming.color === 'string' && /^#[0-9a-fA-F]{6}$/.test(incoming.color)) out.color = incoming.color.toLowerCase();
  return out;
}

const store = {
  notes: {},
  settings: { ...DEFAULT_SETTINGS },
  settingsError: '',
  settingsTimer: 0,
  backupInfo: null,
  backupMsg: '',
  status: 'idle', // idle | loading | ready | error
  error: null,
  listeners: new Set(),
  emit() { this.listeners.forEach(fn => { try { fn(); } catch (e) { /* listener failed */ } }); },
  subscribe(fn) { this.listeners.add(fn); return () => this.listeners.delete(fn); },
  async load() {
    this.status = 'loading'; this.error = null; this.emit();
    const r = await callBackend('get_all');
    if (r.ok && r.notes && typeof r.notes === 'object') {
      this.notes = Array.isArray(r.notes) ? {} : r.notes; this.settings = mergeSettings(DEFAULT_SETTINGS, r.settings); this.status = 'ready';
    } else {
      this.status = 'error'; this.error = { code: r.error || 'unknown', detail: r.detail || '' };
    }
    this.emit();
  },
  get(key) { return this.notes[key]; },
  async refreshBackup() {
    const r = await callBackend('backup_info');
    if (r.ok) { this.backupInfo = r; this.emit(); }
  },
  // One input for the second copy: a path ending in .json is the file itself, anything else is a folder.
  async setBackupPath(value) {
    const want = String(value || '').trim();
    const isFile = /\.json$/i.test(want);
    const payload = want === '' ? { backupfile: '', backupdir: '' } : (isFile ? { backupfile: want, backupdir: '' } : { backupfile: '', backupdir: want });
    const r = await callBackend('set_settings', { json: JSON.stringify(payload) });
    if (!r.ok) this.backupMsg = `Could not save the path: ${r.error || 'failed'}`;
    else {
      this.settings = mergeSettings(this.settings, r.settings);
      const wanted = want.replace(/\\/g, '/').replace(/\/+$/, '');
      const got = isFile ? this.settings.backupfile : this.settings.backupdir;
      this.backupMsg = (want === '' || got === wanted) ? '' : 'That path was not accepted. Use a full folder path, or a full file path ending in .json, such as C:\\Users\\you\\Documents\\MoreNotes\\MoreNotes_notes.json, with only letters, numbers, spaces and - _ . ( ) : / \\ ~ , characters.';
    }
    await this.refreshBackup();
    this.emit();
  },
  async setSnapDir(dir) {
    const want = String(dir || '').trim();
    const r = await callBackend('set_settings', { json: JSON.stringify({ snapdir: want }) });
    if (!r.ok) this.backupMsg = `Could not save the backup folder: ${r.error || 'failed'}`;
    else {
      this.settings = mergeSettings(this.settings, r.settings);
      const wanted = want.replace(/\\/g, '/').replace(/\/+$/, '');
      this.backupMsg = (want === '' || this.settings.snapdir === wanted) ? '' : 'That backup folder was not accepted. Use a full folder path, such as C:\\Users\\you\\Documents\\MoreNotes\\Backups, with only letters, numbers, spaces and - _ . ( ) : / \\ ~ , characters.';
    }
    await this.refreshBackup();
    this.emit();
  },
  async backupNow() {
    const r = await callBackend('backup_now');
    this.backupInfo = r.error === 'backend_unreachable' ? this.backupInfo : r;
    this.backupMsg = r.ok ? 'Copy saved.' : `Copy failed: ${r.error || 'unknown error'}`;
    this.emit();
  },
  async restoreBackup(which) {
    const r = await callBackend('restore_backup', { which });
    if (r.ok) { await this.load(); this.backupMsg = `Restored ${r.count} notes.`; }
    else this.backupMsg = r.error === 'no_previous' ? 'No backup from an earlier day was found.' : r.error === 'no_backup' ? 'No backup copy was found.' : `Restore failed: ${r.error || 'unknown error'}`;
    await this.refreshBackup();
    this.emit();
  },
  // Applies a change locally right away and writes it after a short pause (the slider fires continuously).
  saveSettings(patch) {
    this.settings = mergeSettings(this.settings, patch);
    this.settingsError = '';
    this.emit();
    clearTimeout(this.settingsTimer);
    this.settingsTimer = setTimeout(async () => {
      const r = await callBackend('set_settings', { json: JSON.stringify(this.settings) });
      if (r.ok) this.settings = mergeSettings(this.settings, r.settings);
      else this.settingsError = `${r.error || 'failed'}${r.detail ? ': ' + r.detail : ''}`;
      this.emit();
    }, 350);
  },
  async save(key, text, label) {
    const r = await callBackend('set_note', { key, text, label: label || '' });
    if (r.ok) {
      const clean = String(text || '').trim();
      if (!clean) delete this.notes[key];
      else this.notes[key] = { text: clampNote(clean), label: label || (this.notes[key] && this.notes[key].label) || '', updated: Math.floor(Date.now() / 1000) };
      this.emit();
    }
    return r;
  },
  remove(key) { return this.save(key, '', ''); },
};

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
const comp = (name, fallbackTag) => API[name] || (props => h(fallbackTag || 'div', null, props && props.children));
const Field = comp('Field');
const ButtonItem = comp('ButtonItem');
const Toggle = comp('Toggle');
const Dropdown = comp('Dropdown');
const TextField = comp('TextField');
const Focusable = comp('Focusable');
const DialogButton = comp('DialogButton', 'button');
const DialogButtonPrimary = API.DialogButtonPrimary || DialogButton;
const ModalRoot = comp('ModalRoot');
const SliderField = comp('SliderField');

function action(props) {
  const { key, onClick, disabled } = props;
  let last = 0;
  const fire = event => {
    if (disabled) return;
    const now = Date.now();
    if (now - last < 400) return; // the row and the wrapper can both report one click
    last = now;
    if (onClick) onClick(event);
  };
  const row = h(ButtonItem, { ...props, key: undefined, onClick: fire });
  return h('div', { key, onClick: fire, style: { cursor: disabled ? 'default' : 'pointer' } }, row);
}

function useStore() {
  const [, setTick] = React.useState(0);
  React.useEffect(() => store.subscribe(() => setTick(t => t + 1)), []);
}

const KINDS = [
  { data: 0, kind: 'user', label: 'Person (SteamID64 or friend code)' },
  { data: 1, kind: 'app', label: 'Game (App ID)' },
  { data: 2, kind: 'page', label: 'Page (web address)' },
];
const NOTE_HOSTS = ['store.steampowered.com', 'steamcommunity.com'];
const EXCLUDED_PATHS = /^\/(login|join|checkout|cart|account|steamguard|twofactor)(\/|$)/i;

// Same normalisation as the web-page script, so a note written there and here is the same note.
function pagePathId(host, pathname) {
  let p = String(pathname || '/');
  if (p.length > 1) p = p.replace(/\/+$/, '');
  if (!p) p = '/';
  return (String(host).toLowerCase() + p).replace(/[^A-Za-z0-9_.\-\/~]/g, '_').slice(0, 100);
}
const STEAM_ID_BASE = 76561197960265728n;

function normaliseId(kind, raw) {
  const id = String(raw || '').trim();
  if (kind === 'page') {
    let u;
    try { u = new URL(/^https?:/i.test(id) ? id : 'https://' + id); } catch (e) { return null; }
    if (!NOTE_HOSTS.includes(u.hostname.toLowerCase()) || EXCLUDED_PATHS.test(u.pathname)) return null;
    return pagePathId(u.hostname, u.pathname);
  }
  if (!/^\d+$/.test(id)) return null;
  if (kind === 'app') return id.length <= 10 ? String(Number(id)) : null;
  if (id.length === 17 && id.startsWith('7656')) return id;
  if (id.length <= 10) { try { return String(BigInt(id) + STEAM_ID_BASE); } catch (e) { return null; } }
  return null;
}

function describeKey(key) {
  const i = key.indexOf(':');
  const kind = i > 0 ? key.slice(0, i) : '';
  const id = i > 0 ? key.slice(i + 1) : key;
  return { kind, id, kindLabel: kind === 'user' ? 'Person' : kind === 'app' ? 'Game' : kind === 'page' ? 'Page' : 'Note' };
}

// Shows "current / maximum" beneath a writing area; amber from 90%, red at the limit.
function NoteCounter(props) {
  const n = cpLen(props.text);
  const color = n >= MAX_NOTE ? 'var(--gpColor-Red, #e24c4c)' : n >= MAX_NOTE * 0.9 ? '#e8b24a' : undefined;
  return h('div', { style: { fontSize: 12, textAlign: 'right', opacity: color ? 1 : 0.7, color } }, `${n} / ${MAX_NOTE}`);
}

// ---------------------------------------------------------------------------
// Note editor (native Steam modal)
// ---------------------------------------------------------------------------
function NoteEditor(props) {
  const existing = store.get(props.noteKey);
  const [text, setText] = React.useState((existing && existing.text) || '');
  const [busy, setBusy] = React.useState(false);
  const [err, setErr] = React.useState('');
  const close = () => { if (props.closeModal) props.closeModal(); };

  const commit = async value => {
    setBusy(true); setErr('');
    const r = await store.save(props.noteKey, value, props.label);
    setBusy(false);
    if (r.ok) close(); else setErr(`${r.error || 'failed'}${r.detail ? ': ' + r.detail : ''}`);
  };

  const btn = (key, label, onClick, Cmp, disabled) =>
    h('div', { key, style: { flex: '1 1 120px' } },
      h(Cmp || DialogButton, { onClick, disabled: !!disabled || busy, style: { width: '100%' } }, label));

  return h(ModalRoot, { closeModal: close, onCancel: close, bAllowFullSize: true },
    h('div', { style: { padding: '16px', display: 'flex', flexDirection: 'column', gap: '12px', minWidth: '420px' } },
      h('div', { style: { fontSize: '18px', fontWeight: 600 } }, props.label || describeKey(props.noteKey).id),
      h(TextField, { value: text, placeholder: 'Write a note…', focusOnMount: true, bShowClearAction: true, onChange: e => setText(clampNote(e.target.value)) }),
      h(NoteCounter, { text }),
      err ? h('div', { style: { color: 'var(--gpColor-Red, #e24c4c)' } }, err) : null,
      h(Focusable, { style: { display: 'flex', flexWrap: 'wrap', gap: '8px' } },
        btn('save', 'Save', () => commit(text), DialogButtonPrimary),
        existing ? btn('delete', 'Delete', () => commit(''), DialogButton) : null,
        btn('cancel', 'Cancel', close, DialogButton))));
}

// The window the settings page is drawn in (captured from a ref); popups are opened over it.
let uiWindow = null;
const captureWindow = el => { try { if (el && el.ownerDocument && el.ownerDocument.defaultView) uiWindow = el.ownerDocument.defaultView; } catch (e) { /* ignore */ } };

// Windows a popup may be parented to, best first: the window the click came from, the settings window,
// the Library window, then none.
function parentWindows(event) {
  const out = [];
  try {
    const t = event && (event.currentTarget || event.target);
    const w = (event && event.view) || (t && t.ownerDocument && t.ownerDocument.defaultView);
    if (w) out.push(w);
  } catch (e) { /* ignore */ }
  if (uiWindow) out.push(uiWindow);
  try {
    const p = window.g_PopupManager && window.g_PopupManager.GetExistingPopup && window.g_PopupManager.GetExistingPopup('SP Desktop_uid0');
    if (p) { if (p.window) out.push(p.window); out.push(p); }
  } catch (e) { /* ignore */ }
  out.push(undefined);
  return out;
}

// Opens a native Steam popup; tries each parent window until one accepts. Returns false if none did.
function openPopup(element, options, event) {
  for (const parent of parentWindows(event)) {
    try { API.showModal(element, parent, options); return true; } catch (e) { console.warn(`[${PLUGIN}] showModal failed for one parent window`, e); }
  }
  return false;
}

function openEditor(noteKey, label, event) {
  return openPopup(h(NoteEditor, { noteKey, label: label || '' }), { strTitle: 'Note', popupWidth: 600, popupHeight: 420, bNeverPopOut: false }, event);
}

// ---------------------------------------------------------------------------
// The docked note tab (shared with the web-page script) and the address-bar button, drawn in the client's main window
// ---------------------------------------------------------------------------
/* @shared:dock */

// ---------------------------------------------------------------------------
// Steam's own class names
// ---------------------------------------------------------------------------
// Since Steam's December 2026 client update (an internal build-tool change) almost every class name in the client is
// minified: `ContentFrame` is now something like `XE0-5ReyAJc-`. Steam's CSS-module maps still pair each readable name with
// its minified one, so the name is looked up there at run time (and cached). The minified names seen in a Library DOM dump
// of that update are kept as a fallback (the URL-bar ones are inferred from the structure), and the readable name comes last
// for older Steam versions.
const STEAM_CLASS_SEEN = {
  ContentFrame: 'XE0-5ReyAJc-',
  LocalContentContainer: 'HlxcAb-IEBU-',
  LeftListSizableContainer: 'uht8-6ZJUF0-',
  LibraryWindowDivider: 'O6-bj2KvXcU-',
  MainPanel: 'OnJ8dHEJeWk-',
  URLBar: '_2qaCGzBcyVI-',
  URL: 'Sp7UnemH-R4-',
};
const classLookup = {};

function steamClassNames(name) {
  let entry = classLookup[name];
  if (!entry || (entry.value === null && Date.now() - entry.at > 30000)) {
    let value = null;
    try {
      const mod = API.findModuleByExport((v, n) => n === name && typeof v === 'string');
      if (mod && typeof mod[name] === 'string' && mod[name].trim()) value = mod[name].trim();
    } catch (e) { value = null; }
    entry = classLookup[name] = { value, at: Date.now() };
  }
  const out = [];
  if (entry.value) out.push(entry.value);
  if (STEAM_CLASS_SEEN[name] && !out.includes(STEAM_CLASS_SEEN[name])) out.push(STEAM_CLASS_SEEN[name]);
  out.push(name);
  return out;
}

function classSelector(doc, cls) {
  const esc = c => {
    try { const css = doc.defaultView && doc.defaultView.CSS; if (css && css.escape) return css.escape(c); } catch (e) { /* use the fallback */ }
    return c.replace(/^(\d)/, '\\3$1 ').replace(/[^\w\u00A0-\uFFFF-]/g, '\\$&');
  };
  return String(cls).split(/\s+/).filter(Boolean).map(c => '.' + esc(c)).join('');
}

// Finds an element of Steam's UI by its readable class name, whatever the class is called in this Steam version.
function steamEl(doc, name, root) {
  const from = root || doc;
  for (const cls of steamClassNames(name)) {
    try {
      const el = from.querySelector(classSelector(doc, cls));
      if (el) return el;
    } catch (e) { /* a class this document cannot select: try the next */ }
  }
  return null;
}

// ---------------------------------------------------------------------------
// Page bridge: store, community and profile pages
// ---------------------------------------------------------------------------
// Millennium is supposed to load webview/preload.ts into those pages itself. When it does not (nothing is attached on the
// page), this puts the same script there from the plugin's frontend through the Chrome DevTools Protocol, and answers the
// script's backend requests: the page queues them, and this collects them, calls the backend and hands the answers back.
// The script is PAGE_SCRIPT (generated from src/webview.js). It marks the page (data-more-notes) and guards against running
// twice, so the page bridge and Millennium's own loader can never both run it.
const PAGE_URL = /^https:\/\/(store\.steampowered\.com|steamcommunity\.com)\//;
const BRIDGE_FUNCTIONS = { get_all: true, get_settings: true, set_note: true, web_report: true };
const PROBE = "(document.documentElement && document.documentElement.getAttribute('data-more-notes')) || ''";

function unwrapCdp(r) {
  let v = r;
  if (typeof v === 'string') { try { v = JSON.parse(v); } catch (e) { return {}; } }
  if (v && typeof v === 'object' && 'id' in v && v.result && typeof v.result === 'object') v = v.result;
  return v && typeof v === 'object' ? v : {};
}

const pageBridge = {
  started: false,
  timer: 0,
  busy: false,
  ticks: 0,
  sessions: {}, // targetId -> { sessionId, url }
  placed: 0,    // pages this bridge put the script into
  state: 'off',
  describe() { return this.state; },
  setState(text) { if (text !== this.state) { this.state = text; store.emit(); } },
  // The documented way is `import { ChromeDevToolsProtocol } from 'millennium'` (frontend/index.tsx does that). The window global
  // is only a fallback: it exists only if some plugin has loaded Millennium's client library, which this one does not.
  cdp() {
    try {
      if (typeof ChromeDevToolsProtocol !== 'undefined' && ChromeDevToolsProtocol) return ChromeDevToolsProtocol;
      return window.CHROME_DEV_TOOLS_PROTOCOL_API_BINDING || null;
    } catch (e) { return null; }
  },
  async send(method, params, sessionId) {
    const cdp = this.cdp();
    if (!cdp || typeof cdp.send !== 'function') throw new Error('Millennium does not expose the Chrome DevTools Protocol to this plugin (ChromeDevToolsProtocol from millennium is empty)');
    return unwrapCdp(await cdp.send(method, params || {}, sessionId));
  },
  async evalIn(sessionId, expression) {
    const r = await this.send('Runtime.evaluate', { expression, returnByValue: true }, sessionId);
    if (r.exceptionDetails) throw new Error((r.exceptionDetails.exception && r.exceptionDetails.exception.description) || r.exceptionDetails.text || 'page script error');
    return r.result ? r.result.value : undefined;
  },
  async drop(targetId) {
    const entry = this.sessions[targetId];
    delete this.sessions[targetId];
    if (entry) { try { await this.send('Target.detachFromTarget', { sessionId: entry.sessionId }); } catch (e) { /* already gone */ } }
  },
  async scan() {
    const found = await this.send('Target.getTargets');
    const wanted = (found.targetInfos || []).filter(t => t && t.type === 'page' && PAGE_URL.test(String(t.url || '')));
    const ids = new Set(wanted.map(t => t.targetId));
    for (const id of Object.keys(this.sessions)) if (!ids.has(id)) await this.drop(id);
    for (const t of wanted) {
      let entry = this.sessions[t.targetId];
      if (!entry) {
        const attached = await this.send('Target.attachToTarget', { targetId: t.targetId, flatten: true });
        if (!attached.sessionId) continue;
        entry = this.sessions[t.targetId] = { sessionId: attached.sessionId, url: t.url };
      }
      entry.url = t.url;
      let marker;
      try { marker = await this.evalIn(entry.sessionId, PROBE); } catch (e) { await this.drop(t.targetId); continue; }
      // '' = nothing ran here; 'loaded' = Millennium loaded the file but has not (or never) called main(). In both cases place
      // the script: if main() does run later it finds the guard and leaves.
      if (!marker || marker === 'loaded') {
        try { await this.evalIn(entry.sessionId, PAGE_SCRIPT); this.placed++; } catch (e) { await this.drop(t.targetId); }
      }
    }
  },
  async drain() {
    for (const id of Object.keys(this.sessions)) {
      const entry = this.sessions[id];
      let queue;
      try { queue = JSON.parse((await this.evalIn(entry.sessionId, "window.__moreNotesTake ? window.__moreNotesTake() : '[]'")) || '[]'); }
      catch (e) { await this.drop(id); continue; }
      for (const req of (Array.isArray(queue) ? queue : []).slice(0, 20)) {
        if (!req || typeof req.id !== 'number' || !BRIDGE_FUNCTIONS[req.fn] || typeof req.request !== 'string' || req.request.length > 100000) continue;
        const reply = await callBackend(req.fn, req.request ? { json: req.request } : {});
        try { await this.evalIn(entry.sessionId, `window.__moreNotesReply(${req.id}, true, ${JSON.stringify(JSON.stringify(reply))})`); }
        catch (e) { await this.drop(id); break; }
      }
    }
  },
  async tick() {
    if (this.busy) return;
    this.busy = true;
    try {
      this.ticks++;
      if (!store.settings.pagebridge) {
        for (const id of Object.keys(this.sessions)) await this.drop(id);
        this.setState('off');
        return;
      }
      if (this.ticks % 6 === 1) await this.scan(); // about every 1.5 s: find pages and place the script
      await this.drain();                           // every 250 ms: answer the pages' requests
      const n = Object.keys(this.sessions).length;
      this.setState(n ? `watching ${n} store/community page${n === 1 ? '' : 's'}; script placed ${this.placed} time${this.placed === 1 ? '' : 's'} so far` : 'watching; no store, community or profile page is open');
    } catch (e) {
      this.setState('error: ' + String((e && e.message) || e).slice(0, 140));
    } finally { this.busy = false; }
  },
  start() { if (this.started) return; this.started = true; this.timer = setInterval(() => { this.tick(); }, 250); },
  stop() {
    this.started = false;
    if (this.timer) { clearInterval(this.timer); this.timer = 0; }
    for (const id of Object.keys(this.sessions)) this.drop(id);
  },
};

// What the store/community script last reported to the backend (see web_report in the Lua backend).
function webStatusText(info) {
  if (!info) return 'Checking…';
  const w = info.web;
  if (!w || typeof w !== 'object') return 'No store, community or profile page has reported in since Steam started. Open one, then reopen this window. If it stays like this, either the page script is not being loaded (nothing appears on the page) or it cannot reach the backend (a red notice appears at the bottom right of the page).';
  const ago = Math.max(0, Math.round(Date.now() / 1000 - (Number(w.at) || 0)));
  const when = ago < 90 ? `${ago}s ago` : ago < 5400 ? `${Math.round(ago / 60)} min ago` : `${Math.round(ago / 3600)} h ago`;
  const where = `${w.host || '?'}${w.path || ''}`;
  return w.ok ? `Last attached ${when} on ${where}: notes loaded${w.via ? ' (via ' + w.via + ')' : ''}.` : `Last attached ${when} on ${where}, but the notes could not be loaded: ${w.error || 'unknown error'}${w.via ? ' (via ' + w.via + ')' : ''}.`;
}

function mainWindowDoc() {
  try {
    const p = window.g_PopupManager && window.g_PopupManager.GetExistingPopup && window.g_PopupManager.GetExistingPopup('SP Desktop_uid0');
    if (!p) return null;
    const w = p.window || (p.m_popup && p.m_popup.window) || p.m_popup || null;
    return (w && w.document && typeof w.document.querySelector === 'function') ? w.document : null;
  } catch (e) { return null; }
}

// How far the tab must stay in from each edge of the main window so that it sits inside Steam's content area (below the
// top bar, above the bottom bar) instead of over the window chrome. Steam draws TopBar, ContentFrame and
// BottomBarContainer inside OuterFrame; the Library lives in ContentFrame, with the game list (LeftListSizableContainer) on
// its left. The tab stays right of the game list. Falls back to the whole window.
function libraryInsets(doc) {
  const none = { top: 0, right: 0, bottom: 0, left: 0 };
  try {
    const win = doc.defaultView;
    const frame = steamEl(doc, 'ContentFrame');
    if (!win || !frame || !frame.getBoundingClientRect) return none;
    const r = frame.getBoundingClientRect();
    const W = win.innerWidth, H = win.innerHeight;
    if (!(r.width > 200 && r.height > 120 && W > 0 && H > 0)) return none;
    const clamp = (v, max) => Math.max(0, Math.min(max, v));
    let top = r.top, bottom = H - r.bottom, left = r.left, flushLeft = false;
    // The Library's own edge is the divider between the game list and the main page (LibraryWindowDivider): the tab
    // follows that line, left edge and top/bottom ends, rather than the window edge or the game list's box.
    const div = steamEl(doc, 'LibraryWindowDivider');
    const d = div && div.getBoundingClientRect ? div.getBoundingClientRect() : null;
    const hasDiv = !!(d && d.height > 50 && d.right > left && d.left < W / 2);
    if (hasDiv) {
      left = d.right; flushLeft = true;
    } else {
      // No divider (older Steam, or hidden): fall back to the right edge of the game list.
      const list = steamEl(doc, 'LeftListSizableContainer');
      if (list && list.getBoundingClientRect) {
        const lr = list.getBoundingClientRect();
        if (lr.width > 0 && lr.right > left && lr.left < W / 2) left = lr.right;
      }
    }
    // Up and down: the length of the main page itself. Themes restyle the divider (it can become a short grab bar), so
    // the main panel's height is used when there is one. Only a divider that spans most of the content area is trusted
    // as a fallback; otherwise the content area itself.
    const main = steamEl(doc, 'MainPanel');
    const m = main && main.getBoundingClientRect ? main.getBoundingClientRect() : null;
    if (m && m.height > 150 && m.width > 150) {
      top = Math.max(top, m.top);
      bottom = Math.max(bottom, H - m.bottom);
    } else if (hasDiv && d.height >= r.height * 0.6) {
      top = Math.max(top, d.top);
      bottom = Math.max(bottom, H - Math.min(d.bottom, r.bottom));
    }
    return { top: clamp(top, H / 3), left: clamp(left, W / 2), right: clamp(W - r.right, W / 3), bottom: clamp(bottom, H / 3), flushLeft };
  } catch (e) { return none; }
}

// The Library tab: the same docked tab, drawn over the Library window, holding a Library-wide note.
// Hidden while a web page is showing (the page has its own tab) and when the address-bar option is chosen.
const libdock = {
  timer: 0, dock: null, doc: null, unsub: null, status: 'starting',
  setStatus(text) { if (this.status !== text) { this.status = text; store.emit(); } },
  drop() { if (this.dock) { this.dock.hide(); this.dock = null; } this.doc = null; },
  tick() {
    try {
      const st = store.settings;
      const doc = mainWindowDoc();
      if (!doc) { this.drop(); return this.setStatus('main window not found'); }
      if (!st.libdock || !st.pill) { this.drop(); return this.setStatus('turned off'); }
      if (st.facing === 'addressbar') { this.drop(); return this.setStatus('hidden: the address bar option is selected'); }
      const bar = steamEl(doc, 'URLBar');
      if (bar && bar.getBoundingClientRect && bar.getBoundingClientRect().width > 0) { this.drop(); return this.setStatus('hidden: a web page is showing (it has its own tab)'); }
      // The Library is not on screen (a Millennium or Steam settings window, or another view, is covering it).
      const lib = steamEl(doc, 'LocalContentContainer');
      if (lib && lib.getBoundingClientRect && lib.getBoundingClientRect().width <= 0) { this.drop(); return this.setStatus('hidden: the Library is not showing'); }
      if (!this.dock || this.doc !== doc) {
        this.drop();
        this.doc = doc;
        this.dock = createDock({
          id: 'morenotes-library-dock', doc,
          insets: () => libraryInsets(doc),
          settings: () => store.settings,
          saved: key => { const n = store.get(key); return (n && n.text) || ''; },
          save: (key, text, label, cb) => { store.save(key, text, label).then(cb); },
        });
      }
      this.dock.show({ key: 'page:library', label: 'Library' });
      this.setStatus(steamEl(doc, 'ContentFrame') ? 'showing' : 'showing at the window edge (Steam\'s Library layout was not recognised)');
    } catch (e) { this.setStatus('error: ' + String((e && e.message) || e).slice(0, 80)); }
  },
  start() {
    if (this.timer) return;
    this.tick();
    this.timer = setInterval(() => this.tick(), 1000);
    this.unsub = store.subscribe(() => { if (this.dock) this.dock.refresh(); });
  },
  stop() {
    clearInterval(this.timer); this.timer = 0;
    if (this.unsub) { this.unsub(); this.unsub = null; }
    this.drop();
  },
};

// The address-bar option: instead of an edge tab, a note button beside the address bar of the client's web pages.
// Reads the address shown in the bar (the page itself is a separate view) and opens the native note editor.
const urlbar = {
  timer: 0, status: 'starting', btn: null, sig: '', subject: null, unsub: null,
  parse(text) {
    const raw = String(text || '').trim();
    if (!raw) return null;
    let u;
    try { u = new URL(/^https?:/i.test(raw) ? raw : 'https://' + raw); } catch (e) { return null; }
    const host = u.hostname.toLowerCase();
    if (!NOTE_HOSTS.includes(host)) return null;
    let m = u.pathname.match(/^\/app\/(\d+)/);
    if (m) return { key: 'app:' + m[1], label: appNameOf(m[1]) };
    m = u.pathname.match(/^\/profiles\/(\d{17})/);
    if (m) return { key: 'user:' + m[1], label: '' };
    if (/^\/id\/[^/]+\/?$/.test(u.pathname)) return null; // a vanity profile address carries no SteamID
    if (EXCLUDED_PATHS.test(u.pathname)) return null;
    return { key: 'page:' + pagePathId(host, u.pathname), label: '' };
  },
  setStatus(text) { if (this.status !== text) { this.status = text; store.emit(); } },
  remove() { if (this.btn && this.btn.parentNode) this.btn.parentNode.removeChild(this.btn); this.btn = null; this.sig = ''; },
  make(doc) {
    const b = doc.createElement('button');
    b.type = 'button';
    b.id = 'morenotes-urlbtn';
    b.addEventListener('click', e => { e.preventDefault(); e.stopPropagation(); if (urlbar.subject) openEditor(urlbar.subject.key, urlbar.subject.label, e); });
    return b;
  },
  paint() {
    const st = store.settings;
    const note = this.subject && store.get(this.subject.key);
    const has = !!(note && note.text);
    const sig = [st.color, st.shape, st.iconcolor, has, this.subject.key].join('|');
    this.btn.title = has ? note.text : 'Add a private note';
    if (sig === this.sig) return;
    this.sig = sig;
    const radius = st.shape === 'circle' ? '50%' : st.shape === 'square' ? '5px' : st.shape === 'tab' ? '4px 11px 11px 4px' : '999px';
    const iconOnly = st.shape === 'circle';
    this.btn.style.cssText = [
      'display:inline-flex', 'align-items:center', 'justify-content:center', 'gap:5px', 'height:22px', 'box-sizing:border-box',
      iconOnly ? 'width:22px;padding:0' : 'padding:0 9px', 'margin:0 6px', 'border:0', 'cursor:pointer', 'position:relative',
      `border-radius:${radius}`, `background:${st.color}`, `color:${iconFg(st)}`, `opacity:${has ? 1 : 0.8}`,
      'font:600 11px "Motiva Sans",Arial,sans-serif', '-webkit-app-region:no-drag', 'app-region:no-drag',
      has ? 'box-shadow:0 0 0 2px rgba(255,255,255,.4)' : '',
    ].join(';');
    this.btn.innerHTML =
      '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M5 3h10l4 4v14H5z"/><path d="M15 3v4h4"/><path d="M8 12h8M8 16h6"/></svg>' +
      (iconOnly ? '' : '<span>Note</span>') +
      (has ? '<span style="position:absolute;top:-3px;right:-3px;width:8px;height:8px;border-radius:50%;background:#fff;box-shadow:0 0 0 2px ' + st.color + '"></span>' : '');
  },
  tick() {
    try {
      const st = store.settings;
      const doc = mainWindowDoc();
      if (!doc) { this.remove(); this.subject = null; return this.setStatus('main window not found'); }
      if (st.facing !== 'addressbar' || !st.pill) { this.remove(); this.subject = null; return this.setStatus('not selected'); }
      const bar = steamEl(doc, 'URLBar');
      if (!bar) { this.remove(); this.subject = null; return this.setStatus('address bar not found (not on a web page?)'); }
      const urlEl = steamEl(doc, 'URL', bar);
      const text = urlEl ? urlEl.textContent : '';
      this.subject = this.parse(text);
      if (!this.subject) { this.remove(); return this.setStatus('no note button for this address' + (text ? ` (${String(text).slice(0, 60)})` : '')); }
      if (!this.btn || !this.btn.isConnected || this.btn.ownerDocument !== doc) {
        this.remove();
        this.btn = this.make(doc);
        const anchor = bar.querySelector('.extensions-bar-container');
        if (anchor && anchor.parentNode) anchor.parentNode.insertBefore(this.btn, anchor); else bar.appendChild(this.btn);
      }
      this.paint();
      this.setStatus('showing for ' + this.subject.key);
    } catch (e) { this.setStatus('error: ' + String((e && e.message) || e).slice(0, 80)); }
  },
  start() {
    if (this.timer) return;
    this.tick();
    this.timer = setInterval(() => this.tick(), 1000);
    this.unsub = store.subscribe(() => { if (this.btn && this.subject) this.tick(); });
  },
  stop() {
    clearInterval(this.timer); this.timer = 0;
    if (this.unsub) { this.unsub(); this.unsub = null; }
    this.remove();
  },
};

// ---------------------------------------------------------------------------
// Shared hook into React's JSX runtime (used by the Notes tab and the optional diagnostics)
// ---------------------------------------------------------------------------
const jsxHooks = {
  handlers: new Map(),
  patches: new Map(),
  runtime: null,
  watchdog: 0,
  state: 'not started', // shown in settings so a missing hook is visible
  add(id, fn) { this.handlers.set(id, fn); this.ensure(); },
  remove(id) { this.handlers.delete(id); if (!this.handlers.size) this.teardown(); },
  dispatch(args) {
    for (const fn of this.handlers.values()) {
      try { fn(args); } catch (e) { console.error(`[${PLUGIN}] jsx hook failed`, e); }
    }
  },
  ensure() {
    if (this.watchdog) return true;
    if (typeof API.findModuleByExport !== 'function' || typeof API.beforePatch !== 'function') { console.warn(`[${PLUGIN}] patch helpers unavailable`); this.state = 'Millennium\'s patch helpers are unavailable'; store.emit(); return false; }
    this.runtime = API.findModuleByExport((value, name) => (name === 'jsx' || name === 'jsxs') && typeof value === 'function');
    if (!this.runtime) { console.warn(`[${PLUGIN}] jsx runtime not found`); this.state = 'Steam\'s React JSX runtime was not found (its scripts may have changed)'; store.emit(); return false; }
    const patch = name => {
      const entry = this.patches.get(name) || {};
      entry.last = this.runtime[name];
      entry.patch = API.beforePatch(this.runtime, name, args => this.dispatch(args));
      this.patches.set(name, entry);
    };
    patch('jsx'); patch('jsxs');
    this.state = 'hooked'; store.emit();
    // another plugin or a Steam update can swap the function back; patch again when that happens
    this.watchdog = setInterval(() => {
      for (const name of ['jsx', 'jsxs']) {
        const entry = this.patches.get(name);
        if (entry && entry.patch !== undefined && this.runtime[name] !== entry.last) continue;
        patch(name);
      }
    }, 1000);
    return true;
  },
  teardown() {
    clearInterval(this.watchdog); this.watchdog = 0;
    for (const e of this.patches.values()) { try { e.patch && e.patch.unpatch && e.patch.unpatch(); } catch (err) { /* ignore */ } }
    this.patches.clear();
  },
};

// ---------------------------------------------------------------------------
// Notes tab on a game's library page (native Steam tab row, next to Achievements)
// ---------------------------------------------------------------------------
const TAB_ID = 'morenotes';

function appNameOf(id) {
  try {
    const o = window.appStore && window.appStore.GetAppOverviewByAppID && window.appStore.GetAppOverviewByAppID(Number(id));
    return (o && o.display_name) || '';
  } catch (e) { return ''; }
}

function NotesTab(props) {
  useStore();
  const key = 'app:' + props.appId;
  const note = store.get(key);
  const saved = (note && note.text) || '';
  const name = appNameOf(props.appId);
  const [text, setText] = React.useState(saved);
  const [dirty, setDirty] = React.useState(false);
  const [msg, setMsg] = React.useState('');
  React.useEffect(() => { if (!dirty) setText(saved); }, [saved]);
  const commit = async value => {
    setMsg('');
    const r = await store.save(key, value, name);
    if (r.ok) { setDirty(false); setMsg(value.trim() ? 'Saved.' : 'Note deleted.'); if (!value.trim()) setText(''); }
    else setMsg(`${r.error || 'failed'}${r.detail ? ': ' + r.detail : ''}`);
  };
  return h('div', { style: { padding: '12px 16px', display: 'flex', flexDirection: 'column', gap: '10px' } },
    h(Field, { label: name ? `Notes - ${name}` : 'Notes', description: 'A private note for this game. It also shows on the game\'s store page and community hub.' }),
    h(TextField, { value: text, placeholder: 'Write a note…', bShowClearAction: true, onChange: e => { setText(clampNote(e.target.value)); setDirty(true); } }),
    h(NoteCounter, { text }),
    h(Focusable, { style: { display: 'flex', gap: '8px' } },
      h(DialogButtonPrimary, { onClick: () => commit(text), style: { minWidth: '100px' } }, 'Save'),
      saved ? h(DialogButton, { onClick: () => commit(''), style: { minWidth: '100px' } }, 'Delete') : null),
    msg ? h(Field, { label: msg }) : null,
    saved ? h(Field, { label: 'Saved note', description: saved }) : null);
}

const libtab = {
  started: false,
  added: false,
  describe() {
    if (!store.settings.libtab) return 'off';
    if (!this.started) return 'not started';
    if (jsxHooks.state !== 'hooked') return 'cannot attach: ' + jsxHooks.state;
    return this.added ? 'added to a game page' : 'ready: open a game page in the Library';
  },
  add(args) {
    const props = args[1];
    if (!props || !Array.isArray(props.tabs) || typeof props.onShowTab !== 'function' || props.autoFocusContents === undefined) return;
    if (!store.settings.libtab) return;
    if (props.tabs.some(t => t && t.id === TAB_ID)) return; // never add twice
    const first = props.tabs[0];
    const appId = first && first.content && first.content.props ? first.content.props.appid : undefined;
    if (appId == null) return;
    props.tabs.push({ content: h(NotesTab, { key: `${TAB_ID}-${appId}`, appId: String(appId) }), id: TAB_ID, title: 'Notes' });
    if (!this.added) { this.added = true; store.emit(); }
  },
  start() { if (this.started) return; this.started = true; jsxHooks.add('libtab', args => this.add(args)); },
  stop() { this.started = false; jsxHooks.remove('libtab'); },
};

// ---------------------------------------------------------------------------
// Optional diagnostics: records which Steam elements carry ids, so friends-list
// and chat notes can be wired to the right components. Records prop NAMES and
// id-like values only; never message text. Off by default.
// ---------------------------------------------------------------------------
const diag = {
  on: false,
  seen: new Map(),
  typeName(type) {
    if (typeof type === 'string') return type;
    if (typeof type === 'function') return type.displayName || type.name || 'anonymous';
    if (type && typeof type === 'object') {
      const inner = type.type || type.render;
      return 'wrapped:' + ((inner && (inner.displayName || inner.name)) || type.displayName || 'object');
    }
    return 'unknown';
  },
  record(args) {
    const type = args[0]; const props = args[1];
    if (!props || typeof props !== 'object' || typeof type === 'string') return;
    const keys = Object.keys(props);
    const idKeys = keys.filter(k => /steamid|accountid|appid|persona|friend|chat|clan/i.test(k));
    const name = this.typeName(type);
    if (!idKeys.length && !/friend|chat|persona|wishlist/i.test(name)) return;
    const sig = name + '|' + keys.slice(0, 40).join(',');
    if (this.seen.has(sig) || this.seen.size >= 250) return;
    const sample = {};
    for (const k of idKeys.slice(0, 8)) {
      const v = props[k];
      if (typeof v === 'string' && v.length <= 24 && /^\d+$/.test(v)) sample[k] = v;
      else if (typeof v === 'number') sample[k] = v;
      else sample[k] = Array.isArray(v) ? 'array' : typeof v;
    }
    this.seen.set(sig, { type: name, propKeys: keys.slice(0, 40), idSample: sample });
  },
  start() {
    if (!SHOW_DIAGNOSTICS || this.on) return;
    this.on = true;
    jsxHooks.add('diag', args => this.record(args));
  },
  stop() {
    if (!this.on) return;
    this.on = false;
    jsxHooks.remove('diag');
  },
  report() {
    return { plugin: PLUGIN, version: VERSION, collected: Array.from(this.seen.values()) };
  },
};

// ---------------------------------------------------------------------------
// Manager panel (Millennium settings sidebar)
// ---------------------------------------------------------------------------
const PAGE_SIZE = 100;

const FACING_OPTIONS = [
  { data: 0, value: 'left', label: 'Left edge' }, { data: 1, value: 'right', label: 'Right edge' },
  { data: 2, value: 'top', label: 'Top edge' }, { data: 3, value: 'bottom', label: 'Bottom edge' },
  { data: 4, value: 'topleft', label: 'Top-left corner' }, { data: 5, value: 'topright', label: 'Top-right corner' },
  { data: 6, value: 'bottomleft', label: 'Bottom-left corner' }, { data: 7, value: 'bottomright', label: 'Bottom-right corner' },
  { data: 8, value: 'addressbar', label: 'Address bar' },
];
const edgeOf = f => f === 'addressbar' ? 'a' : (f === 'left' || f === 'right') ? 'v' : (f === 'top' || f === 'bottom') ? 'h' : 'c';
const SIZE_DIMS = { small: { w: 26, h: 84, d: 40, tw: 22, c: 56 }, medium: { w: 32, h: 104, d: 48, tw: 26, c: 68 }, large: { w: 38, h: 124, d: 56, tw: 30, c: 80 } };
const COLOUR_PRESETS = [
  { data: 0, label: 'Steam blue', hex: '#1a9fff' }, { data: 1, label: 'Green', hex: '#5ba32b' }, { data: 2, label: 'Orange', hex: '#e8863a' },
  { data: 3, label: 'Purple', hex: '#8f5bd1' }, { data: 4, label: 'Pink', hex: '#e0589b' }, { data: 5, label: 'Red', hex: '#d9534f' },
  { data: 6, label: 'Grey', hex: '#8b929a' }, { data: 7, label: 'Custom', hex: null },
];
const SHAPE_OPTIONS = [
  { data: 0, value: 'pill', label: 'Pill' }, { data: 1, value: 'circle', label: 'Circle' },
  { data: 2, value: 'square', label: 'Rounded square' }, { data: 3, value: 'tab', label: 'Edge tab' },
];
const SIZE_OPTIONS = [{ data: 0, value: 'small', label: 'Small' }, { data: 1, value: 'medium', label: 'Medium' }, { data: 2, value: 'large', label: 'Large' }];
const ICON_OPTIONS = [{ data: 0, value: 'auto', label: 'Automatic (best contrast)' }, { data: 1, value: 'light', label: 'Light' }, { data: 2, value: 'dark', label: 'Dark' }];
const SWATCHES = ['#1a9fff', '#2d7dd2', '#2fbf71', '#5ba32b', '#f2b134', '#e8863a', '#d9534f', '#e0589b', '#8f5bd1', '#5b6fd1', '#00b5ad', '#8b929a', '#c6d4df', '#ffffff', '#2a475e', '#101820'];
const OFFSET_LIMIT = 50; // 0%-100% of the page height; the tab is slid back so it never leaves the area

// ---- colour helpers
function hexToHsl(hex) {
  const r = parseInt(hex.slice(1, 3), 16) / 255, g = parseInt(hex.slice(3, 5), 16) / 255, b = parseInt(hex.slice(5, 7), 16) / 255;
  const max = Math.max(r, g, b), min = Math.min(r, g, b), l = (max + min) / 2;
  let hh = 0, sat = 0;
  if (max !== min) {
    const d = max - min;
    sat = l > 0.5 ? d / (2 - max - min) : d / (max + min);
    hh = max === r ? (g - b) / d + (g < b ? 6 : 0) : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
    hh *= 60;
  }
  return { h: Math.round(hh) % 360, s: Math.round(sat * 100), l: Math.round(l * 100) };
}
function hslToHex(hue, sat, lig) {
  const s1 = sat / 100, l1 = lig / 100;
  const k = n => (n + hue / 30) % 12;
  const a = s1 * Math.min(l1, 1 - l1);
  const f = n => l1 - a * Math.max(-1, Math.min(k(n) - 3, Math.min(9 - k(n), 1)));
  const to = x => Math.round(255 * x).toString(16).padStart(2, '0');
  return '#' + to(f(0)) + to(f(8)) + to(f(4));
}
function contrastHex(hex) {
  const r = parseInt(hex.slice(1, 3), 16), g = parseInt(hex.slice(3, 5), 16), b = parseInt(hex.slice(5, 7), 16);
  return (0.299 * r + 0.587 * g + 0.114 * b) / 255 > 0.62 ? '#101820' : '#ffffff';
}
function iconFg(st) { return st.iconcolor === 'light' ? '#ffffff' : st.iconcolor === 'dark' ? '#101820' : contrastHex(st.color); }

const NOTE_ICON_PATHS = [h('path', { key: 1, d: 'M5 3h10l4 4v14H5z' }), h('path', { key: 2, d: 'M15 3v4h4' }), h('path', { key: 3, d: 'M8 12h8M8 16h6' })];
const noteIcon = (size, color) => h('svg', { width: size, height: size, viewBox: '0 0 24 24', fill: 'none', stroke: color || 'currentColor', strokeWidth: 2, strokeLinecap: 'round', strokeLinejoin: 'round' }, NOTE_ICON_PATHS);

// Geometry of the collapsed tab for a facing: an edge tab, or (for any shape except the dot) a corner piece that bends
// to follow the corner. Same shapes and sizes as on the pages.
function tabStyle(rawSt, k) {
  const st = rawSt.facing === 'addressbar' ? { ...rawSt, facing: 'right' } : rawSt; // previews of the address-bar button use the edge tab look
  const d = SIZE_DIMS[st.size] || SIZE_DIMS.medium;
  const edge = edgeOf(st.facing);
  const base = { background: st.color, color: iconFg(st), display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', boxShadow: '0 2px 8px rgba(0,0,0,.45)', boxSizing: 'border-box' };
  if (st.shape === 'circle') return { ...base, width: d.d * k, height: d.d * k, borderRadius: '50%' };
  if (edge === 'c') {
    const r = st.shape === 'pill' ? '100%' : st.shape === 'tab' ? `${18 * k}px` : `${12 * k}px`;
    const radius = { topleft: `0 0 ${r} 0`, topright: `0 0 0 ${r}`, bottomleft: `0 ${r} 0 0`, bottomright: `${r} 0 0 0` }[st.facing];
    const align = { topleft: ['flex-start', 'flex-start'], topright: ['flex-end', 'flex-start'], bottomleft: ['flex-start', 'flex-end'], bottomright: ['flex-end', 'flex-end'] }[st.facing];
    return { ...base, width: d.c * k, height: d.c * k, borderRadius: radius, alignItems: align[0], justifyContent: align[1], padding: d.c * k * 0.2 };
  }
  const horiz = edge === 'h';
  if (st.shape === 'pill') return { ...base, flexDirection: horiz ? 'row' : 'column', width: (horiz ? d.h : d.w) * k, height: (horiz ? d.w : d.h) * k, borderRadius: 999 };
  if (st.shape === 'square') return { ...base, width: d.d * k, height: d.d * k, borderRadius: 10 * k };
  const t = 12 * k;
  const radius = { right: `${t}px 0 0 ${t}px`, left: `0 ${t}px ${t}px 0`, top: `0 0 ${t}px ${t}px`, bottom: `${t}px ${t}px 0 0` }[st.facing];
  return { ...base, width: (horiz ? d.h : d.tw) * k, height: (horiz ? d.tw : d.h) * k, borderRadius: radius };
}

// A copy of the collapsed tab, drawn from the current settings.
function TabIcon(props) {
  const st = props.st, k = props.scale || 1;
  return h('div', { style: tabStyle(st, k) }, noteIcon(Math.round(18 * k)));
}

// Where the tab's wrapper sits inside the preview box for a facing and offset.
function placementStyle(st) {
  const pos = Math.max(0, Math.min(100, st.vertical));
  const margin = st.shape === 'tab' ? 0 : 6; // tabs are flush with their edge, the others float 6px in
  const edge = edgeOf(st.facing);
  if (edge === 'v') return { position: 'absolute', top: `${pos}%`, [st.facing]: margin, transform: 'translateY(-50%)' };
  if (edge === 'h') return { position: 'absolute', left: `${pos}%`, [st.facing]: margin, transform: 'translateX(-50%)' };
  const inset = st.shape === 'circle' ? 6 : 0; // the dot floats; every other shape sits flush in the corner
  const corner = { topleft: ['top', 'left'], topright: ['top', 'right'], bottomleft: ['bottom', 'left'], bottomright: ['bottom', 'right'] }[st.facing];
  return { position: 'absolute', [corner[0]]: inset, [corner[1]]: inset };
}

// Shows the tab on the chosen edge or corner at the chosen offset, so its final location is visible while adjusting.
function PlacementPreview(props) {
  const st = props.st;
  return h('div', { style: { position: 'relative', width: '100%', height: 170, boxSizing: 'border-box', border: '1px solid var(--gpColor-Border, rgba(255,255,255,.28))', borderRadius: 6, background: 'rgba(255,255,255,.04)', overflow: 'hidden' } },
    h('div', { style: { position: 'absolute', top: '50%', left: '50%', transform: 'translate(-50%, -50%)', fontSize: 11, opacity: 0.35 } }, 'page'),
    h('div', { style: placementStyle(st) }, h(TabIcon, { st, scale: 0.7 })));
}

// ---- colour conversions for the picker
const clamp255 = v => Math.max(0, Math.min(255, Math.round(v)));
const hexToRgb = hex => ({ r: parseInt(hex.slice(1, 3), 16), g: parseInt(hex.slice(3, 5), 16), b: parseInt(hex.slice(5, 7), 16) });
const rgbToHex = (r, g, b) => '#' + [r, g, b].map(x => clamp255(x).toString(16).padStart(2, '0')).join('');
function rgbToHsv(r, g, b) {
  r /= 255; g /= 255; b /= 255;
  const mx = Math.max(r, g, b), mn = Math.min(r, g, b), d = mx - mn;
  let hue = 0;
  if (d) { hue = mx === r ? ((g - b) / d) % 6 : mx === g ? (b - r) / d + 2 : (r - g) / d + 4; hue *= 60; if (hue < 0) hue += 360; }
  return { h: hue % 360, s: mx ? d / mx : 0, v: mx }; // hue kept exact so a colour survives the round trip
}
function hsvToRgb(hue, sat, val) {
  const c = val * sat, x = c * (1 - Math.abs(((hue / 60) % 2) - 1)), m = val - c;
  let rgb;
  if (hue < 60) rgb = [c, x, 0]; else if (hue < 120) rgb = [x, c, 0]; else if (hue < 180) rgb = [0, c, x];
  else if (hue < 240) rgb = [0, x, c]; else if (hue < 300) rgb = [x, 0, c]; else rgb = [c, 0, x];
  return { r: (rgb[0] + m) * 255, g: (rgb[1] + m) * 255, b: (rgb[2] + m) * 255 };
}
// Every shade the picker offers as a one-click swatch: 12 hues x 5 lightness levels, plus a row of greys.
const PALETTE = [
  ...[82, 68, 54, 40, 26].flatMap(l => Array.from({ length: 12 }, (_, i) => hslToHex(i * 30, 85, l))),
  ...Array.from({ length: 12 }, (_, i) => hslToHex(0, 0, Math.round(4 + i * 8.5))),
];

// The colour box: a saturation/brightness square, hue, RGB and hex, a full palette and the icon colour.
// Opens as its own popup; if the popup cannot open, the settings page shows it inline instead.
function ColourPicker(props) {
  const [hsv, setHsv] = React.useState(() => { const c = hexToRgb(props.initial.color); return rgbToHsv(c.r, c.g, c.b); });
  const [icon, setIcon] = React.useState(props.initial.iconcolor);
  const [hexText, setHexText] = React.useState(null);
  React.useEffect(() => { if (props.onMounted) props.onMounted(); }, []);
  const rgb = hsvToRgb(hsv.h, hsv.s, hsv.v);
  const r = clamp255(rgb.r), g = clamp255(rgb.g), b = clamp255(rgb.b);
  const hex = rgbToHex(r, g, b);
  const shownHex = hexText === null ? hex : hexText;
  const hexValid = /^#?[0-9a-fA-F]{6}$/.test(shownHex);
  const keepHue = (next, hue) => (next.s === 0 ? { ...next, h: hue } : next);
  const setFromRgb = (nr, ng, nb) => { setHsv(prev => keepHue(rgbToHsv(nr, ng, nb), prev.h)); setHexText(null); };
  const setFromHex = value => { const c = hexToRgb(value); setHsv(prev => keepHue(rgbToHsv(c.r, c.g, c.b), prev.h)); setHexText(null); };
  const part = (name, v) => { setHsv(prev => ({ ...prev, [name]: v })); setHexText(null); };
  const close = () => { if (props.closeModal) props.closeModal(); };

  const dragSquare = e => {
    const el = e.currentTarget, doc = el.ownerDocument;
    const move = ev => {
      const box = el.getBoundingClientRect();
      const s1 = Math.max(0, Math.min(1, (ev.clientX - box.left) / box.width));
      const v1 = 1 - Math.max(0, Math.min(1, (ev.clientY - box.top) / box.height));
      setHsv(prev => ({ h: prev.h, s: s1, v: v1 })); setHexText(null);
    };
    const up = () => { doc.removeEventListener('mousemove', move); doc.removeEventListener('mouseup', up); };
    if (e.preventDefault) e.preventDefault();
    move(e);
    doc.addEventListener('mousemove', move); doc.addEventListener('mouseup', up);
  };
  const chip = (colour, label) => h('div', { style: { display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 4 } },
    h('div', { style: { width: 64, height: 34, borderRadius: 6, background: colour, color: icon === 'light' ? '#fff' : icon === 'dark' ? '#101820' : contrastHex(colour), display: 'flex', alignItems: 'center', justifyContent: 'center', border: '1px solid rgba(255,255,255,.25)' } }, noteIcon(16)),
    h('span', { style: { fontSize: 11, opacity: 0.75 } }, label));
  const swatch = colour => {
    const pick = () => setFromHex(colour);
    return h(Focusable, { key: colour, onActivate: pick, onClick: pick, title: colour,
      style: { width: 22, height: 22, borderRadius: 4, background: colour, cursor: 'pointer', boxSizing: 'border-box', border: colour === hex ? '2px solid #fff' : '1px solid rgba(255,255,255,.2)' } });
  };
  const iconIdx = Math.max(0, ICON_OPTIONS.findIndex(o => o.value === icon));

  const body = h('div', { style: { padding: 16, display: 'flex', flexDirection: 'column', gap: 8, minWidth: 420 } },
    h('div', { style: { fontSize: 18, fontWeight: 600 } }, 'Colour'),
    h('div', { style: { display: 'flex', gap: 16, alignItems: 'center' } }, chip(props.initial.color, 'Current'), chip(hex, 'New'), h('span', { style: { opacity: 0.8 } }, `${hex}   rgb(${r}, ${g}, ${b})`)),
    h('div', { onMouseDown: dragSquare, style: { position: 'relative', width: '100%', height: 180, borderRadius: 6, cursor: 'crosshair', background: `linear-gradient(to top, #000, rgba(0,0,0,0)), linear-gradient(to right, #fff, hsl(${hsv.h}, 100%, 50%))` } },
      h('div', { style: { position: 'absolute', left: `${hsv.s * 100}%`, top: `${(1 - hsv.v) * 100}%`, width: 14, height: 14, marginLeft: -7, marginTop: -7, borderRadius: '50%', border: '2px solid #fff', boxShadow: '0 0 0 1px rgba(0,0,0,.6)', pointerEvents: 'none' } })),
    h(SliderField, { label: 'Hue', value: Math.round(hsv.h), min: 0, max: 360, step: 1, showValue: true, onChange: v => part('h', v) }),
    h(SliderField, { label: 'Saturation', value: Math.round(hsv.s * 100), min: 0, max: 100, step: 1, showValue: true, valueSuffix: '%', onChange: v => part('s', v / 100) }),
    h(SliderField, { label: 'Brightness', value: Math.round(hsv.v * 100), min: 0, max: 100, step: 1, showValue: true, valueSuffix: '%', onChange: v => part('v', v / 100) }),
    h(SliderField, { label: 'Red', value: r, min: 0, max: 255, step: 1, showValue: true, onChange: v => setFromRgb(v, g, b) }),
    h(SliderField, { label: 'Green', value: g, min: 0, max: 255, step: 1, showValue: true, onChange: v => setFromRgb(r, v, b) }),
    h(SliderField, { label: 'Blue', value: b, min: 0, max: 255, step: 1, showValue: true, onChange: v => setFromRgb(r, g, v) }),
    h(TextField, { value: shownHex, placeholder: '#1a9fff', onChange: e => { const raw = e.target.value.trim(); setHexText(raw); const hx = raw.startsWith('#') ? raw : '#' + raw; if (/^#[0-9a-fA-F]{6}$/.test(hx)) setFromHex(hx.toLowerCase()); } }),
    hexValid ? null : h('div', { style: { fontSize: 12, color: 'var(--gpColor-Red, #e24c4c)' } }, 'Enter six hex digits, like #1a9fff.'),
    h(Field, { label: 'Palette', description: 'Click any colour.' }),
    h(Focusable, { style: { display: 'flex', flexWrap: 'wrap', gap: 4, maxWidth: 420 } }, PALETTE.map(swatch)),
    h(Field, { label: 'Icon colour', description: 'The note icon on the tab.' }, h(Dropdown, {
      rgOptions: ICON_OPTIONS.map(o => ({ data: o.data, label: o.label })), selectedOption: iconIdx, strDefaultLabel: ICON_OPTIONS[iconIdx].label,
      onChange: o => setIcon(ICON_OPTIONS.find(x => x.data === o.data).value),
    })),
    h(Focusable, { style: { display: 'flex', gap: 8, marginTop: 4 } },
      h(DialogButtonPrimary, { onClick: () => { props.onApply(hex.toLowerCase(), icon); close(); }, style: { minWidth: 140 } }, 'Use this colour'),
      h(DialogButton, { onClick: close, style: { minWidth: 100 } }, 'Cancel')));
  return props.inline ? body : h(ModalRoot, { closeModal: close, onCancel: close, bAllowFullSize: true }, body);
}

// Tracks whether the popup actually mounted (showModal can fail silently).
const pickerState = { mounted: false };
function openColourPicker(event) {
  pickerState.mounted = false;
  const st = store.settings;
  const element = h(ColourPicker, {
    initial: { color: st.color, iconcolor: st.iconcolor },
    onApply: (color, iconcolor) => store.saveSettings({ color, iconcolor }),
    onMounted: () => { pickerState.mounted = true; },
  });
  return openPopup(element, { strTitle: 'Colour', popupWidth: 680, popupHeight: 900, bNeverPopOut: false }, event);
}

// The colour setting: a short list of suggested colours; Custom opens the colour box as its own window.
function ColourRow() {
  useStore();
  const st = store.settings;
  const [custom, setCustom] = React.useState(!COLOUR_PRESETS.some(c => c.hex === st.color));
  const [inline, setInline] = React.useState(false);
  const idx = custom ? 7 : Math.max(0, COLOUR_PRESETS.findIndex(c => c.hex === st.color));
  const open = event => {
    const opened = openColourPicker(event);
    if (!opened) { setInline(true); return; }
    // if the popup never mounted, fall back to showing the box right here
    setTimeout(() => { if (!pickerState.mounted) setInline(true); }, 1200);
  };
  return h('div', { ref: captureWindow, style: { display: 'flex', flexDirection: 'column' } },
    h(Field, { label: 'Colour', description: 'Colour of the tab and of the note box outline.' }, h(Dropdown, {
      rgOptions: COLOUR_PRESETS.map(c => ({ data: c.data, label: c.label })), selectedOption: idx, strDefaultLabel: COLOUR_PRESETS[idx].label,
      onChange: o => {
        const preset = COLOUR_PRESETS.find(c => c.data === o.data);
        if (preset.hex) { setCustom(false); setInline(false); store.saveSettings({ color: preset.hex }); }
        else { setCustom(true); open(undefined); }
      },
    })),
    custom ? h(Field, { label: 'Custom colour', description: st.color }, h('div', { style: { display: 'flex', alignItems: 'center', gap: 10 } }, h(TabIcon, { st, scale: 0.6 }))) : null,
    custom ? action({ key: 'colour-open', label: 'Open the colour box', onClick: e => open(e) }) : null,
    inline ? h(Field, { label: 'The colour box did not open as its own window, so it is shown here.' }) : null,
    inline ? h(ColourPicker, { inline: true, initial: { color: st.color, iconcolor: st.iconcolor }, onApply: (color, iconcolor) => { store.saveSettings({ color, iconcolor }); setInline(false); }, closeModal: () => setInline(false) }) : null);
}

function backupStatus(bk) {
  if (!bk) return 'Checking…';
  if (!bk.enabled) return "Off. Notes are only stored in Steam's config folder.";
  if (bk.error) return `Could not write a copy: ${bk.error}. ${bk.file ? 'File: ' + bk.file : 'Folder: ' + bk.dir}`;
  if (bk.saved_at > 0) return `Last copy ${new Date(bk.saved_at * 1000).toLocaleString()}, ${bk.count} notes, in ${bk.file || bk.dir}`;
  return 'No copy yet.';
}

function NotesManager() {
  useStore();
  const [query, setQuery] = React.useState('');
  const [limit, setLimit] = React.useState(PAGE_SIZE);
  const [kindIdx, setKindIdx] = React.useState(0);
  const [newId, setNewId] = React.useState('');
  const [newText, setNewText] = React.useState('');
  const [msg, setMsg] = React.useState('');
  const [confirmKey, setConfirmKey] = React.useState('');
  const [info, setInfo] = React.useState(null);
  const [diagOn, setDiagOn] = React.useState(diag.on);
  const [editingKey, setEditingKey] = React.useState('');
  const [editText, setEditText] = React.useState('');
  const [folderText, setFolderText] = React.useState(null);
  const [snapText, setSnapText] = React.useState(null);
  const [confirmRestore, setConfirmRestore] = React.useState('');

  React.useEffect(() => {
    if (store.status === 'idle') store.load();
    callBackend('get_info').then(r => { if (r.ok) setInfo(r); });
    store.refreshBackup();
  }, []);

  const q = query.trim().toLowerCase();
  const rows = Object.keys(store.notes)
    .map(key => ({ key, note: store.notes[key] || {} }))
    .filter(r => !q || r.key.toLowerCase().includes(q) || String(r.note.text || '').toLowerCase().includes(q) || String(r.note.label || '').toLowerCase().includes(q))
    .sort((a, b) => (b.note.updated || 0) - (a.note.updated || 0));

  const addNote = async () => {
    const kind = KINDS[kindIdx].kind;
    const id = normaliseId(kind, newId);
    if (!id) { setMsg(kind === 'app' ? 'App ID must be digits only.' : kind === 'page' ? 'Enter a store.steampowered.com or steamcommunity.com address (not login, checkout or account pages).' : 'Enter a 17-digit SteamID64 or the number from a friend code.'); return; }
    if (!newText.trim()) { setMsg('Write a note first.'); return; }
    const r = await store.save(`${kind}:${id}`, newText, '');
    if (r.ok) { setMsg('Saved.'); setNewId(''); setNewText(''); } else setMsg(`${r.error}${r.detail ? ': ' + r.detail : ''}`);
  };

  const copyReport = async () => {
    const json = JSON.stringify(diag.report(), null, 2);
    try { await navigator.clipboard.writeText(json); setMsg(`Copied ${diag.seen.size} entries.`); }
    catch (e) { console.log(`[${PLUGIN}] diagnostics report`, json); setMsg('Clipboard blocked; report written to the console.'); }
  };

  const children = [];

  children.push(h(Field, { key: 'about', label: 'More Notes', description: 'Private notes on people and games.' }));

  if (store.status === 'loading' || store.status === 'idle') {
    children.push(h(Field, { key: 'loading', label: 'Loading notes…' }));
  } else if (store.status === 'error') {
    children.push(h(Field, { key: 'error', label: 'Could not load notes', description: `${store.error.code}${store.error.detail ? ': ' + store.error.detail : ''}` }));
    children.push(action({ key: 'retry', label: 'Try again', onClick: () => store.load() }));
  }

  // Note tab appearance
  const st = store.settings;
  const pick = (opts, value) => Math.max(0, opts.findIndex(o => o.value === value));
  const dropdown = (opts, value, onPick) => h(Dropdown, {
    rgOptions: opts.map(o => ({ data: o.data, label: o.label })),
    selectedOption: pick(opts, value),
    strDefaultLabel: opts[pick(opts, value)].label,
    onChange: o => onPick(opts.find(x => x.data === o.data)),
  });

  children.push(h(Field, { key: 'pill-head', label: 'Note tab', description: 'A small tab docked to the side of various pages. Click to open a box for writing notes. Open pages pick up changes when you switch back to them.' }));
  children.push(h(Field, { key: 'pill-on', label: 'Show the tab' }, h(Toggle, { value: st.pill, onChange: v => store.saveSettings({ pill: v }) })));
  const edge = edgeOf(st.facing);
  const bar = edge === 'a';
  children.push(h(Field, { key: 'pill-facing', label: 'Facing', description: 'Direction' }, dropdown(FACING_OPTIONS, st.facing, o => store.saveSettings({ facing: o.value }))));
  if (bar) {
    // the address-bar option replaces the edge tab: the edge controls are disabled and hidden
    children.push(h(Field, { key: 'bar-status', label: 'Address bar button status', description: urlbar.status }));
  } else {
    if (edge === 'c') children.push(h(Field, { key: 'pill-offset-note', label: 'Offset (all tabs)', description: 'Corners ignore offset.' }));
    else children.push(h(SliderField, { key: 'pill-offset', label: edge === 'v' ? 'Up/down offset (all tabs)' : 'Left/right offset (all tabs)', value: st.vertical - 50, min: -OFFSET_LIMIT, max: OFFSET_LIMIT, step: 1, showValue: true, valueSuffix: '%', onChange: v => store.saveSettings({ vertical: 50 + v }) }));
    children.push(h(Field, { key: 'pill-place', label: 'Final location', description: 'A copy of the tab icon on the edge or corner it will sit on. Shapes other than the dot bend to follow a corner.' }));
    children.push(h('div', { key: 'pill-place-box', style: { padding: '4px 0 14px' } }, h(PlacementPreview, { st })));
  }
  children.push(h(Field, { key: 'pill-shape', label: 'Shape' }, dropdown(SHAPE_OPTIONS, st.shape, o => store.saveSettings({ shape: o.value }))));
  if (!bar) children.push(h(Field, { key: 'pill-size', label: 'Size' }, dropdown(SIZE_OPTIONS, st.size, o => store.saveSettings({ size: o.value }))));
  children.push(h(ColourRow, { key: 'pill-colours' }));
  if (!bar) {
    children.push(h(Field, { key: 'libdock', label: 'Show the tab in the Library', description: 'A note tab over the Library window holding a note for the Library. It hides while a web page is showing.' },
      h(Toggle, { value: st.libdock, onChange: v => store.saveSettings({ libdock: v }) })));
    if (st.libdock) children.push(h(Field, { key: 'libdock-status', label: 'Library tab status', description: libdock.status }));
  }
  children.push(h(Field, { key: 'libtab', label: 'Notes tab on game pages', description: "Adds a Notes tab to the tab row of a game's library page, next to Achievements. Takes effect the next time a game page opens." },
    h(Toggle, { value: st.libtab, onChange: v => store.saveSettings({ libtab: v }) })));
  if (SHOW_DIAGNOSTICS && st.libtab) children.push(h(Field, { key: 'libtab-status', label: 'Game page tab status', description: libtab.describe() }));
  children.push(h(Field, { key: 'pill-inline', label: 'Also show a note line under titles', description: 'The older inline note under the game or persona name. List pages (friends, wishlist) always show per-row notes.' },
    h(Toggle, { value: st.inline, onChange: v => store.saveSettings({ inline: v }) })));
  if (store.settingsError) children.push(h(Field, { key: 'pill-err', label: 'Could not save appearance', description: store.settingsError }));

  // Automatic backup outside the plugin
  const bk = store.backupInfo;
  const shownFolder = folderText === null ? (st.backupfile || st.backupdir) : folderText;
  const shownSnap = snapText === null ? st.snapdir : snapText;
  const restoreRow = (key, which, idle, armed) => action({
    key, label: confirmRestore === which ? armed : idle,
    onClick: () => { if (confirmRestore !== which) { setConfirmRestore(which); return; } setConfirmRestore(''); store.restoreBackup(which); },
  });
  children.push(h(Field, { key: 'bk-head', label: 'Automatic backup', description: "Your notes and settings are kept in Steam's config folder, outside the plugin, so updating or reinstalling the plugin never touches them. A second copy, updated on every change, with one backup per weekday, in the MoreNotes folder the plugin creates within your Documents folder (or a folder you choose below), along with a readable Notes.txt. If the main file goes missing or is damaged, it is restored from the copy automatically." }));
  children.push(h(Field, { key: 'bk-on', label: 'Keep a second copy' }, h(Toggle, { value: st.backup, onChange: v => { store.saveSettings({ backup: v }); setTimeout(() => store.refreshBackup(), 700); } })));
  children.push(h(TextField, { key: 'bk-dir', value: shownFolder, placeholder: (bk && bk.default_file) ? 'Default file path (' + bk.default_file + ') or folder path (' + bk.default_dir + ')' : 'Default file path or folder path', onChange: e => setFolderText(e.target.value) }));
  const typedPath = String(shownFolder || '').trim();
  if (typedPath) {
    const asFile = /\.json$/i.test(typedPath) ? typedPath : typedPath.replace(/[\\/]+$/, '') + (/\\/.test(typedPath) && !/\//.test(typedPath) ? '\\' : '/') + 'MoreNotes_notes.json';
    children.push(h(Field, { key: 'bk-preview', label: 'The copy will be saved as', description: asFile }));
  }
  children.push(action({ key: 'bk-use', label: 'Use this path', onClick: () => store.setBackupPath(shownFolder) }));
  if (st.backupdir || st.backupfile) children.push(action({ key: 'bk-default', label: 'Use the default path', onClick: () => { setFolderText(''); store.setBackupPath(''); } }));
  children.push(h(TextField, { key: 'bk-snap', value: shownSnap, placeholder: (bk && bk.snap_dir) ? 'Default backup folder path (' + bk.snap_dir + ')' : 'Default backup folder path', onChange: e => setSnapText(e.target.value) }));
  children.push(action({ key: 'bk-use-snap', label: 'Use this backup folder', onClick: () => store.setSnapDir(shownSnap) }));
  if (st.snapdir) children.push(action({ key: 'bk-default-snap', label: 'Use the default backup folder', onClick: () => { setSnapText(''); store.setSnapDir(''); } }));
  children.push(h(Field, { key: 'bk-status', label: 'Backup status', description: backupStatus(bk) }));
  if (bk && bk.restored_from) children.push(h(Field, { key: 'bk-restored', label: 'Restored at start-up', description: `Notes were recovered from ${bk.restored_from} because the main file was missing or damaged.` }));
  if (store.backupMsg) children.push(h(Field, { key: 'bk-msg', label: store.backupMsg }));
  children.push(action({ key: 'bk-now', label: 'Back up now', onClick: () => store.backupNow() }));
  children.push(restoreRow('bk-restore', 'latest', 'Restore notes and settings from the backup copy', 'Click again to replace your notes with the backup copy'));
  children.push(restoreRow('bk-prev', 'previous', 'Undo: restore the latest backup from an earlier day', 'Click again to restore the earlier backup'));

  // Add a note by id
  children.push(h(Field, { key: 'add-kind', label: 'Add a note', description: 'Pick what the note is about, then enter its id.' },
    h(Dropdown, { rgOptions: KINDS.map(k => ({ data: k.data, label: k.label })), selectedOption: kindIdx, strDefaultLabel: KINDS[kindIdx].label, onChange: o => setKindIdx(o.data) })));
  children.push(h(TextField, { key: 'add-id', value: newId, placeholder: kindIdx === 1 ? 'App ID, e.g. 620' : kindIdx === 2 ? 'Address, e.g. store.steampowered.com/' : 'SteamID64 or friend code number', onChange: e => setNewId(e.target.value) }));
  children.push(h(TextField, { key: 'add-text', value: newText, placeholder: 'Note', onChange: e => setNewText(clampNote(e.target.value)) }));
  children.push(h(NoteCounter, { key: 'add-count', text: newText }));
  children.push(action({ key: 'add-go', label: 'Save note', onClick: addNote }));
  if (msg) children.push(h(Field, { key: 'msg', label: msg }));

  // Search + list
  children.push(h(TextField, { key: 'search', value: query, placeholder: `Search ${Object.keys(store.notes).length} notes…`, bShowClearAction: true, onChange: e => { setQuery(e.target.value); setLimit(PAGE_SIZE); } }));
  if (store.status === 'ready' && rows.length === 0) {
    children.push(h(Field, { key: 'empty', label: q ? 'No notes match.' : 'No notes yet.' }));
  }
  rows.slice(0, limit).forEach(({ key, note }) => {
    const d = describeKey(key);
    const title = `${d.kindLabel}: ${note.label || d.id}`;
    children.push(h(Field, { key: 'n-' + key, label: title, description: note.text || '', bottomSeparator: 'none' },
      h(Focusable, { style: { display: 'flex', gap: '8px' } },
        h(DialogButton, { onClick: () => { if (editingKey === key) { setEditingKey(''); } else { setEditingKey(key); setEditText(note.text || ''); } }, style: { minWidth: '80px' } }, editingKey === key ? 'Close' : 'Edit'),
        h(DialogButton, {
          onClick: async () => {
            if (confirmKey !== key) { setConfirmKey(key); return; }
            setConfirmKey('');
            const r = await store.remove(key);
            if (!r.ok) setMsg(`${r.error}${r.detail ? ': ' + r.detail : ''}`);
          },
          style: { minWidth: '80px' },
        }, confirmKey === key ? 'Confirm?' : 'Delete'))));
    if (editingKey === key) {
      children.push(h('div', { key: 'edit-' + key, style: { padding: '4px 0 12px' } },
        h(TextField, { value: editText, placeholder: 'Write a note…', onChange: e => setEditText(clampNote(e.target.value)) }),
        h(NoteCounter, { text: editText }),
        h(Focusable, { style: { display: 'flex', gap: '8px', marginTop: '6px' } },
          h(DialogButtonPrimary, {
            onClick: async () => {
              const r = await store.save(key, editText, note.label || '');
              if (r.ok) setEditingKey(''); else setMsg(`${r.error}${r.detail ? ': ' + r.detail : ''}`);
            },
            style: { minWidth: '100px' },
          }, 'Save'),
          h(DialogButton, { onClick: () => setEditingKey(''), style: { minWidth: '100px' } }, 'Cancel'))));
    }
  });
  if (rows.length > limit) {
    children.push(action({ key: 'more', label: `Show ${Math.min(PAGE_SIZE, rows.length - limit)} more`, onClick: () => setLimit(limit + PAGE_SIZE) }));
  }

  // Storage + diagnostics
  if (SHOW_DIAGNOSTICS) children.push(h(Field, { key: 'web-status', label: 'Store, community and profile pages', description: webStatusText(info) }));
  if (SHOW_DIAGNOSTICS) children.push(h(Field, { key: 'pagebridge', label: 'Page bridge for store and community pages (experimental)', description: 'Puts the notes script into store, community and profile pages from here, and answers its requests, when Millennium does not load the page script itself. Applies within a couple of seconds.' },
    h(Toggle, { value: st.pagebridge, onChange: v => store.saveSettings({ pagebridge: v }) })));
  if (SHOW_DIAGNOSTICS && st.pagebridge) children.push(h(Field, { key: 'pagebridge-status', label: 'Page bridge status', description: pageBridge.describe() }));
  children.push(h(Field, { key: 'storage', label: 'Notes file', description: info ? `${info.path} (${info.count} notes)` : 'Checking…' }));
  children.push(action({ key: 'reload', label: 'Reload notes', onClick: () => store.load() }));
  if (SHOW_DIAGNOSTICS) {
    children.push(h(Field, { key: 'diag', label: 'Collect friends/chat diagnostics', description: 'Developer option. Records Steam element names and id fields (never message text) so friends-list and chat notes can be added. Turn on, open your friends list and a chat, then copy the report.' },
      h(Toggle, { value: diagOn, onChange: v => { if (v) diag.start(); else diag.stop(); setDiagOn(diag.on); } })));
    if (diagOn) children.push(action({ key: 'diag-copy', label: 'Copy diagnostics report', onClick: copyReport }));
  }

  return h('div', { style: { display: 'flex', flexDirection: 'column' } }, children);
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------
const icon = h('svg', { width: 20, height: 20, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 2, strokeLinecap: 'round', strokeLinejoin: 'round' },
  h('path', { d: 'M5 3h10l4 4v14H5z' }), h('path', { d: 'M15 3v4h4' }), h('path', { d: 'M8 12h8M8 16h6' }));

// Side effects (patches, the Library tab, the docks). Runs once when the plugin loads.
function setup() {
  try { window.__moreNotes && window.__moreNotes.dispose && window.__moreNotes.dispose(); } catch (e) { /* previous instance */ }
  window.__moreNotes = {
    version: VERSION,
    store,
    diag,
    libtab,
    libdock,
    urlbar,
    pageBridge,
    openEditor,
    openColourPicker,
    dispose() { diag.stop(); libtab.stop(); libdock.stop(); urlbar.stop(); pageBridge.stop(); jsxHooks.teardown(); },
  };
  store.load(); // not awaited: a slow backend must not delay the plugin
  libdock.start();
  urlbar.start();
  pageBridge.start();
  // wait for Steam's services before patching its UI (never blocks the settings page)
  Promise.resolve()
    .then(() => (window.App && typeof window.App.WaitForServicesInitialized === 'function' ? window.App.WaitForServicesInitialized() : null))
    .catch(() => null)
    .then(() => libtab.start())
    .catch(e => console.warn(`[${PLUGIN}] the game-page Notes tab could not be set up`, e));
}

// What Millennium shows in its settings window.
function panel() {
  return { title: 'More Notes', icon, content: h(NotesManager) };
}
