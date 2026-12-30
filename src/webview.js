// More Notes webview script (Starlight): runs on Steam store/community web pages (plain DOM, no React).
// Adds a small "Add note" / note line to: store and community game pages, profile pages,
// friend blocks on community friend lists, and wishlist rows.
(function () {
  'use strict';
  if (!/^(store\.steampowered\.com|steamcommunity\.com)$/i.test(location.hostname)) return;
  if (window.__moreNotesWeb) return;
  window.__moreNotesWeb = true;

  var PLUGIN = 'MoreNotes';
  var notes = {};
  var loaded = false;
  var MAX_NOTE = 4000; // characters; the backend enforces the same limit
  function cpLen(s) { return Array.from(String(s || '')).length; }
  function clampNote(s) { var a = Array.from(String(s || '')); return a.length > MAX_NOTE ? a.slice(0, MAX_NOTE).join('') : String(s || ''); }
  function paintCount(el, text) {
    var n = cpLen(text);
    el.textContent = n + ' / ' + MAX_NOTE;
    el.className = el.className.replace(/\s*\b(warn|full)\b/g, '') + (n >= MAX_NOTE ? ' full' : n >= MAX_NOTE * 0.9 ? ' warn' : '');
  }

  var DEFAULTS = { pill: true, facing: 'right', vertical: 50, shape: 'pill', size: 'medium', color: '#1a9fff', inline: false, iconcolor: 'auto' };
  var settings = {};
  Object.keys(DEFAULTS).forEach(function (k) { settings[k] = DEFAULTS[k]; });
  var ENUMS = { facing: ['left', 'right', 'top', 'bottom', 'topleft', 'topright', 'bottomleft', 'bottomright', 'addressbar'], shape: ['pill', 'circle', 'square', 'tab'], size: ['small', 'medium', 'large'], iconcolor: ['auto', 'light', 'dark'] };

  function applySettings(a) {
    if (!a || typeof a !== 'object') return;
    if (typeof a.pill === 'boolean') settings.pill = a.pill;
    if (typeof a.inline === 'boolean') settings.inline = a.inline;
    Object.keys(ENUMS).forEach(function (k) { if (ENUMS[k].indexOf(a[k]) >= 0) settings[k] = a[k]; });
    if (a.facing === undefined && (a.side === 'left' || a.side === 'right')) settings.facing = a.side; // older versions
    var v = Number(a.vertical);
    if (isFinite(v)) settings.vertical = Math.max(0, Math.min(100, Math.round(v)));
    if (typeof a.color === 'string' && /^#[0-9a-fA-F]{6}$/.test(a.color)) settings.color = a.color.toLowerCase();
  }

  function parse(r) {
    if (typeof r === 'string') { try { return JSON.parse(r); } catch (e) { return { ok: false, error: 'bad_json' }; } }
    return r && typeof r === 'object' ? r : { ok: false, error: 'empty_reply' };
  }

  // Everything sent to the Lua backend is ONE plain string (a JSON document). Each call is written out literally
  // (`backend.get_all()`): the Starlight compiler rewrites literal `backend.<fn>(...)` calls, so they must not sit behind
  // a `typeof backend` test (the rewritten call would be skipped). Only if the call itself throws because this page has no
  // `backend` at all is the classic Millennium bridge tried; `via` records which route worked, for the settings window.
  // @call:begin
  var via = 'backend';
  function call(fn, args) {
    var keys = Object.keys(args || {});
    var request = !keys.length ? '' : (keys.length === 1 && keys[0] === 'json' && typeof args.json === 'string') ? args.json : JSON.stringify(args);
    var p;
    try {
      via = 'backend';
      switch (fn) {
        case 'get_all': p = backend.get_all(); break;
        case 'get_settings': p = backend.get_settings(); break;
        case 'set_note': p = backend.set_note(request); break;
        case 'web_report': p = backend.web_report(request); break;
        default: return Promise.reject(new Error('unknown backend function ' + fn));
      }
    } catch (e) {
      var missing = e && (e.name === 'ReferenceError' || /backend/i.test(String(e.message || '')));
      if (!missing) return Promise.reject(e);
      if (window.Millennium && typeof window.Millennium.callServerMethod === 'function') {
        try {
          via = 'Millennium.callServerMethod';
          p = window.Millennium.callServerMethod('more-notes', fn, request ? { request: request } : {});
        } catch (e2) { return Promise.reject(e2); }
      } else {
        return Promise.reject(new Error('this page has no backend bridge (' + String((e && e.message) || e) + ')'));
      }
    }
    return Promise.resolve(p).then(parse);
  }
  // @call:end

  // Where this script got to, for the page (data-more-notes on <html>), the console and the settings window.
  var reported = false;
  function note(state, detail) {
    try { document.documentElement.setAttribute('data-more-notes', state + (detail ? ': ' + String(detail).slice(0, 80) : '')); } catch (e) { /* no document yet */ }
  }
  function report(ok, error) {
    if (reported && ok === false) return; // one failure report is enough
    reported = true;
    try {
      call('web_report', { ok: ok, error: error ? String((error && error.message) || error) : '', host: location.hostname, path: location.pathname, via: via })
        .catch(function () { /* the backend is what is unreachable: the page attribute and console still say so */ });
    } catch (e) { /* ignore */ }
  }

  // ------------------------------------------------------------------ styles
  function addStyles() {
    if (document.getElementById('morenotes-style')) return;
    var s = document.createElement('style');
    s.id = 'morenotes-style';
    s.textContent =
      '.morenotes{font-size:12px;line-height:1.4;margin:4px 0;color:#c6d4df;max-width:100%;text-align:left;text-transform:none;letter-spacing:0}' +
      '.morenotes a{color:#67c1f5;text-decoration:none;cursor:pointer}' +
      '.morenotes a:hover{color:#fff}' +
      '.morenotes-text{display:inline-block;max-width:100%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;vertical-align:bottom}' +
      '.morenotes textarea{display:block;width:100%;box-sizing:border-box;min-height:56px;padding:6px;margin-bottom:4px;' +
      'background:rgba(0,0,0,.35);color:#fff;border:1px solid #3a4a5c;border-radius:2px;font:inherit;resize:vertical}' +
      '.morenotes-actions a{margin-right:12px}' +
      '.morenotes-err{color:#e24c4c;margin-top:2px}' +
      '.morenotes-count{text-align:right;font-size:11px;opacity:.75;margin:-2px 0 4px}' +
      '.morenotes-count.warn{color:#e8b24a;opacity:1}.morenotes-count.full{color:#e24c4c;opacity:1}';
    (document.head || document.documentElement).appendChild(s);
  }

  // ------------------------------------------------------------------ chip
  function clear(el) { while (el.firstChild) el.removeChild(el.firstChild); }

  function link(text, title, onClick, cls) {
    var a = document.createElement('a');
    a.href = '#';
    a.textContent = text;
    if (title) a.title = title;
    if (cls) a.className = cls;
    a.addEventListener('click', function (e) { e.preventDefault(); e.stopPropagation(); onClick(e); });
    return a;
  }

  function showView(root) {
    var key = root.getAttribute('data-morenotes-key');
    var label = root.getAttribute('data-morenotes-label') || '';
    root.removeAttribute('data-morenotes-editing');
    clear(root);
    var n = notes[key];
    if (n && n.text) {
      root.appendChild(link('Note: ' + n.text, n.text, function () { showEdit(root, key, label); }, 'morenotes-text'));
    } else {
      root.appendChild(link('+ Add note', 'Add a private note', function () { showEdit(root, key, label); }));
    }
  }

  function refreshAll(key) {
    var all = document.querySelectorAll('.morenotes[data-morenotes-key="' + key + '"]');
    for (var i = 0; i < all.length; i++) {
      if (!all[i].hasAttribute('data-morenotes-editing')) showView(all[i]);
    }
    if (dock) dock.refresh();
  }

  function showEdit(root, key, label) {
    root.setAttribute('data-morenotes-editing', '1');
    clear(root);
    var existing = notes[key];
    var ta = document.createElement('textarea');
    ta.value = (existing && existing.text) || '';
    ta.placeholder = 'Private note';
    var counter = document.createElement('div');
    counter.className = 'morenotes-count';
    paintCount(counter, ta.value);
    ta.addEventListener('input', function () {
      var c = clampNote(ta.value);
      if (c !== ta.value) ta.value = c;
      paintCount(counter, ta.value);
    });
    var err = document.createElement('div');
    err.className = 'morenotes-err';

    function stop(e) { e.stopPropagation(); }
    ['click', 'mousedown', 'mouseup', 'keyup', 'keypress'].forEach(function (t) { root.addEventListener(t, stop); });

    function commit(text) {
      err.textContent = '';
      call('set_note', { key: key, text: text, label: label }).then(function (r) {
        if (!r.ok) { err.textContent = (r.error || 'failed') + (r.detail ? ': ' + r.detail : ''); return; }
        var clean = String(text || '').trim();
        if (!clean) delete notes[key];
        else notes[key] = { text: clampNote(clean), label: label, updated: Math.floor(Date.now() / 1000) };
        showView(root);
        refreshAll(key);
      }, function (e) { err.textContent = 'backend_unreachable: ' + (e && e.message ? e.message : e); });
    }

    ta.addEventListener('keydown', function (e) {
      e.stopPropagation();
      if (e.key === 'Escape') { showView(root); }
      else if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); commit(ta.value); }
    });

    var actions = document.createElement('div');
    actions.className = 'morenotes-actions';
    actions.appendChild(link('Save', 'Ctrl+Enter', function () { commit(ta.value); }));
    if (existing) actions.appendChild(link('Delete', '', function () { commit(''); }));
    actions.appendChild(link('Cancel', 'Esc', function () { showView(root); }));

    root.appendChild(ta);
    root.appendChild(counter);
    root.appendChild(actions);
    root.appendChild(err);
    ta.focus();
  }

  function makeChip(key, label, role) {
    var root = document.createElement('div');
    root.className = 'morenotes';
    root.setAttribute('data-morenotes-role', role || 'list');
    root.setAttribute('data-morenotes-key', key);
    root.setAttribute('data-morenotes-label', (label || '').slice(0, 120));
    showView(root);
    return root;
  }

  // ------------------------------------------------------------------ scanners
  function text(el) { return el ? (el.textContent || '').replace(/\s+/g, ' ').trim() : ''; }

  function placeAfter(anchor, key, label) {
    if (!anchor || !anchor.parentNode) return;
    var next = anchor.nextElementSibling;
    if (next && next.classList && next.classList.contains('morenotes')) return;
    anchor.parentNode.insertBefore(makeChip(key, label, 'subject'), anchor.nextSibling);
  }

  function placeInside(container, key, label) {
    if (!container) return;
    if (container.querySelector(':scope > .morenotes')) return;
    container.appendChild(makeChip(key, label));
  }

  function appIdFromPath() {
    var m = location.pathname.match(/^\/app\/(\d+)/);
    return m ? m[1] : null;
  }

  function scanApp() {
    if (!settings.inline) return;
    var id = appIdFromPath();
    if (!id) return;
    var title = document.getElementById('appHubAppName') || document.querySelector('.apphub_AppName');
    if (title) placeAfter(title, 'app:' + id, text(title));
  }

  function profileSteamId() {
    try { if (window.g_rgProfileData && /^\d{17}$/.test(String(window.g_rgProfileData.steamid))) return String(window.g_rgProfileData.steamid); } catch (e) { /* ignore */ }
    var p = location.pathname.match(/^\/profiles\/(\d{17})/);
    if (p) return p[1];
    var m = document.documentElement.innerHTML.match(/"steamid"\s*:\s*"(\d{17})"/);
    return m ? m[1] : null;
  }

  function scanProfile() {
    if (!settings.inline) return;
    if (!/^\/(id|profiles)\/[^/]+\/?$/.test(location.pathname)) return;
    var anchor = document.querySelector('.profile_header_centered_persona') || document.querySelector('.profile_header_summary');
    if (!anchor) return;
    var id = profileSteamId();
    if (!id) return;
    placeAfter(anchor, 'user:' + id, text(document.querySelector('.actual_persona_name')));
  }

  function scanFriends() {
    var blocks = document.querySelectorAll('.friend_block_v2[data-steamid]');
    for (var i = 0; i < blocks.length; i++) {
      var id = blocks[i].getAttribute('data-steamid');
      if (!/^\d{17}$/.test(id || '')) continue;
      var content = blocks[i].querySelector('.friend_block_content') || blocks[i];
      var first = content.firstChild;
      var name = first && first.nodeType === 3 ? first.nodeValue.trim() : '';
      placeInside(content, 'user:' + id, name);
    }
  }

  function appIdOfHref(href) {
    var m = (href || '').match(/\/app\/(\d+)/);
    return m ? m[1] : null;
  }

  function scanWishlist() {
    if (!/^\/wishlist/.test(location.pathname)) return;
    var links = document.querySelectorAll('a[href*="/app/"]');
    for (var i = 0; i < links.length; i++) {
      var id = appIdOfHref(links[i].getAttribute('href'));
      if (!id) continue;
      var row = links[i];
      for (var depth = 0; depth < 6 && row.parentElement && row.parentElement !== document.body; depth++) {
        var others = row.parentElement.querySelectorAll('a[href*="/app/"]');
        var single = true;
        for (var j = 0; j < others.length; j++) {
          var other = appIdOfHref(others[j].getAttribute('href'));
          if (other && other !== id) { single = false; break; }
        }
        if (!single) break;
        row = row.parentElement;
      }
      if (row.querySelector('.morenotes')) continue;
      var img = links[i].querySelector('img');
      var name = text(links[i]) || (img && img.alt) || '';
      row.appendChild(makeChip('app:' + id, name));
    }
  }


  // ------------------------------------------------------------------ pill
  // The docked note tab itself is shared with the Library overlay in the client (shared/dock.js).
  /* @shared:dock */

  var dock = null;
  function getDock() {
    if (!dock) {
      dock = createDock({
        id: 'morenotes-pill',
        doc: document,
        settings: function () { return settings; },
        saved: function (key) { var n = notes[key]; return (n && n.text) || ''; },
        save: saveNote
      });
    }
    return dock;
  }

  function saveNote(key, text, label, cb) {
    call('set_note', { key: key, text: text, label: label || '' }).then(function (r) {
      if (r.ok) {
        var clean = String(text || '').trim();
        if (!clean) delete notes[key];
        else notes[key] = { text: clampNote(clean), label: label || '', updated: Math.floor(Date.now() / 1000) };
        refreshAll(key);
      }
      cb(r);
    }, function (e) { cb({ ok: false, error: 'backend_unreachable', detail: e && e.message ? e.message : String(e) }); });
  }

  // Pages with no single game or person (store front page, search, wishlist, friend lists...) get a note of their own,
  // keyed by address. Payment/login/account pages are left alone.
  var EXCLUDED_PATHS = /^\/(login|join|checkout|cart|account|steamguard|twofactor)(\/|$)/i;
  function pagePathId(host, pathname) {
    var p = String(pathname || '/');
    if (p.length > 1) p = p.replace(/\/+$/, '');
    if (!p) p = '/';
    return (String(host).toLowerCase() + p).replace(/[^A-Za-z0-9_.\-\/~]/g, '_').slice(0, 100);
  }

  var profileIdCache = null;
  function subject() {
    var id = appIdFromPath();
    if (id) {
      var t = document.getElementById('appHubAppName') || document.querySelector('.apphub_AppName');
      var name = text(t) || document.title.replace(/\s+on Steam\s*$/, '').replace(/^.*?::\s*/, '');
      return { key: 'app:' + id, label: name.slice(0, 120) };
    }
    if (/^\/(id|profiles)\/[^/]+\/?$/.test(location.pathname) &&
        (document.querySelector('.profile_header_centered_persona') || document.querySelector('.profile_header_summary'))) {
      if (!profileIdCache || profileIdCache.path !== location.pathname) profileIdCache = { path: location.pathname, id: profileSteamId() };
      if (profileIdCache.id) return { key: 'user:' + profileIdCache.id, label: text(document.querySelector('.actual_persona_name')).slice(0, 120) };
    }
    if (EXCLUDED_PATHS.test(location.pathname)) return null;
    return { key: 'page:' + pagePathId(location.hostname, location.pathname), label: text({ textContent: document.title }).slice(0, 120) };
  }

  function scanPill() {
    var sub = subject();
    // the address-bar option replaces the edge tab on web pages (the client puts its button in the address bar)
    if (!settings.pill || settings.facing === 'addressbar' || !sub) { if (dock) dock.hide(); return; }
    getDock().show(sub);
  }

  function removeInlineSubjects() {
    var all = document.querySelectorAll('.morenotes[data-morenotes-role="subject"]');
    for (var i = 0; i < all.length; i++) if (all[i].parentNode) all[i].parentNode.removeChild(all[i]);
  }

  function scan() {
    if (!loaded) return;
    try {
      if (!settings.inline) removeInlineSubjects();
      scanApp(); scanProfile(); scanFriends(); scanWishlist(); scanPill();
    }
    catch (e) { console.warn('[' + PLUGIN + '] scan failed', e); }
  }

  // ------------------------------------------------------------------ start
  var timer = 0;
  function schedule() { clearTimeout(timer); timer = setTimeout(scan, 250); }

  // A small red notice on the page itself when the notes cannot be loaded, so a failure never has to be dug out of logs.
  function showProblem(msg) {
    try {
      var host = document.body || document.documentElement;
      if (!host || document.getElementById('morenotes-problem')) return;
      var box = document.createElement('div');
      box.id = 'morenotes-problem';
      box.style.cssText = 'position:fixed;right:12px;bottom:12px;z-index:2147483647;max-width:320px;padding:8px 28px 8px 10px;border-radius:8px;border:1px solid #7a2a35;background:#2a0f14;color:#ffd7d7;font:12px/1.4 Arial,sans-serif;box-shadow:0 4px 16px rgba(0,0,0,.5)';
      box.textContent = 'More Notes could not load your notes on this page: ' + String(msg).slice(0, 160);
      var x = document.createElement('span');
      x.textContent = '\u00d7'; x.style.cssText = 'position:absolute;top:2px;right:8px;cursor:pointer;font-size:16px';
      x.addEventListener('click', function () { box.remove(); });
      box.appendChild(x);
      host.appendChild(box);
      setTimeout(function () { try { box.remove(); } catch (e) { /* already gone */ } }, 30000);
    } catch (e) { /* the notice is a courtesy */ }
  }

  // The page waits this long for the backend to answer before counting it as a failure (tests shorten it).
  function replyTimeout() { var t = window.__moreNotesWebTest; return t && t.timeout ? t.timeout : 8000; }
  function retryDelay(n) { var t = window.__moreNotesWebTest; return t && t.retry ? t.retry : n * 1500; }

  function start() {
    addStyles();
    note('attached');
    console.log('[' + PLUGIN + '] webview script attached to ' + location.hostname + location.pathname);
    var attempts = 0;
    (function tryLoad() {
      var timer;
      var timeout = new Promise(function (_, reject) {
        timer = setTimeout(function () { reject(new Error('no reply from the backend after ' + Math.round(replyTimeout() / 1000) + ' s')); }, replyTimeout());
      });
      Promise.race([call('get_all'), timeout]).then(function (r) {
        clearTimeout(timer);
        if (r.ok && r.notes && typeof r.notes === 'object') {
          notes = Array.isArray(r.notes) ? {} : r.notes; applySettings(r.settings); loaded = true; scan();
          note('ready'); report(true, '');
        } else throw new Error(r.error || 'load_failed');
      }).catch(function (e) {
        clearTimeout(timer);
        attempts++;
        var msg = e && e.message ? e.message : String(e);
        note('error', msg);
        if (attempts < 4) setTimeout(tryLoad, retryDelay(attempts));
        else { console.warn('[' + PLUGIN + '] could not load notes:', msg); showProblem(msg); report(false, msg); }
      });
    })();
    function refreshSettings() {
      if (!loaded) return;
      call('get_settings').then(function (r) { if (r.ok) { applySettings(r.settings); scan(); } }, function () { /* keep current look */ });
    }
    window.addEventListener('focus', refreshSettings);
    document.addEventListener('visibilitychange', function () { if (document.visibilityState === 'visible') refreshSettings(); });
    try {
      new MutationObserver(schedule).observe(document.documentElement, { childList: true, subtree: true });
    } catch (e) { /* observer unavailable */ }
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start);
  else start();
})();
