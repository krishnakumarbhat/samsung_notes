'use strict';
/* Recall — offline question bank, flow-state ratings and mobile sync.
 *
 * The bank is deliberately decoupled from the exam engine in workstation.js:
 * questions are pre-generated on the host, cached in IndexedDB, and answered
 * either online (POST /api/sync/push_reviews) or entirely offline (the review
 * waits in IndexedDB and is uploaded on the next connection).
 *
 * Public surface (used by inline markup in index.html):
 *   bank.activate()          load the queue when the tab becomes visible
 *   bank.toggleTravel()      switch the commute filter
 *   bank.openSync()          open the sync modal
 *   bank.closeSync()
 *   bank.generate(n)         ask the host factory for more questions
 *   bank.syncMobile()        pull a deck into IndexedDB
 *   bank.downloadDeck()      save a deck file for manual transfer
 *   bank.uploadProgress(f)   import reviews (or a deck) from a file
 */
const bank = (() => {
  const DB_NAME = 'recall-offline';
  const DB_VERSION = 2;
  const GRADE = { 1: 4, 2: 3, 3: 3, 4: 2, 5: 1 };
  // Mirrors engine.fsrs_bridge.grade_for_review: the outcome decides the grade.
  function gradeFor(flowRating, correct) {
    return correct ? Math.max(2, GRADE[flowRating]) : 1;
  }
  const RATING_LABELS = {
    1: ['😴', 'Too Easy'], 2: ['😌', 'Comfortable'], 3: ['⚡', 'Flow State'],
    4: ['🧗', 'Challenging'], 5: ['🤯', 'Overwhelmed']
  };
  const TYPE_LABEL = {
    INTUITION: 'Intuition', CALCULATION_STEP: 'Calculation', ADVERSARIAL_TRAP: 'Trap',
    SYSTEM_APPLICATION: 'System'
  };
  const TYPE_ORDER = ['INTUITION', 'CALCULATION_STEP', 'ADVERSARIAL_TRAP', 'SYSTEM_APPLICATION'];

  const B = {
    mode: readTravel() ? 'travel' : 'all',
    session: localStorage.getItem('recall.session') || 'web-' + shortId(),
    deviceId: null,
    queue: [], pos: 0, current: null, answered: false,
    askedAt: 0, busy: false, offline: false, lastStats: null, pollTimer: null, savedAt: 0,
    savingOffline: false, lastOfflineAttempt: 0,
    order: [0, 1, 2, 3], elo: null,
    grounded: readGrounded(),
    scope: readScope(), catalog: [], catalogTotal: 0, catalogTravel: 0,
    catalogOffline: false, catalogError: '',
    sync: { running: false, lastSuccess: null, pending: 0, blocked: 0, error: '', timer: null,
      lastHeartbeat: 0, presence: [] }
  };
  // Keep one session id per device so momentum and the daily seed survive reloads.
  try { localStorage.setItem('recall.session', B.session); } catch (_) { /* private mode */ }

  /* ---------- tiny helpers ---------- */
  function $(selector) { return document.querySelector(selector); }
  function shortId() {
    try { return crypto.randomUUID().slice(0, 12); } catch (_) {
      return Math.random().toString(36).slice(2, 14);
    }
  }
  function deviceId() {
    try {
      let id = localStorage.getItem('recall.device_id');
      if (!id) {
        try { id = crypto.randomUUID(); } catch (_) { id = 'dev-' + shortId() + '-' + Date.now().toString(36); }
        localStorage.setItem('recall.device_id', id);
      }
      return id;
    } catch (_) {
      return 'dev-' + shortId();
    }
  }
  function num(value, fallback) {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : (fallback ?? 0);
  }
  /* One line that says what failed and what the learner can do about it. */
  function errorText(error) {
    if (!error) return 'Unknown error.';
    if (error.network) {
      return navigator.onLine === false
        ? 'This device is offline.'
        : 'Can’t reach your laptop.';
    }
    return String(error.message || error);
  }
  function readScope() {
    try {
      const raw = JSON.parse(localStorage.getItem('recall.scope') || 'null');
      if (raw && raw.kind === 'concept' && raw.folder && raw.concept) {
        return { kind: 'concept', folder: String(raw.folder), concept: String(raw.concept),
          label: String(raw.label || raw.folder + ' › ' + raw.concept) };
      }
      if (raw && raw.kind === 'folder' && raw.folder) {
        return { kind: 'folder', folder: String(raw.folder), concept: '',
          label: String(raw.label || raw.folder) };
      }
    } catch (_) { /* private mode or old value */ }
    return { kind: 'all', folder: '', concept: '', label: 'All folders' };
  }
  function saveScope() {
    try { localStorage.setItem('recall.scope', JSON.stringify(B.scope)); } catch (_) { /* private mode */ }
  }
  /* Legacy rows have page_num 0: never fabricate a page fragment for them. */
  function pageLabel(page) {
    if (page === undefined || page === null || page === '') return '';
    return num(page) > 0 ? ' · p.' + num(page) : ' · Page not verified';
  }
  /* Display-only: hide generated UUID suffixes; requests keep the exact id. */
  function displayConcept(conceptId) {
    const exact = String(conceptId || '');
    // Same rules as engine/graph.py: hide file ids, timestamps and underscores.
    const clean = exact.replace(/__[0-9a-f]{8}-[0-9a-f-]{20,}$/i, '').replace(/_\d{9}_\d{4}$/, '')
      .replace(/\d{2}_\d{2}_\d{4}_\d+_[AP]M$/, '').replace(/-\d{10}$|_?compressed$/, '')
      .replace(/[_\s]+/g, ' ').trim();
    return clean ? clean[0].toUpperCase() + clean.slice(1) : 'Untitled note';
  }
  function matchesScope(item) {
    const scope = B.scope;
    if (scope.kind === 'all') return true;
    const topic = String(item.topic_folder || '(unfiled)');
    if (topic !== scope.folder && !topic.startsWith(scope.folder + '/')) return false;
    if (scope.kind === 'concept') return String(item.concept_id || '') === scope.concept;
    return true;
  }
  function readGrounded() {
    try { return localStorage.getItem('recall.grounded') === '1'; } catch (_) { return false; }
  }
  function matchesGrounded(item) {
    return String(item.evidence_quote || '').trim() !== '';
  }
  /* Online the host applies grounded_only; the cached deck re-filters locally. */
  function matchesView(item, local) {
    if (!matchesScope(item)) return false;
    if (local && B.grounded && !matchesGrounded(item)) return false;
    return true;
  }
  function esc(value) {
    return String(value ?? '').replace(/[&<>"']/g,
      c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }
  /* Escape first, then re-introduce a deliberately small markup subset. */
  function rich(text) {
    return esc(text)
      .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
      .replace(/`([^`]+)`/g, '<code>$1</code>')
      .replace(/\n{2,}/g, '</p><p>')
      .replace(/\n/g, '<br>');
  }
  function math(root) {
    if (typeof window.renderMath === 'function') window.renderMath(root);
  }
  function notice(text, bad) {
    const el = $('#banknotice');
    if (!el) return;
    el.textContent = text || '';
    el.classList.toggle('bad', !!bad);
  }
  window.recallToast = toast;
  function toast(text) {
    const el = $('#toast');
    if (!el) return;
    el.textContent = text;
    el.classList.add('show');
    clearTimeout(toast._timer);
    toast._timer = setTimeout(() => el.classList.remove('show'), 3200);
  }

  async function request(path, body, method) {
    const controller = new AbortController();
    const deadline = setTimeout(() => controller.abort(), 6000);
    const init = body === undefined
      ? { method: method || 'GET' }
      : { method: method || 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) };
    let response, payload = null;
    try {
      response = await fetch(path, { ...init, signal: controller.signal });
      try { payload = await response.json(); } catch (_) { /* non-JSON */ }
    } catch (cause) {
      const error = new Error('Fetch failed for ' + path);
      error.network = true;
      error.cause = cause;
      throw error;
    } finally {
      clearTimeout(deadline);
    }
    if (response.status === 401) {
      notice('This device is not paired with the laptop. Open /pair and enter the pairing code.', true);
    }
    if (!response.ok) {
      const detail = payload && (payload.detail || payload.error);
      const hint = response.status >= 500
        ? ' The host hit an internal error; retry once the server log shows the cause.'
        : '';
      throw new Error((typeof detail === 'string' ? detail : `HTTP ${response.status} for ${path}`) + hint);
    }
    return payload || {};
  }

  /* ---------- IndexedDB ---------- */
  function db() {
    return new Promise((resolve, reject) => {
      if (!('indexedDB' in window)) { reject(new Error('IndexedDB unavailable')); return; }
      const open = indexedDB.open(DB_NAME, DB_VERSION);
      open.onupgradeneeded = () => {
        const database = open.result;
        if (!database.objectStoreNames.contains('deck')) database.createObjectStore('deck', { keyPath: 'id' });
        if (!database.objectStoreNames.contains('reviews')) database.createObjectStore('reviews', { keyPath: 'client_id' });
        if (!database.objectStoreNames.contains('meta')) database.createObjectStore('meta', { keyPath: 'key' });
        if (!database.objectStoreNames.contains('game_scores')) database.createObjectStore('game_scores', { keyPath: 'client_id' });
      };
      open.onsuccess = () => resolve(open.result);
      open.onerror = () => reject(open.error);
    });
  }

  async function idbWrite(store, rows, clearFirst) {
    const database = await db();
    return new Promise((resolve, reject) => {
      const tx = database.transaction(store, 'readwrite');
      const target = tx.objectStore(store);
      if (clearFirst) target.clear();
      for (const row of rows) target.put(row);
      tx.oncomplete = () => { database.close(); resolve(rows.length); };
      tx.onerror = () => { database.close(); reject(tx.error); };
    });
  }

  async function idbRead(store) {
    const database = await db();
    return new Promise((resolve, reject) => {
      const tx = database.transaction(store, 'readonly');
      const target = tx.objectStore(store);
      const all = target.getAll();
      all.onsuccess = () => { database.close(); resolve(all.result || []); };
      all.onerror = () => { database.close(); reject(all.error); };
    });
  }

  async function idbDelete(store, keys) {
    const database = await db();
    return new Promise((resolve, reject) => {
      const tx = database.transaction(store, 'readwrite');
      const target = tx.objectStore(store);
      keys.forEach(key => target.delete(key));
      tx.oncomplete = () => { database.close(); resolve(); };
      tx.onerror = () => { database.close(); reject(tx.error); };
    });
  }

  async function remember(key, value) {
    try { await idbWrite('meta', [{ key, value }]); } catch (_) { /* cache is best effort */ }
    try { localStorage.setItem('recall.' + key, JSON.stringify(value)); } catch (_) { /* quota */ }
  }

  async function recall(key, fallback) {
    try {
      const rows = await idbRead('meta');
      const hit = rows.find(row => row.key === key);
      if (hit) return hit.value;
    } catch (_) { /* fall through */ }
    try {
      const raw = localStorage.getItem('recall.' + key);
      return raw ? JSON.parse(raw) : fallback;
    } catch (_) { return fallback; }
  }

  /* ---------- travel mode ---------- */
  function readTravel() {
    try {
      if (new URLSearchParams(location.search).get('travel') === '1') return true;
      return localStorage.getItem('recall.travel') === '1';
    } catch (_) { return false; }
  }

  function syncTravelButton() {
    const button = $('#traveltoggle');
    if (!button) return;
    button.setAttribute('aria-pressed', B.mode === 'travel' ? 'true' : 'false');
    button.classList.toggle('on', B.mode === 'travel');
    document.body.classList.toggle('travel-mode', B.mode === 'travel');
    const label = $('#traveltxt');
    if (label) label.textContent = B.mode === 'travel' ? 'Travel mode' : 'Travel / Commute';
  }

  async function toggleTravel() {
    B.mode = B.mode === 'travel' ? 'all' : 'travel';
    try { localStorage.setItem('recall.travel', B.mode === 'travel' ? '1' : '0'); } catch (_) { /* private mode */ }
    syncTravelButton();
    B.queue = []; B.pos = 0;
    if ($('#p-bank') && !$('#p-bank').classList.contains('on')) showTab('bank');
    await loadQueue();
    toast(B.mode === 'travel'
      ? 'Travel mode on — paper calculations postponed 24 h (no memory penalty)'
      : 'Desk mode on — full question bank');
  }

  /* ---------- randomisation ---------- */
  function daySalt() {
    return Number(new Date().toISOString().slice(0, 10).replace(/-/g, ''));
  }
  function mix(value, salt) {
    // 32-bit integer hash: a stable per-day shuffle key for offline ordering.
    let h = (value ^ salt) >>> 0;
    h = Math.imul(h ^ (h >>> 16), 0x45d9f3b) >>> 0;
    h = Math.imul(h ^ (h >>> 16), 0x45d9f3b) >>> 0;
    return (h ^ (h >>> 16)) >>> 0;
  }
  function shuffledOrder(count) {
    // Fisher-Yates: option positions change on every showing, so the place of
    // the right answer can never be memorised.
    const order = Array.from({ length: count }, (_, index) => index);
    for (let i = order.length - 1; i > 0; i -= 1) {
      const j = Math.floor(Math.random() * (i + 1));
      [order[i], order[j]] = [order[j], order[i]];
    }
    return order;
  }

  /* ---------- Elo panel ---------- */
  function renderElo(snapshot) {
    const box = $('#elopanel');
    if (!box || !snapshot || !snapshot.overall) return;
    B.elo = snapshot;
    try { localStorage.setItem('recall.elo', JSON.stringify(snapshot)); } catch (_) { /* quota */ }
    const o = snapshot.overall;
    const change = o.change_today;
    const trend = change === null || change === undefined ? ''
      : `<span class="elodelta ${change >= 0 ? 'up' : 'down'}">${change >= 0 ? '▲' : '▼'} ${Math.abs(change).toFixed(0)} today</span>`;
    const warn = o.lost_to_decay >= 1
      ? `<span class="elowarn">−${o.lost_to_decay.toFixed(0)} lost to idleness</span>`
      : (o.drop_if_idle_tomorrow >= 1
        ? `<span class="elohint">−${o.drop_if_idle_tomorrow.toFixed(0)} tomorrow if you skip</span>` : '');
    const chips = (snapshot.domains || []).slice(0, 6).map(d =>
      `<span class="elochip${d.lost_to_decay >= 5 ? ' stale' : ''}" title="${esc(d.games)} answers · idle ${esc(d.idle_days)} d">`
      + `${esc(d.key.split('/').pop())} <b>${Math.round(d.rating)}</b>`
      + (d.lost_to_decay >= 1 ? ` <i>−${d.lost_to_decay.toFixed(0)}</i>` : '') + '</span>').join('');
    box.innerHTML = `<div class="elomain"><span class="elolabel">Elo</span>`
      + `<strong>${Math.round(o.rating)}</strong>${trend}${warn}</div>`
      + (chips ? `<div class="elochips">${chips}</div>` : '');
  }
  async function refreshElo() {
    try {
      renderElo(await request('/api/elo', undefined, 'GET'));
    } catch (_) {
      try { renderElo(JSON.parse(localStorage.getItem('recall.elo') || 'null')); } catch (__) { /* none cached */ }
    }
  }
  async function reconcile() {
    // Drop questions another device already answered; let due ones come back.
    try {
      const state = await request('/api/sync/state', undefined, 'GET');
      const recycled = new Set(state.recycled_ids || []);
      const gone = (state.answered_ids || []).filter(id => !recycled.has(id))
        .concat(state.postponed_ids || []);
      if (gone.length) await idbDelete('deck', gone).catch(() => {});
      const goneSet = new Set(gone.map(Number));
      if (goneSet.size && dropFromQueue(item => goneSet.has(Number(item.id))) && !B.answered) {
        // Answered on another device while it was on screen: move on, never freeze.
        toast('Already answered on another device');
        B.pos += 1;
        if (B.pos < B.queue.length) render(); else void loadQueue();
      }
      // The host decides what is answered. Keep a local mark only while it agrees
      // or while the review is still waiting in the outbox.
      const waiting = new Set((await idbRead('reviews').catch(() => [])).map(r => r.quiz_id));
      const confirmed = new Set(state.answered_ids || []);
      const local = (await recall('answered', [])) || [];
      const kept = local.filter(id => waiting.has(id) || (confirmed.has(id) && !recycled.has(id)));
      if (kept.length !== local.length) await remember('answered', kept);
      renderElo(state.elo);
      return state;
    } catch (_) { return null; }
  }

  /* ---------- bank catalog + scope navigation ---------- */
  async function loadCatalog() {
    try {
      if (navigator.onLine === false || B.offline) throw new Error('Using the bank saved on this device.');
      const payload = await request('/api/quiz/catalog', undefined, 'GET');
      B.catalog = Array.isArray(payload.folders) ? payload.folders : [];
      B.catalogTotal = num(payload.count);
      B.catalogTravel = num(payload.travel_count);
      B.catalogOffline = false;
      B.catalogError = '';
    } catch (error) {
      B.catalogError = errorText(error);
      B.catalog = await catalogFromDeck();
      B.catalogTotal = B.catalog.reduce((sum, entry) => sum + num(entry.count), 0);
      B.catalogTravel = B.catalog.reduce((sum, entry) => sum + num(entry.travel_count), 0);
      B.catalogOffline = true;
    }
    renderNav();
    renderScopeLine();
    return B.catalog;
  }

  /* Offline first run: the cached deck already carries topic_folder/concept_id. */
  async function catalogFromDeck() {
    const deck = await offlineItems();
    const byFolder = new Map();
    deck.forEach(item => {
      const folder = String(item.topic_folder || '(unfiled)');
      const entry = byFolder.get(folder) || { folder, count: 0, travel_count: 0, concepts: new Map() };
      entry.count += 1;
      if (!item.requires_scratchpad) entry.travel_count += 1;
      const concept = String(item.concept_id || '');
      if (concept) {
        const row = entry.concepts.get(concept) || { concept_id: concept, count: 0, travel_count: 0 };
        row.count += 1;
        if (!item.requires_scratchpad) row.travel_count += 1;
        entry.concepts.set(concept, row);
      }
      byFolder.set(folder, entry);
    });
    return [...byFolder.values()].map(entry => ({
      folder: entry.folder, count: entry.count, travel_count: entry.travel_count,
      concepts: [...entry.concepts.values()]
    }));
  }

  function navTree() {
    const roots = new Map();
    const nodeAt = (map, name, path) => {
      if (!map.has(name)) {
        map.set(name, { name, path, count: 0, travel: 0, children: new Map(), concepts: [] });
      }
      return map.get(name);
    };
    B.catalog.forEach(entry => {
      const folder = String(entry.folder || '(unfiled)');
      const parts = folder.split('/').filter(Boolean);
      if (!parts.length) return;
      let level = roots, path = '';
      let node = null;
      parts.forEach(part => {
        path = path ? path + '/' + part : part;
        node = nodeAt(level, part, path);
        node.count += num(entry.count);
        node.travel += num(entry.travel_count);
        level = node.children;
      });
      if (!node) return;
      (Array.isArray(entry.concepts) ? entry.concepts : []).forEach(concept => {
        const id = String(concept.concept_id || '');
        if (!id) return;
        node.concepts.push({
          concept_id: id, count: num(concept.count), travel_count: num(concept.travel_count)
        });
      });
      node.concepts.sort((a, b) => b.count - a.count || a.concept_id.localeCompare(b.concept_id));
    });
    return roots;
  }

  function renderNav() {
    const nav = $('#banknav');
    if (!nav) return;
    nav.replaceChildren();
    const query = ($('#banknavsearch') && $('#banknavsearch').value || '').trim().toLowerCase();
    const tree = navTree();
    let groups = 0;
    if (!B.catalog.length) {
      const box = document.createElement('p');
      box.className = 'banknavempty';
      box.textContent = B.catalogError
        ? 'Folders unavailable — ' + B.catalogError
        : 'No question-bank folders yet. Generate questions in Sync, then refresh folders.';
      nav.appendChild(box);
      const retry = document.createElement('button');
      retry.type = 'button'; retry.className = 'ghost small'; retry.textContent = 'Retry folders';
      retry.addEventListener('click', () => loadCatalog());
      nav.appendChild(retry);
      return;
    }
    const all = document.createElement('button');
    all.type = 'button';
    all.className = 'banknode bankroot' + (B.scope.kind === 'all' ? ' sel' : '');
    all.textContent = 'All questions';
    all.title = B.catalogTravel ? `${B.catalogTravel} desk-free (travel) question(s)` : '';
    all.addEventListener('click', () => selectScope({ kind: 'all', folder: '', concept: '', label: 'All folders' }));
    nav.appendChild(all);

    const matches = (text) => !query || String(text).toLowerCase().includes(query);
    const subtreeMatches = (node) => matches(node.name) || matches(node.path)
      || [...node.children.values()].some(subtreeMatches)
      || node.concepts.some(concept => matches(concept.concept_id));
    const scopedInside = (node) => B.scope.kind !== 'all'
      && (B.scope.folder === node.path || B.scope.folder.startsWith(node.path + '/'));

    const scopeButton = (label, isSelected, action, count, travel, exactId) => {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'banknode' + (isSelected ? ' sel' : '');
      const text = document.createElement('span');
      text.className = 'banknodetext';
      text.textContent = label;
      const badge = document.createElement('i');
      badge.textContent = String(count);
      button.title = `${count} question(s)` + (travel ? ` · ${travel} desk-free` : '')
        + (exactId && exactId !== label ? ` · id: ${exactId}` : '');
      button.append(text, badge);
      button.addEventListener('click', action);
      return button;
    };

    const walk = (nodes, parent, depth) => {
      [...nodes.values()].sort((a, b) => b.count - a.count || a.name.localeCompare(b.name))
        .forEach(node => {
          if (query && !subtreeMatches(node)) return;
          groups += 1;
          const details = document.createElement('details');
          details.className = 'bankgroup';
          details.open = depth === 0 || !!query || scopedInside(node);
          const summary = document.createElement('summary');
          const arrow = document.createElement('span');
          arrow.className = 'bankcaret'; arrow.setAttribute('aria-hidden', 'true'); arrow.textContent = '▸';
          const name = document.createElement('span');
          name.className = 'bankgroupname'; name.textContent = node.name;
          const count = document.createElement('span');
          count.className = 'bankcount'; count.textContent = String(node.count);
          summary.append(arrow, name, count);
          details.appendChild(summary);

          const body = document.createElement('div');
          body.className = 'bankchildren';
          body.appendChild(scopeButton('All in ' + node.name,
            B.scope.kind === 'folder' && B.scope.folder === node.path,
            () => selectScope({ kind: 'folder', folder: node.path, concept: '', label: node.path }),
            node.count, node.travel));
          if (node.children.size) walk(node.children, body, depth + 1);
          if (node.concepts.length) {
            const list = document.createElement('div');
            list.className = 'bankconcepts';
            node.concepts.forEach(concept => {
              if (query && !matches(node.path) && !matches(node.name)
                && !matches(concept.concept_id)) return;
              const selected = B.scope.kind === 'concept' && B.scope.folder === node.path
                && B.scope.concept === concept.concept_id;
              list.appendChild(scopeButton(displayConcept(concept.concept_id), selected,
                () => selectScope({ kind: 'concept', folder: node.path, concept: concept.concept_id,
                  label: node.path + ' › ' + displayConcept(concept.concept_id) }),
                concept.count, concept.travel_count, concept.concept_id));
            });
            if (list.children.length) body.appendChild(list);
          }
          details.appendChild(body);
          parent.appendChild(details);
        });
    };
    walk(tree, nav, 0);
    if (!groups) {
      const box = document.createElement('p');
      box.className = 'banknavempty';
      box.textContent = 'No folder or concept matches “' + ($('#banknavsearch').value || '') + '”.';
      nav.appendChild(box);
    }
  }

  function scopeCatalogEntry() {
    if (B.scope.kind === 'all') {
      return { count: B.catalogTotal, travel: B.catalogTravel };
    }
    let count = 0, travel = 0, seen = false;
    B.catalog.forEach(entry => {
      const folder = String(entry.folder || '(unfiled)');
      if (folder !== B.scope.folder && !folder.startsWith(B.scope.folder + '/')) return;
      if (B.scope.kind === 'concept') {
        (entry.concepts || []).forEach(concept => {
          if (String(concept.concept_id) === B.scope.concept) {
            seen = true; count += num(concept.count); travel += num(concept.travel_count);
          }
        });
      } else {
        seen = true; count += num(entry.count); travel += num(entry.travel_count);
      }
    });
    return seen ? { count, travel } : null;
  }

  function renderScopeLine() {
    const el = $('#bankscope');
    if (!el) return;
    const entry = scopeCatalogEntry();
    const label = B.scope.kind === 'all' ? 'All folders' : B.scope.label;
    let text = label;
    if (entry) text += ` · ${entry.count} question(s)` + (entry.travel ? ` · ${entry.travel} desk-free` : '');
    if (B.scope.kind !== 'all' && !entry) text += ' · not in catalog';
    if (B.grounded) text += ' · cited only';
    if (B.catalogOffline) text += ' · cached catalog';
    el.textContent = text;
    const picker = $('#folderbtn');
    if (picker) picker.textContent = (B.scope.kind === 'all' ? 'All folders' : B.scope.label.split(/[/›]/).pop().trim()) + ' ▾';
    el.title = B.catalogError ? 'Catalog fetch failed: ' + B.catalogError : text;
    el.classList.toggle('bad', B.scope.kind !== 'all' && !entry);
  }

  async function selectScope(scope) {
    B.scope = { kind: scope.kind, folder: scope.folder || '', concept: scope.concept || '',
      label: scope.label || 'All folders' };
    saveScope();
    toggleFolders(false);
    renderNav();
    renderScopeLine();
    B.queue = []; B.pos = 0;
    await loadQueue();
  }

  /* Open the Bank on one concept (used by the knowledge map). */
  function practise(scope) {
    B.scope = { kind: 'concept', folder: scope.folder, concept: scope.concept, label: scope.label };
    saveScope();
    renderScopeLine();
    B.queue = []; B.pos = 0;
    document.querySelector('nav button[data-p="bank"]').click();
  }

  /* Phones show the folder browser as a sheet opened from the toolbar. */
  function toggleFolders(open) {
    document.body.classList.toggle('folders-open', open);
  }

  async function clearScope() {
    await selectScope({ kind: 'all', folder: '', concept: '', label: 'All folders' });
  }

  async function refreshCatalog() {
    await loadCatalog();
    if ($('#p-bank') && $('#p-bank').classList.contains('on')) await loadQueue();
  }

  async function setGrounded(on) {
    B.grounded = !!on;
    try { localStorage.setItem('recall.grounded', B.grounded ? '1' : '0'); } catch (_) { /* private mode */ }
    B.queue = []; B.pos = 0;
    await loadQueue();
  }

  /* ---------- queue ---------- */
  function offlineInterleave(items, limit) {
    const buckets = {};
    TYPE_ORDER.forEach(name => { buckets[name] = []; });
    items.forEach(item => {
      (buckets[item.cognitive_type] = buckets[item.cognitive_type] || []).push(item);
    });
    const queue = [];
    let position = 0;
    let last = '';
    while (queue.length < limit && Object.keys(buckets).some(k => buckets[k].length)) {
      let choice = '';
      for (let step = 0; step < TYPE_ORDER.length; step += 1) {
        const name = TYPE_ORDER[(position + step) % TYPE_ORDER.length];
        if (name !== last && buckets[name] && buckets[name].length) {
          choice = name;
          position = (position + step + 1) % TYPE_ORDER.length;
          break;
        }
      }
      if (!choice) {
        choice = TYPE_ORDER.find(name => buckets[name] && buckets[name].length);
        position = TYPE_ORDER.indexOf(choice) + 1;
      }
      queue.push(buckets[choice].shift());
      last = choice;
    }
    return queue;
  }

  function leaseValid(item, now) {
    const expiry = Number(item && item.lease_until);
    return Number.isFinite(expiry) && expiry > 0 && expiry * 1000 > (now || Date.now());
  }

  function usableItem(item, now) {
    // A live lease coordinates devices while connected. It is not a DRM timer
    // on a previously downloaded copy. Never switch modes for an online queue.
    if (B.offline) return isLocalCopy(item);
    return item.device_id === B.deviceId && leaseValid(item, now);
  }

  function isLocalCopy(item) {
    // Older versions saved cards without a device tag in this origin's DB.
    return !item.device_id || item.device_id === B.deviceId;
  }

  /* Remove questions without losing the learner's place. When the card at B.pos
   * goes, B.pos steps back so that "+1" is still the next unseen question.
   * Returns true when that card was removed. */
  function dropFromQueue(unwanted) {
    const at = B.pos;
    const currentGone = at >= 0 && at < B.queue.length && unwanted(B.queue[at]);
    const before = B.queue.slice(0, Math.max(0, at)).filter(unwanted).length;
    B.queue = B.queue.filter(item => !unwanted(item));
    B.pos = at - before - (currentGone ? 1 : 0);
    return currentGone;
  }

  function pruneQueue(now) {
    return dropFromQueue(item => !usableItem(item, now));
  }

  async function offlineItems() {
    const [deck, answered, reviews, later] = await Promise.all([
      idbRead('deck').catch(() => []), recall('answered', []), idbRead('reviews').catch(() => []),
      recall('postponed', [])
    ]);
    const done = new Set([...(answered || []), ...reviews.map(r => r.quiz_id),
      ...(later || []).filter(row => row.until > Date.now()).map(row => row.quiz_id)]);
    return deck.filter(item => isLocalCopy(item) && !done.has(item.id));
  }

  async function cachedQueue(limit) {
    const ordered = (await offlineItems())
      .filter(item => matchesView(item, true))
      .filter(item => B.mode !== 'travel' || !item.requires_scratchpad)
      .sort((a, b) => (a.difficulty_tier - b.difficulty_tier)
        || (mix(a.id, daySalt()) - mix(b.id, daySalt())) || (a.id - b.id));
    return offlineInterleave(ordered, limit);
  }

  function queueUrl(limit) {
    let url = `/api/quiz/queue?limit=${limit}&mode=${B.mode}&session_id=${encodeURIComponent(B.session)}`;
    if (B.deviceId) url += '&device_id=' + encodeURIComponent(B.deviceId);
    if (B.scope.kind === 'folder') url += '&folder=' + encodeURIComponent(B.scope.folder);
    if (B.scope.kind === 'concept') {
      url += '&folder=' + encodeURIComponent(B.scope.folder)
        + '&concept_id=' + encodeURIComponent(B.scope.concept);
    }
    if (B.grounded) url += '&grounded_only=true';
    return url;
  }

  async function loadQueue() {
    const card = $('#bankcard');
    if (!card) return;
    card.replaceChildren(skeleton('Loading your pool…'));
    renderScopeLine();
    let questions = [];
    // Scoped views fetch the largest page the API allows so the client-side
    // filter is a true AND and still catches offline cached variants.
    const scoped = B.scope.kind !== 'all';
    const fetchLimit = scoped ? 200 : 25;
    const displayLimit = scoped ? 50 : 25;
    try {
      if (navigator.onLine === false) throw new Error('Offline');
      const payload = await request(queueUrl(fetchLimit), undefined, 'GET');
      questions = Array.isArray(payload.questions) ? payload.questions : [];
      const leaseUntil = payload.lease_until;
      if (leaseUntil) {
        questions = questions.map(item => ({ ...item, device_id: B.deviceId,
          lease_until: item.lease_until ?? leaseUntil }));
      }
      B.offline = false;
      await flushReviews();
      await reconcile();
      const answerSet = await recall('answered', []);
      const done = new Set(Array.isArray(answerSet) ? answerSet : []);
      const pending = new Set((await idbRead('reviews').catch(() => [])).map(r => r.quiz_id));
      const later = new Set(((await recall('postponed', [])) || [])
        .filter(row => row.until > Date.now()).map(row => row.quiz_id));
      // Exact scope: the server filters, and the browser re-applies the same
      // predicate because a legacy server, cached deck or reinforcement card
      // may return a sibling concept.
      questions = questions.filter(item => matchesView(item, false))
        .filter(item => !pending.has(item.id) && !later.has(item.id) && (item.recycled || !done.has(item.id)))
        .slice(0, displayLimit);
      if (questions.length) {
        await idbWrite('deck', questions.map(slim));
      }
      notice(scoped && !questions.length
        ? `No questions in “${B.scope.label}”${B.grounded ? ' with a cited quote' : ''} right now. `
          + 'Answer or generate more, or choose All questions.'
        : !scoped && B.grounded && !questions.length
          ? 'No cited cards available. Untick “Cited cards only” to include legacy cards without evidence quotes.'
          : '', (!scoped && B.grounded && !questions.length) || (scoped && !questions.length));
    } catch (error) {
      B.offline = true;
      questions = await cachedQueue(displayLimit);
      B.catalog = await catalogFromDeck();
      B.catalogTotal = B.catalog.reduce((sum, entry) => sum + entry.count, 0);
      B.catalogTravel = B.catalog.reduce((sum, entry) => sum + entry.travel_count, 0);
      B.catalogOffline = true;
      renderNav();
      const reason = errorText(error);
      notice(questions.length
        ? `Showing ${questions.length} cached question(s) for “${B.scope.label}”. ${reason} `
          + 'Reviews will upload when you reconnect.'
        : `No cached questions for “${B.scope.label}”. ${reason} Connect once and use “Sync now” to build the offline deck.`,
        !questions.length);
    }
    B.queue = questions;
    B.pos = 0;
    render();
    renderScopeLine();
    refreshStats();
  }

  function slim(item) {
    return {
      id: item.id, concept_id: item.concept_id, topic_folder: item.topic_folder,
      source_pdf: item.source_pdf, page_num: item.page_num, evidence_quote: item.evidence_quote,
      cognitive_type: item.cognitive_type, requires_scratchpad: item.requires_scratchpad,
      difficulty_tier: item.difficulty_tier, question_md: item.question_md,
      options: Array.isArray(item.options) ? item.options : JSON.parse(item.options_json || '[]'),
      correct_index: item.correct_index, explanation_md: item.explanation_md,
      recycled: item.recycled ? 1 : 0,
      device_id: B.deviceId,
      lease_until: item.lease_until ?? null
    };
  }

  /* ---------- rendering ---------- */
  function skeleton(text) {
    const box = document.createElement('div');
    box.className = 'empty';
    const title = document.createElement('h2');
    title.textContent = text;
    box.appendChild(title);
    return box;
  }

  function badge(text, className) {
    const span = document.createElement('span');
    span.className = 'badge ' + (className || '');
    span.textContent = text;
    return span;
  }

  function render() {
    const card = $('#bankcard');
    if (!card) return;
    if (pruneQueue()) B.pos += 1;
    if (B.pos < 0 || B.pos >= B.queue.length) B.pos = 0;
    if (!B.queue.length) {
      B.current = null;
      const empty = skeleton(B.mode === 'travel' ? 'No desk-free questions staged' : 'The pool is empty');
      const detail = document.createElement('p');
      detail.textContent = B.mode === 'travel'
        ? 'Travel mode hides every question that needs paper. Generate more questions or switch back to Desk mode.'
        : 'Open Sync and press “Generate 50 More Questions” to fill the bank.';
      empty.appendChild(detail);
      const action = document.createElement('button');
      action.className = 'pri';
      action.textContent = 'Open sync';
      action.addEventListener('click', openSync);
      empty.appendChild(action);
      card.replaceChildren(empty);
      return;
    }
    const item = B.queue[B.pos];
    B.current = item;
    B.answered = false;
    B.rated = false;
    B.askedAt = Date.now();

    const root = document.createElement('article');
    root.className = 'qcard bankcard';
    root.dataset.quiz = item.id;

    const meta = document.createElement('div');
    meta.className = 'qtopic';
    const concept = document.createElement('span');
    concept.textContent = displayConcept(item.concept_id) || 'unscoped';
    meta.appendChild(concept);
    meta.appendChild(badge(TYPE_LABEL[item.cognitive_type] || item.cognitive_type, 'type-' + item.cognitive_type));
    meta.appendChild(badge('Tier ' + item.difficulty_tier, 'tierchip'));
    if (item.remediation === 'prerequisite') meta.appendChild(badge('⬅ Prerequisite', 'reinforcechip'));
    else if (item.remediation === 'intuition') meta.appendChild(badge('💡 Simpler card', 'reinforcechip'));
    else if (item.reinforcement) meta.appendChild(badge('🔁 Reinforcement', 'reinforcechip'));
    if (item.recycled) meta.appendChild(badge('↻ Due again', 'reinforcechip'));
    if (typeof item.predicted_success === 'number') {
      meta.appendChild(badge(`${Math.round(item.predicted_success * 100)}% odds`, 'tierchip'));
    }
    meta.appendChild(badge(item.requires_scratchpad ? '✎ paper' : '🧠 mental',
      item.requires_scratchpad ? 'paperchip' : 'mentalchip'));
    meta.appendChild(badge(`${B.pos + 1}/${B.queue.length}`, 'counter'));
    root.appendChild(meta);

    const question = document.createElement('div');
    question.className = 'qq rich';
    question.innerHTML = rich(item.question_md);
    root.appendChild(question);

    if (item.evidence_quote) {
      const quote = document.createElement('blockquote');
      quote.className = 'bankquote';
      const tag = document.createElement('span');
      tag.className = 'bankquotetag'; tag.textContent = 'Evidence';
      const body = document.createElement('span');
      body.textContent = String(item.evidence_quote);
      quote.append(tag, body);
      root.appendChild(quote);
    }

    if (item.source_pdf) {
      const page = num(item.page_num);
      const link = document.createElement('a');
      link.className = 'chip banksource';
      link.href = '/source?path=' + encodeURIComponent(item.source_pdf) + (page > 0 ? '#page=' + page : '');
      link.target = '_blank';
      link.rel = 'noopener';
      link.textContent = String(item.source_pdf) + pageLabel(item.page_num);
      link.title = page > 0
        ? 'Open the source PDF at page ' + page
        : 'This legacy row has no verified page number; the note is still linked.';
      link.addEventListener('click', event => {
        if (window.app && typeof window.app.openPdfDrawer === 'function') {
          event.preventDefault();
          window.app.openPdfDrawer(String(item.source_pdf), page);
        }
      });
      root.appendChild(link);
    }

    const options = document.createElement('div');
    options.className = 'optlist';
    const choices = Array.isArray(item.options) ? item.options
      : (() => { try { return JSON.parse(item.options_json || '[]'); } catch (_) { return []; } })();
    // Display order is shuffled; ``data-index`` and choose() keep the stored
    // index, so grading and the uploaded review are unaffected.
    B.order = shuffledOrder(choices.length);
    B.order.forEach((index, slot) => {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'opt';
      button.dataset.index = String(index);
      button.innerHTML = `<span class="optkey">${'ABCD'[slot]}</span><span class="opttext rich">${rich(choices[index])}</span>`;
      button.addEventListener('click', () => choose(index));
      options.appendChild(button);
    });
    root.appendChild(options);

    const actions = document.createElement('div');
    actions.className = 'bankactions';
    const postpone = document.createElement('button');
    postpone.type = 'button';
    postpone.className = 'ghost postpone';
    postpone.textContent = '⏰ Postpone (Solve Later at Desk)';
    postpone.addEventListener('click', () => postponeCurrent());
    actions.appendChild(postpone);
    const skip = document.createElement('button');
    skip.type = 'button';
    skip.className = 'ghost';
    skip.textContent = 'Skip →';
    skip.addEventListener('click', next);
    actions.appendChild(skip);
    const hint = document.createElement('span');
    hint.className = 'bankhint';
    hint.textContent = 'Keys: 1–4 answer · P postpone · Space/Enter next';
    actions.appendChild(hint);
    root.appendChild(actions);

    card.replaceChildren(root);
    math(root);
    const first = root.querySelector('.opt');
    if (first && !window.matchMedia('(pointer: coarse)').matches) first.focus({ preventScroll: true });
    const pane = $('#p-bank');
    if (pane) pane.scrollTop = 0;
  }

  /* ---------- answering ---------- */
  function choose(index) {
    if (!B.current || B.answered) return;
    B.answered = true;
    B.selection = index;
    const answeredCard = document.querySelector('#bankcard .bankcard');
    if (answeredCard) answeredCard.classList.add('answered');
    const item = B.current;
    const root = $('#bankcard');
    const buttons = [...root.querySelectorAll('.opt')];
    buttons.forEach(button => {
      const position = Number(button.dataset.index);
      button.disabled = true;
      if (position === item.correct_index) button.classList.add('good');
      if (position === index && index !== item.correct_index) button.classList.add('badd');
      if (position === index) button.classList.add('selected');
    });
    const correct = index === item.correct_index;

    const explanation = document.createElement('div');
    explanation.className = 'explain ' + (correct ? 'ok' : 'no');
    explanation.innerHTML = `<div class="verdict">${correct ? '✓ Correct' : '✗ Not quite — correct answer is ' + 'ABCD'[Math.max(0, B.order.indexOf(item.correct_index))]}</div>`
      + `<div class="rich">${rich(item.explanation_md || '')}</div>`;
    root.appendChild(explanation);

    const selector = document.createElement('div');
    selector.className = 'flowwrap';
    const prompt = document.createElement('div');
    prompt.className = 'flowprompt';
    prompt.textContent = 'How hard was that?';
    prompt.title = 'Keys 1–5, or Space for Flow State';
    selector.appendChild(prompt);
    const row = document.createElement('div');
    row.className = 'flow-row';
    Object.entries(RATING_LABELS).forEach(([rating, [emoji, label]]) => {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'flowbtn';
      button.dataset.flow = rating;
      button.innerHTML = `<span class="flowemoji">${emoji}</span><span>${label}</span>`;
      button.addEventListener('click', () => rate(Number(rating), index));
      row.appendChild(button);
    });
    selector.appendChild(row);
    root.appendChild(selector);

    math(explanation);
    selector.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  }

  async function rate(flowRating, selection) {
    // Persist the grade instantly, even if the network is down.
    if (!B.current || B.rated) return;
    B.rated = true;
    B.selection = selection;
    const item = B.current;
    const correct = selection === item.correct_index;
    const root = $('#bankcard');
    root.querySelectorAll('.flowbtn').forEach(button => {
      button.disabled = true;
      button.classList.toggle('chosen', Number(button.dataset.flow) === flowRating);
    });
    const review = {
      quiz_id: item.id,
      user_selection: selection,
      time_spent_seconds: Math.max(0, Math.round((Date.now() - B.askedAt) / 1000)),
      flow_rating: flowRating,
      fsrs_grade: gradeFor(flowRating, correct),
      context_mode: B.mode === 'travel' ? 'COMMUTE_TRAVEL' : 'DESK_STANDARD',
      error_category: selection === item.correct_index ? 'NONE' : null,
      client_id: B.session + '-' + item.id + '-' + Date.now(),
      reviewed_at: new Date().toISOString()
    };
    // Write to the outbox before removing the card or attempting network I/O.
    try { await idbWrite('reviews', [review]); }
    catch (_) {
      B.rated = false;
      root.querySelectorAll('.flowbtn').forEach(button => { button.disabled = false; });
      notice('Could not save your review on this device. Free storage and try the rating again.', true);
      return;
    }
    await localComplete(item.id);
    window.dispatchEvent(new CustomEvent('recall:answered', {
      detail: { concept: item.concept_id, folder: item.topic_folder, correct }
    }));
    const selector = root.querySelector('.flowwrap');
    const note = document.createElement('div');
    note.className = 'srsnote';
    note.textContent = 'Saved on this device';
    const nextButton = document.createElement('button');
    nextButton.type = 'button';
    nextButton.className = 'pri nextq';
    nextButton.textContent = B.pos + 1 < B.queue.length ? 'Next question →' : 'Next batch →';
    nextButton.addEventListener('click', next);
    nextButton.title = 'Space or Enter';
    if (selector) {
      selector.append(note, nextButton);
      nextButton.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    }
    let session = null;
    let rating = null;
    let delivered = false;
    if (!B.offline && !B.sync.running) {
      try {
        const response = await request('/api/sync/push_reviews', { reviews: [review], session_id: B.session });
        delivered = (response.accepted || 0) > 0 || (response.duplicates || 0) > 0;
        session = response.session || null;
        rating = response.elo || null;
      } catch (error) {
        delivered = false;
      }
    }
    if (delivered) {
      await idbDelete('reviews', [review.client_id]).catch(() => {});
    } else {
      B.sync.pending += 1;
      updateSyncStatus();
    }
    const grade = gradeFor(flowRating, correct);
    const pace = rating && rating.speed_factor > 1.01 ? ` (fast ×${rating.speed_factor.toFixed(2)})`
      : rating && rating.speed_factor < 0.99 ? ` (slow ×${rating.speed_factor.toFixed(2)})` : '';
    const moved = rating && typeof rating.overall_delta === 'number'
      ? ` · Elo ${rating.overall_delta >= 0 ? '+' : ''}${rating.overall_delta.toFixed(1)}${pace} → ${Math.round(rating.overall)}` : '';
    note.textContent = delivered
      ? `FSRS grade ${grade} applied · ${session ? session.directive : 'momentum updated'}${moved}`
      : `Saved on this device · FSRS grade ${grade}`;
    if (delivered) refreshElo();
    await scheduleReinforcement(item, correct, flowRating);
    refreshStats();
    autoSync();
  }

  async function scheduleReinforcement(item, correct, flowRating) {
    // Missed or effortful questions return as a same-concept variant 8-12 slots
    // later.  A variant is itself a second pass, so it never re-schedules.
    // A missed variant is a second failure in the session: the server then steps
    // back to the prerequisite (or a simpler card for a leech).  Prerequisite and
    // intuition cards themselves never re-schedule.
    if (item.remediation === 'prerequisite' || item.remediation === 'intuition') return;
    if (item.reinforcement && correct) return;
    if (correct && flowRating < 4) return;
    const secondPass = !!item.reinforcement;
    let question = null;
    let gap = 8 + Math.floor(Math.random() * 5);
    if (!B.offline) {
      try {
        const payload = await request('/api/quiz/weakness',
          { quiz_id: item.id, session_id: B.session, position: B.pos, correct: !!correct }, 'POST');
        question = payload && payload.question ? payload.question : null;
        if (payload && payload.insert_after) gap = payload.insert_after;
        if (question && payload.remediation) question.remediation = payload.remediation;
        // After a missed variant only a step back helps; another variant would loop.
        if (secondPass && question && question.remediation === 'variant') question = null;
      } catch (error) {
        question = null;
      }
    }
    // Avoid scheduling variants that are not leased to this device: only the
    // host-provided (device-reserved) variant is ever inserted locally.
    if (false && !secondPass) {
      const deck = await idbRead('deck').catch(() => []);
      const queued = new Set(B.queue.map(entry => entry.id));
      question = (deck || []).find(entry => entry.id !== item.id
        && entry.concept_id === item.concept_id
        && entry.cognitive_type !== item.cognitive_type
        && !queued.has(entry.id)) || null;
    }
    if (!question || B.queue.some(entry => entry.id === question.id)) return;
    question.reinforcement = true;
    const at = Math.min(B.queue.length, B.pos + 1 + gap);
    B.queue.splice(at, 0, question);
    if (question.remediation === 'prerequisite') {
      toast(`Missed twice: stepping back to “${displayConcept(question.concept_id)}” first`);
    } else if (question.remediation === 'intuition') {
      toast(`“${displayConcept(item.concept_id)}” keeps slipping: a simpler card is next`);
    } else {
      toast(`Weak concept “${displayConcept(question.concept_id)}” returns in ${gap} questions`);
    }
  }

  async function localComplete(quizId) {    const answered = new Set((await recall('answered', [])) || []);
    answered.add(quizId);
    // Keep the local ledger bounded; a synced question leaves the pool anyway.
    const recent = [...answered].slice(-500);
    await remember('answered', recent);
    try { await idbDelete('deck', [quizId]); } catch (_) { /* cache only */ }
  }

  async function next() {
    pruneQueue();
    B.pos += 1;
    if (B.pos >= B.queue.length) {
      await loadQueue();
      return;
    }
    render();
  }

  async function postponeCurrent() {
    if (!B.current) return;
    const item = B.current;
    const button = $('#bankcard .postpone');
    if (button) { button.disabled = true; button.textContent = 'Postponing…'; }
    const rows = ((await recall('postponed', [])) || []).filter(row => row.quiz_id !== item.id);
    rows.push({ quiz_id: item.id, until: Date.now() + 24 * 3600000, sent: false });
    await remember('postponed', rows);
    const sent = await flushPostponed();
    toast(sent ? 'Postponed for 24 hours' : 'Postponed on this phone. The laptop will be told later.');
    await next();
  }

  /* Postponements wait here until the host confirms them, then expire. */
  async function flushPostponed() {
    const rows = ((await recall('postponed', [])) || []).filter(row => row.until > Date.now());
    let delivered = true;
    for (const row of rows.filter(entry => !entry.sent)) {
      try {
        await request('/api/quiz/postpone',
          { quiz_id: row.quiz_id, hours: Math.max(0.01, (row.until - Date.now()) / 3600000) });
        row.sent = true;
      } catch (error) {
        delivered = false;
        if (error.network) break;
      }
    }
    await remember('postponed', rows);
    return delivered;
  }

  /* ---------- stats + sync modal ---------- */
  async function refreshStats() {
    const target = $('#bankstat');
    try {
      if (B.offline || navigator.onLine === false) throw new Error('Offline');
      const stats = await request('/api/quiz/stats', undefined, 'GET');
      B.lastStats = stats;
      if (target) {
        target.textContent = `${stats.available} available · ${stats.synced_to_device} on device · ${stats.completed} completed`;
      }
      if ($('#syncstats')) renderStats(stats);
      return stats;
    } catch (error) {
      const deck = await offlineItems();
      const answered = (await recall('answered', [])) || [];
      if (target) {
        target.textContent = `${deck.length} saved for offline practice · `
          + `${answered.length} answered`;
      }
      return null;
    }
  }

  function renderStats(stats) {
    const box = $('#syncstats');
    if (!box) return;
    const rows = [
      ['Available in local pool', stats.available],
      ['Synced to device', stats.synced_to_device],
      ['Completed', stats.completed],
      ['Postponed', stats.postponed],
      ['Reviews logged (today)', `${stats.reviews_today} / ${stats.reviews_logged}`],
      ['Travel-ready (no paper)', stats.travel_ready],
      ['Pool total', stats.bank_total]
    ];
    box.replaceChildren();
    rows.forEach(([label, value]) => {
      const cell = document.createElement('div');
      cell.className = 'syncstat';
      cell.innerHTML = `<span>${esc(label)}</span><strong>${esc(value)}</strong>`;
      box.appendChild(cell);
    });
    const types = document.createElement('div');
    types.className = 'synctypes';
    types.textContent = Object.entries(stats.by_type || {})
      .map(([name, count]) => `${TYPE_LABEL[name] || name}: ${count}`).join(' · ');
    box.appendChild(types);
  }

  function openSync() {
    const modal = $('#syncmodal');
    if (!modal) return;
    modal.classList.add('show');
    modal.setAttribute('aria-hidden', 'false');
    refreshStats();
    restoreSyncStatus();
    renderPresence();
    loadNetworkInfo();
  }

  async function loadNetworkInfo() {
    const box = $('#networkinfo');
    if (!box) return;
    box.replaceChildren();
    const label = document.createElement('div');
    label.className = 'networklabel';
    label.textContent = 'Phone / tablet connection';
    box.appendChild(label);
    try {
      const info = await request('/api/network/info', undefined, 'GET');
      const primary = document.createElement('code');
      primary.textContent = info.primary;
      box.appendChild(primary);
      const copy = document.createElement('button');
      copy.type = 'button';
      copy.className = 'ghost small';
      copy.textContent = 'Copy URL';
      copy.addEventListener('click', async () => {
        try {
          await navigator.clipboard.writeText(info.primary);
          toast('LAN URL copied');
        } catch (_) {
          toast(info.primary);
        }
      });
      box.appendChild(copy);
      if ((info.urls || []).length > 1) {
        const more = document.createElement('div');
        more.className = 'networkalt';
        more.textContent = 'Also: ' + info.urls.slice(1).join(' · ');
        box.appendChild(more);
      }
      const note = document.createElement('div');
      note.className = 'networknote';
      note.textContent = info.mdns && info.mdns.advertised
        ? `mDNS: ${info.mdns.name}`
        : `mDNS unavailable${info.mdns && info.mdns.error ? ' (' + info.mdns.error + ')' : ''} — use the IP above or USB (adb reverse).`;
      box.appendChild(note);
      const secure = document.createElement('div');
      secure.className = 'networknote';
      secure.textContent = info.secure_context_note || '';
      box.appendChild(secure);
      if (info.pairing_code) {
        // Only the laptop itself is told the code; a phone needs it once.
        const pair = document.createElement('div');
        pair.className = 'networknote';
        pair.textContent = 'Pairing code for a new phone/tablet: ';
        const code = document.createElement('code');
        code.textContent = info.pairing_code;
        pair.appendChild(code);
        box.appendChild(pair);
        const link = (info.pair_urls || [])[0];
        if (link) {
          const copyPair = document.createElement('button');
          copyPair.type = 'button';
          copyPair.className = 'ghost small';
          copyPair.textContent = 'Copy pairing link';
          copyPair.addEventListener('click', async () => {
            try { await navigator.clipboard.writeText(link); toast('Pairing link copied'); }
            catch (_) { toast(link); }
          });
          box.appendChild(copyPair);
        }
      }
    } catch (error) {
      const offline = document.createElement('div');
      offline.className = 'networknote';
      offline.textContent = 'LAN info unavailable (host offline).';
      box.appendChild(offline);
    }
  }

  function closeSync() {
    const modal = $('#syncmodal');
    if (!modal) return;
    modal.classList.remove('show');
    modal.setAttribute('aria-hidden', 'true');
  }

  async function generate(count) {
    const progress = $('#syncprogress');
    const body = { count, per_batch: 5 };
    if (B.scope.kind !== 'all') body.folder = B.scope.folder;
    if (B.scope.kind === 'concept') body.concept_id = B.scope.concept;
    try {
      await request('/api/quiz/generate', body);
      if (progress) {
        progress.textContent = `Generating ${count} questions in micro-batches of 5`
          + (B.scope.kind !== 'all' ? ` for “${B.scope.label}”…` : '…');
      }
      pollGeneration(count);
    } catch (error) {
      if (progress) progress.textContent = 'Generation unavailable: ' + errorText(error);
    }
  }

  function pollGeneration(requested) {
    clearInterval(B.pollTimer);
    B.pollTimer = setInterval(async () => {
      const progress = $('#syncprogress');
      try {
        const status = await request('/api/quiz/generate/status', undefined, 'GET');
        if (status.running) {
          if (progress) progress.textContent = 'Generating… the host is calling Gemini in batches.';
          return;
        }
        clearInterval(B.pollTimer);
        const last = status.last || {};
        if (last.error) {
          if (progress) progress.textContent = 'Generation failed: ' + last.error;
        } else {
          if (progress) {
            progress.textContent = `Generated ${last.inserted || 0} question(s) in ${last.batches || 0} batch(es) · pool now ${last.finished_bank || '?'}`;
          }
          refreshStats();
          loadQueue();
        }
      } catch (error) {
        clearInterval(B.pollTimer);
        if (progress) progress.textContent = 'Could not read generation status.';
      }
    }, 3000);
  }

  async function syncMobile() {
    await autoSync(false, false);
    await saveBankOffline();
  }

  async function cacheReserve() {
    if (!B.deviceId) return;
    const progress = $('#syncprogress');
    try {
      const payload = await request(`/api/quiz/offline_deck?limit=25&device_id=` + encodeURIComponent(B.deviceId), undefined, 'GET');
      const questions = (payload.questions || []).map(slim);
      if (questions.length) await idbWrite('deck', questions, false);
      await remember('lastSync', { at: new Date().toISOString(), count: questions.length, mode: B.mode, device_id: B.deviceId });
      B.sync.lastSuccess = new Date().toISOString();
      B.sync.pending = (await idbRead('reviews').catch(() => [])).length;
      B.sync.error = '';
      updateSyncStatus();
      if (progress) progress.textContent = `Reserved ${questions.length} question(s) for offline use.`;
    } catch (error) {
      B.sync.error = errorText(error);
      updateSyncStatus();
      if (progress) progress.textContent = 'Reserve failed: ' + errorText(error);
    }
  }

  async function saveBankOffline(quiet = false) {
    const progress = quiet ? null : $('#syncprogress');
    if (B.savingOffline) return;
    B.savingOffline = true;
    B.lastOfflineAttempt = Date.now();
    const button = document.querySelector('#syncmodal button[onclick="bank.saveBankOffline()"]');
    if (button) { button.disabled = true; button.textContent = 'Caching bank…'; }
    let cursor = 0, saved = 0, pages = 0;
    const folders = new Set();
    try {
      for (;;) {
        const payload = await request(
          `/api/quiz/offline_deck?after_id=${cursor}&limit=100`, undefined, 'GET');
        const questions = Array.isArray(payload.questions) ? payload.questions : [];
        if (questions.length) {
          const rows = questions.map(slim);
          // Put-only write: queued reviews and previously cached cards are
          // never cleared, so a failed page cannot corrupt the offline deck.
          await idbWrite('deck', rows, false);
          rows.forEach(row => {
            saved += 1;
            folders.add(String(row.topic_folder || '(unfiled)'));
          });
        }
        pages += 1;
        if (progress) {
          progress.textContent = `Caching bank for offline replay… ${saved} question(s)`
            + (folders.size ? ` across ${folders.size} folder(s)` : '') + ` · page ${pages}`;
        }
        const next = payload.next_after_id;
        if (next === null || next === undefined) break;
        const nextId = num(next, -1);
        if (nextId <= cursor) throw new Error('offline_deck cursor did not advance');
        cursor = nextId;
        if (pages >= 500) throw new Error('offline_deck exceeded the 500-page safety limit');
      }
      await remember('offlineBank', { at: new Date().toISOString(), count: saved, folders: folders.size });
      if (progress) {
        progress.textContent = `Saved ${saved} question(s) from ${folders.size} folder(s) for offline replay. `
          + 'Queued reviews are untouched and upload on reconnect.';
      }
      if (!quiet) {
        toast(`Offline bank saved: ${saved} question(s)`);
        refreshStats();
      }
    } catch (error) {
      if (progress) {
        progress.textContent = `Offline bank incomplete after ${saved} question(s): ${errorText(error)}`
          + (saved ? ' Saved pages remain usable; retry to continue from the start.' : '');
      }
      if (!quiet) toast('Offline bank save failed');
    } finally {
      B.savingOffline = false;
      if (button) { button.disabled = false; button.textContent = 'Save Bank for Offline'; }
    }
  }
  async function downloadDeck() {
    const progress = $('#syncprogress');
    try {
      const response = await fetch(`/api/sync/export_deck?limit=200&mode=${B.mode}&download=1`);
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const blob = await response.blob();
      const stamp = new Date().toISOString().slice(0, 10);
      const link = document.createElement('a');
      link.href = URL.createObjectURL(blob);
      link.download = `recall-deck-${B.mode}-${stamp}.json`;
      document.body.appendChild(link);
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(link.href), 4000);
      if (progress) progress.textContent = 'Deck file downloaded — it can be opened on the phone without a network.';
    } catch (error) {
      if (progress) progress.textContent = 'Download failed: ' + error.message;
    }
  }

  async function uploadProgress(file) {
    const progress = $('#syncprogress');
    if (!file) return;
    try {
      const payload = JSON.parse(await file.text());
      const reviews = Array.isArray(payload) ? payload
        : Array.isArray(payload.reviews) ? payload.reviews : null;
      if (reviews) {
        await idbWrite('reviews', reviews, false);
        const result = await flushReviews();
        if (progress) progress.textContent = `Imported ${reviews.length} review(s) · ${result.accepted} accepted, ${result.pending} still queued.`;
        refreshStats();
        loadQueue();
        return;
      }
      if (Array.isArray(payload.questions)) {
        await idbWrite('deck', payload.questions.map(slim), false);
        if (progress) progress.textContent = `Imported a deck of ${payload.questions.length} question(s) into offline storage.`;
        loadQueue();
        return;
      }
      if (progress) progress.textContent = 'That file has neither “reviews” nor “questions”.';
    } catch (error) {
      if (progress) progress.textContent = 'Import failed: ' + error.message;
    }
  }

  async function flushReviews() {
    const queued = await idbRead('reviews').catch(() => []);
    if (!queued.length) return { accepted: 0, pending: 0, blocked: 0 };
    let accepted = 0;
    let blocked = 0;
    const delivered = [];
    for (let start = 0; start < queued.length; start += 50) {
      const slice = queued.slice(start, start + 50);
      try {
        const response = await request('/api/sync/push_reviews', { reviews: slice, session_id: B.session });
        accepted += response.accepted || 0;
        // Only accepted/duplicate reviews are confirmed. Rejected or
        // unconfirmed rows stay queued so no unsynced work is silently lost.
        const confirmed = Array.isArray(response.results)
          ? new Set(response.results
            .filter(r => r.status === 'accepted' || r.status === 'duplicate')
            .map(r => r.client_id))
          : null;
        const rejected = Array.isArray(response.results)
          ? response.results.filter(r => r.status === 'rejected').length : slice.length;
        blocked += rejected;
        delivered.push(...slice.map(review => review.client_id)
          .filter(id => confirmed && confirmed.has(id)));
      } catch (error) {
        break;
      }
    }
    if (delivered.length) await idbDelete('reviews', delivered).catch(() => {});
    return { accepted, pending: queued.length - delivered.length, blocked };
  }

  function inProgressAnswer() {
    return !!B.current && (!B.answered || (B.answered && !B.rated));
  }

  function updateSyncStatus() {
    const el = $('#syncstatus');
    if (!el) return;
    const pending = B.sync.pending;
    const when = B.sync.lastSuccess ? new Date(B.sync.lastSuccess) : null;
    const today = when && when.toDateString() === new Date().toDateString();
    const last = !when ? 'Not synced yet' : 'Synced ' + (today
      ? when.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })
      : when.toLocaleDateString([], { day: 'numeric', month: 'short' }));
    const waiting = pending ? `${pending} to upload` : '';
    const refused = B.sync.blocked ? `${B.sync.blocked} refused` : '';
    el.textContent = [B.sync.error ? 'Offline' : '', waiting, refused, waiting ? '' : last]
      .filter(Boolean).join(' · ');
    el.title = B.sync.error || last;
    el.classList.toggle('bad', !!B.sync.error);
    const help = $('#synchelp');
    if (help) {
      help.hidden = !B.sync.error;
      $('#synchelptext').textContent = 'This device can’t reach your laptop. You can keep studying: '
        + (pending ? `${pending} answer(s) are saved here and will upload later.` : 'answers are saved here and upload later.')
        + ' To connect, check the laptop is awake, then use the same Wi-Fi, a USB cable, or Tailscale.';
    }
  }

  async function restoreSyncStatus() {
    try {
      const last = await recall('lastSyncTime', null);
      if (last) B.sync.lastSuccess = last;
      B.sync.pending = (await idbRead('reviews').catch(() => [])).length;
    } catch (_) { /* best effort */ }
    updateSyncStatus();
  }

  function deviceLabel() {
    const ua = String((navigator && navigator.userAgent) || '');
    const width = Math.min(Number((screen && screen.width) || 0),
      Number((screen && screen.height) || 0));
    if (/Android/i.test(ua)) return width >= 600 ? 'Tablet' : 'Phone';
    if (/iPad|Tablet/i.test(ua)) return 'Tablet';
    if (/iPhone|iPod|Mobile/i.test(ua)) return 'Phone';
    return 'Laptop';
  }

  function renderPresence() {
    const el = $('#syncpresence');
    if (!el) return;
    const devices = Array.isArray(B.sync.presence) ? B.sync.presence : [];
    el.textContent = devices.length
      ? devices.map(device => {
        const synced = Number(device.last_synced) ? new Date(Number(device.last_synced) * 1000).toLocaleString() : 'never';
        return `${device.device_label || device.device_id}: ${Number(device.pending) || 0} pending · last synced ${synced}`;
      }).join('\n')
      : 'No device heartbeats yet.';
  }

  async function sendHeartbeat() {
    if (navigator.onLine === false || !B.deviceId) return;
    const now = Date.now();
    if (now - B.sync.lastHeartbeat < 25 * 1000 && B.sync.lastPending === B.sync.pending) return;
    try {
      const payload = await request('/api/sync/heartbeat', {
        device_id: B.deviceId,
        device_label: deviceLabel(),
        pending: Math.max(0, Math.trunc(B.sync.pending || 0))
      });
      B.sync.lastHeartbeat = now;
      B.sync.lastPending = B.sync.pending;
      B.sync.presence = Array.isArray(payload.devices) ? payload.devices : [];
      renderPresence();
    } catch (_) { /* presence is advisory */ }
  }

  async function autoSync(reloadQueue, download = true) {
    if (B.sync.running) return;
    if (navigator.onLine === false) {
      B.sync.error = 'Offline · saved questions available in Bank';
      updateSyncStatus();
      return;
    }
    B.sync.running = true;
    try {
      const result = await flushReviews();
      await flushPostponed();
      B.sync.blocked = result.blocked || 0;
      if (result && result.accepted) {
        toast(`Uploaded ${result.accepted} offline review(s)`);
      }
      const state = await reconcile();
      B.sync.pending = (await idbRead('reviews').catch(() => [])).length;
      if (state) {
        B.sync.error = '';
        if (/reconnect|offline deck/.test($('#banknotice')?.textContent || '')) notice('');
        // A successful sync only counts once every queued review is confirmed
        // by the live host; otherwise the previous confirmed time stands.
        if (B.sync.pending === 0 && B.sync.blocked === 0) {
          B.sync.lastSuccess = new Date().toISOString();
          await remember('lastSyncTime', B.sync.lastSuccess);
        }
        await sendHeartbeat();
        if (download && Date.now() - B.lastOfflineAttempt > 300000) {
          const saved = await recall('offlineBank', null);
          if (!saved || Date.now() - Date.parse(saved.at) > 86400000) {
            void saveBankOffline(true);
          }
        }
      } else {
        B.sync.error = navigator.onLine === false ? 'This device is offline.' : 'Cannot reach the Recall host.';
      }
      if (reloadQueue && !inProgressAnswer() && $('#p-bank') && $('#p-bank').classList.contains('on')) {
        await loadQueue().catch(() => {});
      }
    } catch (error) {
      B.sync.error = errorText(error);
    } finally {
      B.sync.running = false;
      updateSyncStatus();
    }
  }

  /* ---------- service worker ---------- */
  /* Used by the Android background job: wait for the boot sync, then run a full one. */
  async function backgroundSync() {
    for (let i = 0; B.sync.running && i < 60; i += 1) await new Promise(done => setTimeout(done, 250));
    await autoSync(false, false);
  }

  function registerWorker() {
    if (!('serviceWorker' in navigator)) return;
    const secure = location.protocol === 'https:'
      || ['localhost', '127.0.0.1', '[::1]'].includes(location.hostname);
    if (!secure) return;
    navigator.serviceWorker.register('/sw.js').catch(() => { /* http on a LAN IP */ });
  }

  /* ---------- boot ---------- */
  function bind() {
    const navButton = document.querySelector('nav button[data-p="bank"]');
    if (navButton) navButton.addEventListener('click', activate);
    const modal = $('#syncmodal');
    if (modal) modal.addEventListener('click', event => { if (event.target === modal) closeSync(); });
    const file = $('#progressfile');
    if (file) file.addEventListener('change', event => uploadProgress(event.target.files[0]));
    document.addEventListener('keydown', event => {
      if (!$('#p-bank') || !$('#p-bank').classList.contains('on')) return;
      if (/^(INPUT|TEXTAREA|SELECT)$/.test(event.target.tagName)) return;
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      if (event.key === 'Escape') { closeSync(); return; }
      if (!B.current) return;
      if (!B.answered && /^[1-4]$/.test(event.key)) {
        const picked = B.order[Number(event.key) - 1];
        if (picked !== undefined) choose(picked);
      }
      else if (!B.answered && event.key.toLowerCase() === 'p') { postponeCurrent(); }
      else if (B.answered && !B.rated && /^[1-5]$/.test(event.key)) {
        event.preventDefault();
        rate(Number(event.key), B.selection);
      }
      else if (B.answered && (event.key === ' ' || event.key === 'Enter')) {
        // Space / Enter: accept "Flow State" if not rated yet, otherwise go on.
        if (event.target.tagName === 'BUTTON' && !event.target.disabled && event.key === 'Enter') return;
        event.preventDefault();
        const nextButton = document.querySelector('#bankcard .nextq');
        if (nextButton) nextButton.click();
        else if (!B.rated) rate(3, B.selection);
      }
    });
    window.addEventListener('online', async () => {
      await autoSync();
      refreshStats();
      if (!inProgressAnswer()) loadQueue();
    });
    window.addEventListener('offline', () => {
      B.offline = true;
      B.sync.error = 'Offline · saved questions available in Bank';
      updateSyncStatus();
      notice('Offline — serving the cached deck.');
    });
    // navigator.onLine stays true on a LAN without the laptop, so "online"
    // never fires when the host comes back: retry on a timer and on focus.
    const retry = async () => { if (!document.hidden) await autoSync(); };
    B.sync.timer = setInterval(retry, 30000);
    document.addEventListener('visibilitychange', () => { if (!document.hidden) autoSync(); });
    window.addEventListener('focus', () => { if (!document.hidden) autoSync(); });
    const search = $('#banknavsearch');
    if (search) search.addEventListener('input', renderNav);
    const grounded = $('#bankgrounded');
    if (grounded) {
      grounded.checked = B.grounded;
      grounded.addEventListener('change', () => setGrounded(grounded.checked));
    }
    syncTravelButton();
  }

  let booted = false;
  async function activate() {
    autoSync();
    if (!booted) {
      booted = true;
      // Load the queue first so an offline/404 catalog can still be derived
      // from the deck the host just served or the browser already cached.
      await loadQueue();
      if (!B.catalog.length) await loadCatalog();
      return;
    }
    await loadQueue();
  }

  function boot() {
    B.deviceId = deviceId();
    bind();
    registerWorker();
    flushReviews().then(() => refreshStats());
    refreshElo();
    restoreSyncStatus();
    autoSync();
    if (navigator.onLine === false && $('#p-quiz')?.classList.contains('on')) {
      document.querySelector('nav button[data-p="bank"]')?.click();
    }
    if ($('#p-bank') && $('#p-bank').classList.contains('on')) activate();
    if (new URLSearchParams(location.search).get('sync') === '1') openSync();
    syncTravelButton();
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();

  return {
    activate, toggleTravel, openSync, closeSync, generate, syncMobile,
    downloadDeck, uploadProgress, saveBankOffline, cacheReserve, loadQueue, refreshStats, flushReviews,
    autoSync, backgroundSync, toggleFolders, updateSyncStatus, deviceId, loadCatalog, refreshCatalog, clearScope, selectScope, practise
  };
})();
