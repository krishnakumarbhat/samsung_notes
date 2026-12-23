/* Today screen: three tasks, a 50/10 focus timer, a one-minute night log and
 * the weekly review.
 *
 * Every edit is saved on this device first (localStorage) and uploaded when the
 * laptop is reachable, so the screen works offline.  Each field keeps its own
 * edit time and the newest edit of that field wins, so two devices never erase
 * each other; focus blocks carry an id so a retried upload is counted once.
 */
(function () {
  'use strict';

  const TICKS = {
    puja: 'Pūjā', exercise: 'Exercise', deep_work: 'Deep work',
    drill: '20-min coding drill, no AI', screens_off: 'Screens off by 22:00'
  };
  const FOCUS_MIN = 50, BREAK_MIN = 10;
  const DAYS = 'recall.today.days', FOCUS = 'recall.today.focus', TIMER = 'recall.today.timer';
  const $ = selector => document.querySelector(selector);
  const pad = value => String(value).padStart(2, '0');
  const dayKey = (date = new Date()) =>
    `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
  const T = { day: dayKey(), view: null, tick: null, saveTimer: null, syncing: null };

  function load(key, fallback) {
    try { return JSON.parse(localStorage.getItem(key)) || fallback; } catch (_) { return fallback; }
  }
  function store(key, value) {
    try { localStorage.setItem(key, JSON.stringify(value)); return true; } catch (_) { return false; }
  }
  const blank = () => ({ tasks: ['', '', ''], done: [false, false, false],
    energy: null, clarity: null, pickups: null, social_minutes: null, note: '', goals: '' });
  const record = day => load(DAYS, {})[day] || { entry: {}, times: {}, pending: false };
  function entry() {
    const base = blank(), row = { ...base, ...record(T.day).entry };
    // A synced list may be shorter than three; a gap would upload as null and be refused.
    ['tasks', 'done'].forEach(key => { row[key] = base[key].map((empty, index) => row[key][index] ?? empty); });
    return row;
  }

  function change(patch) {
    const days = load(DAYS, {}), row = record(T.day), now = Date.now() / 1000;
    Object.assign(row.entry, patch);
    Object.keys(patch).forEach(key => { row.times[key] = now; });
    days[T.day] = { ...row, pending: true };
    // Uploaded days older than five weeks live on the laptop only.
    const cutoff = dayKey(new Date(Date.now() - 35 * 864e5));
    Object.keys(days).forEach(key => { if (key < cutoff && !days[key].pending) delete days[key]; });
    status(store(DAYS, days) ? 'Saved on this device' : 'Could not save: storage is full');
    clearTimeout(T.saveTimer);
    T.saveTimer = setTimeout(sync, 1200);
  }

  /* ---------- upload and refresh ---------- */
  async function call(path, body) {
    const response = await fetch(path, {
      signal: AbortSignal.timeout(6000),
      ...(body ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {})
    });
    if (!response.ok) throw new Error('HTTP ' + response.status);
    return response.json();
  }
  function sync() {
    if (!T.syncing) T.syncing = upload().finally(() => { T.syncing = null; });
    return T.syncing;
  }
  async function upload() {
    try {
      for (const block of load(FOCUS, [])) {
        await call('/api/today/focus', block);
        store(FOCUS, load(FOCUS, []).filter(row => row.client_id !== block.client_id));
      }
      for (const [day, row] of Object.entries(load(DAYS, {}))) {
        if (!row.pending) continue;
        await call('/api/today', { day, entry: row.entry, times: row.times });
        const days = load(DAYS, {});
        if (days[day] && JSON.stringify(days[day].times) === JSON.stringify(row.times)) {
          days[day].pending = false;
          store(DAYS, days);
        }
      }
      const view = await call('/api/today?day=' + T.day);
      const mine = record(view.day);
      const newer = Object.keys(view.times).filter(key => view.times[key] > (mine.times[key] || 0));
      T.view = view;
      if (newer.length) {
        newer.forEach(key => { mine.entry[key] = view.entry[key]; mine.times[key] = view.times[key]; });
        store(DAYS, { ...load(DAYS, {}), [view.day]: mine });
        if (!editing()) render();
      }
      summary();
      status('Saved on your laptop');
    } catch (_) {
      status('Saved on this device · uploads when your laptop is reachable');
    }
  }
  const editing = () => $('#p-today').contains(document.activeElement)
    && /^(INPUT|TEXTAREA)$/.test(document.activeElement.tagName);
  function status(text) {
    const line = $('#todaystatus');
    if (line) line.textContent = text;
  }

  /* ---------- focus timer (survives closing the app) ---------- */
  function finishFocus() {
    const timer = load(TIMER, null);
    if (!timer || timer.kind !== 'focus') return;
    const minutes = Math.min(FOCUS_MIN, Math.round((Date.now() - timer.start) / 60000));
    localStorage.removeItem(TIMER);
    if (minutes < 1) return;
    store(FOCUS, load(FOCUS, []).concat({
      day: dayKey(new Date(timer.start)), minutes, client_id: `focus-${timer.start}-${timer.id}`
    }));
    if (minutes >= FOCUS_MIN) {
      store(TIMER, { kind: 'break', start: Date.now(), id: timer.id });
      if (navigator.vibrate) navigator.vibrate([200, 100, 200]);
      if (window.recallToast) window.recallToast('50 minutes done. Take 10 minutes off.');
    }
    if (dayKey(new Date(timer.start)) === T.day) {
      change({ deep_work: true });
      if (!editing()) render();
    }
    sync();
  }
  function clock() {
    const timer = load(TIMER, null), button = $('#focusbutton'), face = $('#focusclock');
    if (!button) return;
    if (dayKey() !== T.day && !editing()) { T.day = dayKey(); render(); sync(); return; }
    const length = (timer && timer.kind === 'break' ? BREAK_MIN : FOCUS_MIN) * 60;
    const left = timer ? length - Math.floor((Date.now() - timer.start) / 1000) : length;
    if (timer && left <= 0) {
      if (timer.kind === 'focus') finishFocus(); else localStorage.removeItem(TIMER);
      return;
    }
    face.textContent = `${pad(Math.floor(left / 60))}:${pad(left % 60)}`;
    button.textContent = !timer ? 'Start 50 min' : timer.kind === 'focus' ? 'Stop and save' : 'Skip break';
    $('#focuslabel').textContent = !timer ? 'One hard problem. Phone out of reach.'
      : timer.kind === 'focus' ? 'Focus' : 'Break';
  }
  function pressFocus() {
    const timer = load(TIMER, null);
    if (!timer) store(TIMER, { kind: 'focus', start: Date.now(), id: Math.random().toString(36).slice(2, 10) });
    else if (timer.kind === 'focus') finishFocus();
    else localStorage.removeItem(TIMER);
    clock();
  }

  /* ---------- drawing ---------- */
  function make(tag, props, ...children) {
    const node = Object.assign(document.createElement(tag), props || {});
    node.append(...children);
    return node;
  }
  const card = (title, ...children) =>
    make('div', { className: 'panel todaycard' }, make('h2', { textContent: title }), ...children);
  function field(label, key, max, value) {
    const input = make('input', { type: 'number', inputMode: 'numeric', min: key === 'energy' || key === 'clarity' ? 1 : 0, max, value: value ?? '' });
    input.addEventListener('input', () => {
      const number = input.value === '' ? null : Number(input.value);
      const good = number === null || (Number.isInteger(number) && number >= Number(input.min) && number <= max);
      input.setAttribute('aria-invalid', String(!good));
      if (good) change({ [key]: number });
    });
    return make('label', { className: 'todayfield' }, make('span', { textContent: label }), input);
  }
  function area(label, key, value) {
    const box = make('textarea', { rows: 2, maxLength: 500, value });
    box.addEventListener('input', () => change({ [key]: box.value }));
    return make('label', { className: 'todaytext' }, make('span', { textContent: label }), box);
  }
  function check(label, on, save) {
    const box = make('input', { type: 'checkbox', checked: !!on });
    box.addEventListener('change', () => save(box.checked));
    return make('label', { className: 'todaycheck' }, box, make('span', { textContent: label }));
  }
  function taskRow(index, data) {
    const box = make('input', { type: 'checkbox', checked: !!data.done[index], ariaLabel: `Task ${index + 1} done` });
    const text = make('input', { type: 'text', maxLength: 160, value: data.tasks[index] || '',
      placeholder: index ? 'Next task' : 'Most important task', ariaLabel: `Task ${index + 1}` });
    const put = (key, value) => {
      const list = entry()[key].slice();
      list[index] = value;
      change({ [key]: list });
    };
    box.addEventListener('change', () => put('done', box.checked));
    text.addEventListener('input', () => put('tasks', text.value));
    return make('div', { className: 'todaytask' }, box, text);
  }

  function summary() {
    const box = $('#todayweek'), view = T.view;
    if (!box) return;
    const review = $('#todaydue');
    if (!view) { box.textContent = 'Shows when your laptop is reachable.'; return; }
    review.textContent = view.due ? `Review ${view.due} due` : 'Nothing due: practise anyway';
    const { week, targets } = view, hours = minutes => +(minutes / 60).toFixed(1);
    const days = count => count === 1 ? '1 day' : `${count} days`;
    const rows = [
      ['Deep work', `${hours(week.deep_minutes)} h`, `${hours(targets.deep_minutes)} h`],
      ['Pūjā', days(week.puja), `${targets.puja} days`],
      ['Exercise', days(week.exercise), `${targets.exercise}+ days`],
      ['Coding drill', days(week.drill), 'daily'],
      ['Screens off by 22:00', days(week.screens_off), `${targets.screens_off} days`],
      ['Energy', week.energy ?? '–', `${targets.energy}+`],
      ['Clarity', week.clarity ?? '–', `${targets.energy}+`],
      ['Phone unlocks a day', week.pickups ?? '–', `under ${targets.pickups}`],
      ['Social media a day', week.social_minutes === null ? '–' : `${week.social_minutes} min`, `under ${targets.social_minutes} min`]
    ];
    const head = make('tr', null, ...['This week', 'Now', 'Target'].map(text => make('th', { textContent: text, scope: 'col' })));
    box.replaceChildren(make('table', null, make('thead', null, head), make('tbody', null,
      ...rows.map(row => make('tr', null, ...row.map(text => make('td', { textContent: text })))))));
  }

  function render() {
    const root = $('#todaywrap'), data = entry(), sunday = new Date().getDay() === 0;
    if (!root) return;
    const due = make('button', { className: 'ghost', id: 'todaydue', type: 'button', textContent: 'Review questions' });
    due.addEventListener('click', () => document.querySelector('nav button[data-p="bank"]').click());
    const focus = make('button', { className: 'pri', id: 'focusbutton', type: 'button' });
    focus.addEventListener('click', pressFocus);
    const ticks = Object.entries(TICKS).map(([key, label]) => check(label, data[key],
      on => change({ [key]: on })));
    const week = card(sunday ? 'Sunday review' : 'Your week', make('div', { id: 'todayweek' }),
      area('Three goals for next week', 'goals', data.goals));
    const cards = [
      card('Top 3 today', ...[0, 1, 2].map(index => taskRow(index, data)), due),
      card('Focus', make('div', { id: 'focusclock', role: 'timer' }), make('div', { id: 'focuslabel' }), focus),
      card('Done today', ...ticks),
      card('Night log', make('div', { className: 'todayfields' },
        field('Energy 1–10', 'energy', 10, data.energy), field('Clarity 1–10', 'clarity', 10, data.clarity),
        field('Phone unlocks', 'pickups', 2000, data.pickups),
        field('Social media, min', 'social_minutes', 1440, data.social_minutes)),
      area('What mattered today?', 'note', data.note)),
      week
    ];
    if (sunday) cards.unshift(cards.pop());
    const date = new Date().toLocaleDateString(undefined, { weekday: 'long', day: 'numeric', month: 'long' });
    root.replaceChildren(make('h1', { textContent: date }), make('p', { id: 'todaystatus', role: 'status' }),
      make('div', { className: 'todaygrid' }, ...cards));
    summary();
    clock();
  }

  function open() {
    T.day = dayKey();
    render();
    sync();
  }
  document.querySelector('nav button[data-p="today"]').addEventListener('click', open);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) { clock(); sync(); } });
  window.addEventListener('online', sync);
  setInterval(clock, 1000);
  open();
})();
