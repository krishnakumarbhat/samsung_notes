/* Knowledge map: an Obsidian-style graph of every concept in the question bank.
 *
 * Data comes from GET /api/graph/map and is kept in localStorage with the dot
 * positions, so the map opens instantly, looks the same every time and works
 * offline. Each answer sends a "recall:answered" event; the dot changes and
 * pulses at once, and the server copy is fetched again when the map is opened.
 */
(function () {
  'use strict';

  const STATES = {
    weak: { label: 'Weak', color: '#e25571', mark: '!' },
    learning: { label: 'Learning', color: '#b8860f', mark: '~' },
    strong: { label: 'Strong', color: '#3aa0c9', mark: '✓' },
    fresh: { label: 'Not tried', color: '#7f90ad', mark: '' }
  };
  const INK = '#e7eefb', DIM = '#a3b4ce', LINE = '#3a4d6c', PAPER = '#090f1b';
  const STORE = 'recall.map2';
  const REFETCH_MS = 60000;
  const $ = selector => document.querySelector(selector);
  const calm = window.matchMedia('(prefers-reduced-motion: reduce)');

  const G = {
    nodes: [], hubs: [], links: [], byId: new Map(), near: new Map(),
    view: { k: 1, x: 0, y: 0, sx: 1, sy: 1 }, heat: 0, frame: 0, fitted: false,
    picked: null, hover: null, filter: null, query: '', pulses: new Map(),
    fetchedAt: 0, stale: false, offset: 0
  };

  /* ---------- meaning ---------- */
  function stateOf(node) {
    if (!node.answered) return 'fresh';
    const share = node.recent.reduce((sum, mark) => sum + mark, 0) / node.recent.length;
    if (share < 0.5) return 'weak';
    return share >= 0.8 && node.answered >= 3 ? 'strong' : 'learning';
  }
  function shareOf(node) {
    return node.recent.length ? node.recent.reduce((sum, mark) => sum + mark, 0) / node.recent.length : 0;
  }
  const isDue = node => !!node.due && node.due * 1000 <= Date.now() + G.offset;
  const radius = node => node.isHub ? 7 : 5 + Math.min(9, Math.sqrt(node.questions) * 1.5);

  function matches(node) {
    if (node.isHub) {
      return !G.filter && (!G.query || node.label.toLowerCase().includes(G.query));
    }
    if (G.filter === 'due' ? !isDue(node) : G.filter && stateOf(node) !== G.filter) return false;
    return !G.query || (node.label + ' ' + node.hub).toLowerCase().includes(G.query);
  }

  /* ---------- data ---------- */
  function adopt(data, positions) {
    const old = new Map(G.nodes.concat(G.hubs).map(node => [node.id, node]));
    const place = id => old.get(id) || (positions && positions[id]
      ? { x: positions[id][0], y: positions[id][1] } : null);
    const hubNames = [...new Set(data.nodes.map(node => node.hub))].sort();
    let placed = true;
    G.hubs = hubNames.map((name, index) => {
      const id = 'hub:' + name, at = place(id), angle = index / hubNames.length * 2 * Math.PI;
      if (!at) placed = false;
      return { id, home: name, label: name, isHub: true, vx: 0, vy: 0,
        x: at ? at.x : 330 * Math.cos(angle), y: at ? at.y : 330 * Math.sin(angle) };
    });
    const hubAt = new Map(G.hubs.map(hub => [hub.label, hub]));
    G.nodes = data.nodes.map((raw, index) => {
      const at = place(raw.id), hub = hubAt.get(raw.hub), angle = index * 2.4;
      if (!at) placed = false;
      return { ...raw, home: raw.hub, vx: 0, vy: 0,
        x: at ? at.x : hub.x + 60 * Math.cos(angle), y: at ? at.y : hub.y + 60 * Math.sin(angle) };
    });
    G.byId = new Map(G.nodes.concat(G.hubs).map(node => [node.id, node]));
    G.links = G.nodes.map(node => ({ a: node, b: hubAt.get(node.hub), w: 0 }))
      .concat(data.links.filter(link => G.byId.has(link.a) && G.byId.has(link.b))
        .map(link => ({ a: G.byId.get(link.a), b: G.byId.get(link.b), w: link.w })));
    G.near = new Map([...G.byId.keys()].map(id => [id, new Set()]));
    G.links.forEach(link => { G.near.get(link.a.id).add(link.b.id); G.near.get(link.b.id).add(link.a.id); });
    if (G.picked && !G.byId.has(G.picked)) G.picked = null;
    if (!placed) settle();
    renderChips();
    renderSheet();
    renderToday();
    renderProgress();
    fitOnce();
    draw();
  }

  function save() {
    const positions = {};
    G.byId.forEach((node, id) => { positions[id] = [Math.round(node.x), Math.round(node.y)]; });
    const nodes = G.nodes.map(({ x, y, vx, vy, home, held, ...raw }) => raw);
    const links = G.links.filter(link => link.w).map(link => ({ a: link.a.id, b: link.b.id, w: link.w }));
    try { localStorage.setItem(STORE, JSON.stringify({ nodes, links, positions })); } catch (_) { /* full */ }
  }

  function loadSaved() {
    try {
      const saved = JSON.parse(localStorage.getItem(STORE) || 'null');
      if (saved && saved.nodes && saved.nodes.length) adopt(saved, saved.positions);
    } catch (_) { /* start fresh */ }
  }

  async function refresh(force) {
    if (!force && !G.stale && Date.now() - G.fetchedAt < REFETCH_MS) return;
    try {
      const response = await fetch('/api/graph/map', { signal: AbortSignal.timeout(8000) });
      if (!response.ok) throw new Error('HTTP ' + response.status);
      const data = await response.json();
      G.fetchedAt = Date.now();
      G.offset = data.server_time * 1000 - Date.now();
      G.stale = false;
      adopt(data);
      save();
    } catch (_) {
      if (!G.nodes.length) say('The map needs one connection to the laptop first. After that it works offline.');
    }
  }

  /* ---------- layout ---------- */
  function step(heat) {
    const all = G.nodes.concat(G.hubs);
    for (let i = 0; i < all.length; i += 1) {
      const a = all[i];
      for (let j = i + 1; j < all.length; j += 1) {
        const b = all[j];
        let dx = a.x - b.x, dy = a.y - b.y;
        const square = dx * dx + dy * dy + 0.01;
        if (square > 160000) continue;
        const gap = Math.sqrt(square), room = radius(a) + radius(b) + 14;
        // Different subjects push harder, so each one becomes its own island.
        let push = (a.isHub && b.isHub ? 9000 : a.home === b.home ? 420 : 1500) / square;
        if (gap < room) push += (room - gap) * 0.12;
        push = Math.min(push, 9) * heat / gap;
        dx *= push; dy *= push;
        a.vx += dx; a.vy += dy; b.vx -= dx; b.vy -= dy;
      }
    }
    G.links.forEach(link => {
      const dx = link.b.x - link.a.x, dy = link.b.y - link.a.y, gap = Math.hypot(dx, dy) || 1;
      const across = link.a.home !== link.b.home;
      const rest = across ? 210 : link.w ? 62 : 44;
      const pull = (gap - rest) * (across ? 0.004 : link.w ? 0.02 : 0.09) * heat / gap;
      link.a.vx += dx * pull; link.a.vy += dy * pull;
      link.b.vx -= dx * pull; link.b.vy -= dy * pull;
    });
    all.forEach(node => {
      node.vx = (node.vx - node.x * 0.007 * heat) * 0.82;
      node.vy = (node.vy - node.y * 0.007 * heat) * 0.82;
      if (node.held) { node.vx = 0; node.vy = 0; return; }
      node.x += node.vx; node.y += node.vy;
    });
  }
  function settle() {
    for (let i = 0; i < 260; i += 1) step(Math.max(0.08, 1 - i / 260));
    G.fitted = false;
  }

  function wake(heat) {
    G.heat = Math.max(G.heat, heat);
    if (!G.frame) G.frame = requestAnimationFrame(tick);
  }
  function tick(now) {
    G.frame = 0;
    if (G.heat > 0.02) { step(G.heat); G.heat *= 0.95; if (G.heat <= 0.02) save(); }
    G.pulses.forEach((start, id) => { if (now - start > 1600) G.pulses.delete(id); });
    draw(now);
    if (G.heat > 0.02 || G.pulses.size) G.frame = requestAnimationFrame(tick);
  }

  /* ---------- view ---------- */
  const canvas = () => $('#gcanvas');
  function box() {
    const el = canvas();
    return el && el.clientWidth ? { w: el.clientWidth, h: el.clientHeight } : null;
  }
  const toScreen = (node, size) => ({ x: node.x * G.view.k * G.view.sx + G.view.x + size.w / 2,
    y: node.y * G.view.k * G.view.sy + G.view.y + size.h / 2 });

  function fit(only) {
    const size = box();
    const list = only && only.length ? only : G.nodes.concat(G.hubs);
    if (!size || !list.length) return;
    const xs = list.map(node => node.x), ys = list.map(node => node.y);
    const left = Math.min(...xs), right = Math.max(...xs), top = Math.min(...ys), bottom = Math.max(...ys);
    const wide = right - left + 40, tall = bottom - top + 40, roomW = size.w - 96, roomH = size.h - 52;
    // Spread the longer screen side a little so the map fills portrait and landscape alike.
    if (!only || !only.length) {
      const ratio = (roomW / roomH) / (wide / tall);
      G.view.sx = Math.max(1, Math.min(2.4, ratio)); G.view.sy = Math.max(1, Math.min(1.7, 1 / ratio));
    }
    const { sx, sy } = G.view;
    const k = Math.max(0.15, Math.min(1.8, roomW / (wide * sx), roomH / (tall * sy)));
    G.view = { k, sx, sy, x: -(left + right) / 2 * k * sx, y: -(top + bottom) / 2 * k * sy - 6 };
    G.fitted = true;
    draw();
  }
  function fitOnce() { if (!G.fitted) fit(); }

  function zoom(factor, px, py) {
    const size = box(); if (!size) return;
    const k = Math.min(5, Math.max(0.15, G.view.k * factor)), ratio = k / G.view.k;
    const cx = px - size.w / 2, cy = py - size.h / 2;
    G.view = { ...G.view, k, x: cx - (cx - G.view.x) * ratio, y: cy - (cy - G.view.y) * ratio };
    draw();
  }

  function draw(now) {
    const el = canvas(), size = box();
    if (!size) return;
    const dpr = Math.min(3, window.devicePixelRatio || 1);
    const w = Math.round(size.w * dpr), h = Math.round(size.h * dpr);
    if (el.width !== w || el.height !== h) { el.width = w; el.height = h; }
    const ctx = el.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, size.w, size.h);
    const focus = G.picked || G.hover;
    const near = focus ? G.near.get(focus) : null;
    const lit = node => (focus ? node.id === focus || near.has(node.id) : matches(node));
    const scale = Math.max(0.55, Math.min(1.7, G.view.k));

    G.links.forEach(link => {
      const on = focus ? link.a.id === focus || link.b.id === focus : matches(link.a) && (matches(link.b) || link.b.isHub);
      const a = toScreen(link.a, size), b = toScreen(link.b, size);
      ctx.globalAlpha = !on ? 0.08 : focus ? 0.95 : link.a.home === link.b.home ? 0.75 : 0.22;
      ctx.strokeStyle = focus && on ? '#92b4ff' : LINE;
      ctx.lineWidth = link.w ? 0.8 + link.w * 2.4 : 0.8;
      ctx.beginPath(); ctx.moveTo(a.x, a.y); ctx.lineTo(b.x, b.y); ctx.stroke();
    });

    const labels = [];
    G.hubs.concat(G.nodes).forEach(node => {
      const at = toScreen(node, size), r = radius(node) * scale, on = lit(node);
      if (at.x < -80 || at.y < -40 || at.x > size.w + 80 || at.y > size.h + 40) return;
      ctx.globalAlpha = on ? 1 : node.isHub && !focus ? 0.55 : 0.16;
      if (node.isHub) {
        ctx.fillStyle = PAPER; ctx.strokeStyle = DIM; ctx.lineWidth = 1.5;
        ctx.beginPath(); ctx.rect(at.x - r * 0.8, at.y - r * 0.8, r * 1.6, r * 1.6); ctx.fill(); ctx.stroke();
      } else {
        const state = stateOf(node), look = STATES[state];
        ctx.beginPath(); ctx.arc(at.x, at.y, r, 0, Math.PI * 2);
        if (state === 'fresh') {              // hollow = no answers yet
          ctx.fillStyle = PAPER; ctx.fill();
          ctx.strokeStyle = look.color; ctx.lineWidth = 1.4; ctx.stroke();
        } else {
          ctx.fillStyle = look.color; ctx.fill();
          // The ring fills up with the share of recent right answers.
          ctx.strokeStyle = INK; ctx.lineWidth = 2;
          ctx.beginPath();
          ctx.arc(at.x, at.y, r + 3, -Math.PI / 2, -Math.PI / 2 + shareOf(node) * Math.PI * 2);
          ctx.stroke();
        }
        if (isDue(node)) {
          ctx.fillStyle = INK; ctx.beginPath();
          ctx.arc(at.x + r * 0.85, at.y - r * 0.85, Math.max(2.5, r * 0.3), 0, Math.PI * 2); ctx.fill();
        }
        const started = G.pulses.get(node.id);
        if (started !== undefined && now) {
          const t = Math.max(0, Math.min(1, (now - started) / 1600));
          ctx.globalAlpha = 1 - t; ctx.strokeStyle = look.color; ctx.lineWidth = 3;
          ctx.beginPath(); ctx.arc(at.x, at.y, r + 4 + t * 34, 0, Math.PI * 2); ctx.stroke();
        }
      }
      const rank = node.id === focus ? 0 : focus && on ? 1 : node.isHub ? 2 : 3;
      const wanted = rank < 2 || (node.isHub && !focus && (on || !(G.filter || G.query))) || (!focus && on && (G.view.k > 0.95 || G.query || G.filter));
      if (wanted) labels.push({ node, at, r, rank, on });
    });

    // Most important names first; a name that would cover another is left out.
    const taken = [];
    labels.sort((a, b) => a.rank - b.rank || (b.node.questions || 0) - (a.node.questions || 0));
    ctx.textAlign = 'center'; ctx.textBaseline = 'top'; ctx.lineJoin = 'round';
    labels.forEach(({ node, at, r, rank, on }) => {
      const text = node.label.length > 26 ? node.label.slice(0, 25) + '…' : node.label;
      ctx.font = `${node.isHub || rank === 0 ? 600 : 400} ${node.isHub ? 12.5 : 11.5}px Inter, system-ui, sans-serif`;
      const wide = ctx.measureText(text).width / 2 + 3, y = at.y + r + 5;
      const x = at.x > 0 && at.x < size.w ? Math.max(wide, Math.min(size.w - wide, at.x)) : at.x;
      const spot = { l: x - wide, r: x + wide, t: y - 1, b: y + 15 };
      if (rank && taken.some(o => spot.l < o.r && spot.r > o.l && spot.t < o.b && spot.b > o.t)) return;
      taken.push(spot);
      ctx.globalAlpha = on || node.isHub ? 1 : 0.4;
      ctx.strokeStyle = PAPER; ctx.lineWidth = 3.5; ctx.strokeText(text, x, y);
      ctx.fillStyle = node.isHub ? DIM : INK; ctx.fillText(text, x, y);
    });
    ctx.globalAlpha = 1;
  }

  /* ---------- controls ---------- */
  function say(text) { const hint = $('#graphhint'); if (hint) { hint.textContent = text; hint.hidden = !text; } }

  function renderChips() {
    const bar = $('#graphchips'); if (!bar) return;
    const count = { weak: 0, learning: 0, strong: 0, fresh: 0, due: 0 };
    G.nodes.forEach(node => { count[stateOf(node)] += 1; if (isDue(node)) count.due += 1; });
    const chip = (key, label, color) => {
      const button = document.createElement('button');
      button.type = 'button'; button.className = 'mapchip'; button.dataset.state = key;
      button.setAttribute('aria-pressed', String(G.filter === key));
      const dot = document.createElement('i'); if (color) dot.style.setProperty('--dot', color);
      button.append(dot, `${label} ${count[key]}`);
      button.addEventListener('click', () => {
        G.filter = G.filter === key ? null : key; G.picked = null;
        renderChips(); renderSheet();
        fit(G.filter ? G.nodes.filter(matches) : null);
      });
      return button;
    };
    bar.replaceChildren(chip('due', 'Due', ''),
      ...Object.entries(STATES).map(([key, look]) => chip(key, look.label, look.color)));
  }

  function whenText(node) {
    if (!node.due) return 'No review planned yet';
    const days = (node.due * 1000 - Date.now() - G.offset) / 86400000;
    if (days <= 0) return 'Due for review now';
    return days < 1 ? 'Next review today' : `Next review in ${Math.round(days)} day${Math.round(days) === 1 ? '' : 's'}`;
  }

  function pick(id, center) {
    G.picked = id;
    const node = id && G.byId.get(id), size = box();
    if (node && center && size) {
      G.view.k = Math.max(G.view.k, 1.1);
      const wide = size.w > size.h * 1.5;             // the details panel sits right or below
      G.view.x = -node.x * G.view.k * G.view.sx - (wide ? size.w * 0.22 : 0);
      G.view.y = -node.y * G.view.k * G.view.sy - (wide ? 0 : size.h * 0.25);
    }
    renderSheet(); draw();
  }

  function renderSheet() {
    const sheet = $('#graphsheet'); if (!sheet) return;
    const node = G.picked && G.byId.get(G.picked);
    sheet.hidden = !node;
    sheet.replaceChildren();
    if (!node) return;
    const add = (parent, tag, className, text) => {
      const el = document.createElement(tag); el.className = className;
      if (text !== undefined) el.textContent = text;
      parent.appendChild(el); return el;
    };
    const head = add(sheet, 'div', 'maphead');
    add(head, 'strong', '', node.label);
    const close = add(head, 'button', 'ghost small', '✕');
    close.type = 'button'; close.setAttribute('aria-label', 'Close details');
    close.addEventListener('click', () => pick(null));
    const inside = [...G.near.get(node.id)].map(id => G.byId.get(id)).filter(other => !other.isHub);
    if (node.isHub) {
      const tried = inside.filter(other => other.answered).length;
      add(sheet, 'p', 'mapfacts', `Subject · ${inside.length} concepts · ${tried} tried · `
        + `${inside.filter(other => stateOf(other) === 'weak').length} weak`);
    } else {
      const state = stateOf(node), look = STATES[state];
      const badge = add(sheet, 'span', 'mapstate', `${look.mark} ${look.label}`.trim());
      badge.style.setProperty('--dot', look.color);
      add(sheet, 'p', 'mapfacts', node.answered
        ? `${node.hub} · ${node.recent.filter(Boolean).length} of last ${node.recent.length} right · ${whenText(node)}`
        : `${node.hub} · ${node.questions} questions waiting`);
      const actions = add(sheet, 'div', 'mapactions');
      const go = add(actions, 'button', 'pri', 'Practise');
      go.type = 'button'; go.addEventListener('click', () => practise(node));
      const note = add(actions, 'button', 'ghost', 'Open note');
      note.type = 'button'; note.addEventListener('click', () => window.app.openPdfDrawer(node.source));
    }
    if (inside.length) {
      add(sheet, 'div', 'maplinked', node.isHub ? 'Weakest first' : 'Linked concepts');
      const row = add(sheet, 'div', 'maplinks');
      const order = ['weak', 'learning', 'fresh', 'strong'];
      inside.sort((a, b) => order.indexOf(stateOf(a)) - order.indexOf(stateOf(b))).slice(0, 12).forEach(other => {
        const link = add(row, 'button', 'mapchip');
        link.type = 'button';
        const dot = document.createElement('i'); dot.style.setProperty('--dot', STATES[stateOf(other)].color);
        link.append(dot, other.label);
        link.addEventListener('click', () => pick(other.id, true));
      });
    }
  }

  function practise(node) {
    const member = node.members[0];
    expand(false);
    bank.practise({ folder: member.folder, concept: member.concept_id,
      label: `${node.hub} › ${node.label}` });
  }

  function expand(on) {
    const wrap = $('#graphwrap'); if (!wrap) return false;
    const open = wrap.classList.contains('full');
    if (on === open) return false;
    wrap.classList.toggle('full', on);
    document.body.classList.toggle('map-full', on);
    const button = $('#graphfull');
    button.textContent = on ? '✕' : '⤢';
    button.setAttribute('aria-label', on ? 'Close full screen map' : 'Open map full screen');
    fit();
    return true;
  }

  function hit(px, py) {
    const size = box(); let best = null, closest = Infinity;
    G.nodes.concat(G.hubs).forEach(node => {
      const at = toScreen(node, size), gap = Math.hypot(at.x - px, at.y - py);
      const reach = Math.max(18, radius(node) * G.view.k + 6);   // finger-sized
      if (gap < reach && gap < closest) { best = node; closest = gap; }
    });
    return best;
  }

  function bind() {
    const el = canvas(); if (!el) return;
    const fingers = new Map(); let held = null, tapped, moved = 0, spread = 0;
    const point = event => {
      const rect = el.getBoundingClientRect();
      return { x: event.clientX - rect.left, y: event.clientY - rect.top };
    };
    el.addEventListener('pointerdown', event => {
      const at = point(event);
      fingers.set(event.pointerId, at); el.setPointerCapture(event.pointerId);
      if (fingers.size === 1) { held = hit(at.x, at.y); moved = 0; } else { if (held) held.held = false; held = null; moved = 99; }
      spread = 0;
    });
    el.addEventListener('pointermove', event => {
      const at = point(event), last = fingers.get(event.pointerId);
      if (!last) {
        const over = hit(at.x, at.y), id = over ? over.id : null;
        if (id !== G.hover) { G.hover = id; el.style.cursor = id ? 'pointer' : 'grab'; draw(); }
        return;
      }
      const dx = at.x - last.x, dy = at.y - last.y;
      fingers.set(event.pointerId, at);
      moved += Math.abs(dx) + Math.abs(dy);
      if (fingers.size >= 2) {
        const [a, b] = [...fingers.values()], gap = Math.hypot(a.x - b.x, a.y - b.y);
        G.view.x += dx / 2; G.view.y += dy / 2;
        if (spread) zoom(gap / spread, (a.x + b.x) / 2, (a.y + b.y) / 2);
        spread = gap;
      } else if (held && moved > 8) {
        held.held = true;
        held.x += dx / G.view.k / G.view.sx; held.y += dy / G.view.k / G.view.sy;
        wake(0.25);
      } else if (moved > 8) { G.view.x += dx; G.view.y += dy; draw(); }
    });
    const release = event => {
      if (!fingers.delete(event.pointerId)) return;
      spread = 0;
      if (held) held.held = false;
      tapped = event.type === 'pointerup' && moved <= 8 ? held : undefined;
      held = null;
    };
    // Select on click, not on finger-up: otherwise the same tap also presses the panel that opens under it.
    el.addEventListener('click', () => {
      if (tapped === undefined) return;
      const id = tapped && tapped.id; tapped = undefined;
      pick(id && id !== G.picked ? id : null);
    });
    el.addEventListener('pointerup', release);
    el.addEventListener('pointercancel', release);
    el.addEventListener('pointerleave', () => { if (G.hover) { G.hover = null; draw(); } });
    el.addEventListener('dblclick', event => { const at = point(event); zoom(1.8, at.x, at.y); });
    el.addEventListener('wheel', event => {
      event.preventDefault();
      const at = point(event); zoom(event.deltaY < 0 ? 1.15 : 1 / 1.15, at.x, at.y);
    }, { passive: false });
    $('#graphsearch').addEventListener('input', event => {
      G.query = event.target.value.trim().toLowerCase(); G.picked = null;
      renderSheet();
      fit(G.query ? G.nodes.filter(matches) : null);
    });
    $('#graphfit').addEventListener('click', () => { pick(null); fit(); });
    $('#graphfull').addEventListener('click', () => expand(!$('#graphwrap').classList.contains('full')));
    // Rotation and full screen change the canvas size; keep everything in view.
    new ResizeObserver(() => { if (box()) fit(); }).observe(el);
  }

  /* ---------- start page ---------- */
  function renderToday() {
    const panel = $('#today'); if (!panel || !G.nodes.length) return;
    const due = G.nodes.filter(isDue), weak = G.nodes.filter(node => stateOf(node) === 'weak');
    const tried = G.nodes.filter(node => node.answered);
    const next = weak.concat(due).filter((node, index, all) => all.indexOf(node) === index)
      .sort((a, b) => shareOf(a) - shareOf(b)).slice(0, 4);
    const tile = (value, label) => {
      const el = document.createElement('div'), number = document.createElement('b'), name = document.createElement('span');
      number.textContent = value; name.textContent = label; el.append(number, name); return el;
    };
    const tiles = document.createElement('div'); tiles.className = 'todaytiles';
    tiles.append(tile(due.length, 'due now'), tile(weak.length, 'weak'), tile(tried.length, `of ${G.nodes.length} tried`));
    panel.replaceChildren(tiles);
    if (next.length) {
      const title = document.createElement('div'); title.className = 'raillabel'; title.textContent = 'Study these next';
      panel.appendChild(title);
      next.forEach(node => {
        const row = document.createElement('button'); row.type = 'button'; row.className = 'todayrow';
        const dot = document.createElement('i'); dot.style.setProperty('--dot', STATES[stateOf(node)].color);
        const name = document.createElement('span'); name.textContent = node.label;
        const why = document.createElement('small');
        why.textContent = `${STATES[stateOf(node)].label}${isDue(node) ? ' · due' : ''}`;
        row.append(dot, name, why);
        row.addEventListener('click', () => practise(node));
        panel.appendChild(row);
      });
    }
    const map = document.createElement('button'); map.type = 'button'; map.className = 'ghost todaymap';
    map.textContent = 'See your knowledge map';
    map.addEventListener('click', () => window.app.showTab('progress'));
    panel.appendChild(map);
  }

  /* ---------- the same results as text and bars ---------- */
  function renderProgress() {
    const subjects = $('#coverage'), concepts = $('#topics');
    if (!subjects || !concepts) return;
    const line = (dotState, name, detail, action) => {
      const row = document.createElement('button'); row.type = 'button'; row.className = 'todayrow';
      if (dotState) {
        const dot = document.createElement('i'); dot.style.setProperty('--dot', STATES[dotState].color); row.append(dot);
      }
      const label = document.createElement('span'); label.textContent = name;
      const more = document.createElement('small'); more.textContent = detail;
      row.append(label, more); row.addEventListener('click', action);
      return row;
    };
    const show = id => { pick(id, true); $('#graphwrap').scrollIntoView({ block: 'start' }); };
    const groups = G.hubs.map(hub => {
      const inside = G.nodes.filter(node => node.hub === hub.label);
      return { hub, inside, tried: inside.filter(node => node.answered).length };
    }).sort((a, b) => b.tried / b.inside.length - a.tried / a.inside.length || b.inside.length - a.inside.length);
    subjects.replaceChildren(...groups.map(({ hub, inside, tried }) => {
      const row = line('', hub.label, `${tried} of ${inside.length} tried`, () => show(hub.id));
      const bar = document.createElement('div'); bar.className = 'subjectbar';
      ['strong', 'learning', 'weak'].forEach(state => {
        const share = inside.filter(node => stateOf(node) === state).length;
        if (!share) return;
        const part = document.createElement('i'); part.style.cssText = `flex:${share};background:${STATES[state].color}`;
        part.title = `${STATES[state].label}: ${share}`; bar.append(part);
      });
      const rest = document.createElement('i'); rest.style.flex = String(inside.length - tried); bar.append(rest);
      row.classList.add('subjectrow'); row.append(bar);
      return row;
    }));
    const done = G.nodes.filter(node => node.answered).sort((a, b) => shareOf(a) - shareOf(b));
    concepts.replaceChildren(...done.map(node => line(stateOf(node), node.label,
      `${STATES[stateOf(node)].label} · ${node.recent.filter(Boolean).length}/${node.recent.length}`, () => show(node.id))));
    if (!done.length) concepts.textContent = 'Answer a few questions and your results appear here.';
  }

  /* ---------- live updates ---------- */
  window.addEventListener('recall:answered', event => {
    const { concept, folder, correct } = event.detail || {};
    G.stale = true;
    const node = concept && G.nodes.find(item => item.members.some(
      member => member.concept_id === concept && member.folder === folder));
    if (!node) return;
    node.answered += 1;
    node.recent = node.recent.concat(correct ? 1 : 0).slice(-8);
    node.changed = true;
    renderChips(); renderSheet(); renderToday(); renderProgress(); save();
  });

  function open() {
    fitOnce(); draw();
    // Show what changed since the map was last looked at.
    const changed = G.nodes.filter(node => node.changed);
    changed.forEach(node => { delete node.changed; if (!calm.matches) G.pulses.set(node.id, performance.now()); });
    if (changed.length) { say(`Updated by your answers: ${changed.map(node => node.label).slice(0, 3).join(', ')}`); wake(0.06); }
    refresh(false);
  }

  function boot() { bind(); loadSaved(); refresh(true); }
  window.recallMap = { open, refresh, pick, expand, renderToday, state: G, stateOf };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();
})();
