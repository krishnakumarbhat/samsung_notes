'use strict';
/* Recall study workstation — self-contained app logic.
 * Contract (backend may 404 on new endpoints; degrade with clear error/empty states):
 *  GET  /api/state, /api/sources, /api/history,
 *       /api/intelligence {days,strengths,weaknesses,recommended,errors},
 *       /api/learning/history {sessions:[...]} (optional),
 *       /source?path=urlencoded#page=N (PDF iframe drawer)
 *  POST /api/studio {action,question,sources[]} -> {answer,sources:[{source,page}]}
 *  POST /api/exam/start|answer|finish
 *  POST /api/tutor/step {session_id?,sources[],message} -> {session_id,explanation,question,sources,feedback?}
 * No auto Gemini call on boot; no fake data; all dynamic text escaped. */

const $ = s => document.querySelector(s);
const $$ = s => [...document.querySelectorAll(s)];
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const num = (v, d = 0) => (Number.isFinite(+v) ? +v : d);
/* Legacy bank rows have page_num 0; a fragment must not be invented for them. */
const pageLabel = page => (page === undefined || page === null || page === '')
  ? '' : (num(page) > 0 ? ' · p.' + num(page) : ' · Page not verified');

/* ---------- API ---------- */
class ApiError extends Error {
  constructor(msg, status) { super(msg); this.status = status || 0; }
}
async function api(path, body, method = 'POST') {
  const init = body !== undefined
    ? { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }
    : { method };
  const r = await fetch(path, init);
  let j = null;
  try { j = await r.json(); } catch (_) { /* non-JSON body */ }
  if (!r.ok) throw new ApiError((j && (j.error || j.detail)) || `HTTP ${r.status}`, r.status);
  return j || {};
}
function isMissing(e) { return e instanceof ApiError && (e.status === 404 || e.status === 405); }
function errText(e) {
  if (isMissing(e)) return 'This endpoint is not available on the running server yet.';
  if (e instanceof TypeError || (e && e.name === 'TypeError')) {
    return navigator.onLine === false
      ? 'This device is offline.'
      : 'Can’t reach your laptop. This part needs it; the Bank tab works without it.';
  }
  return String(e && e.message || e);
}

function toast(text) {
  const t = $('#toast'); if (!t) return;
  t.textContent = text; t.classList.add('show');
  clearTimeout(toast._h); toast._h = setTimeout(() => t.classList.remove('show'), 3200);
}
function emptyState(title, detail, retry) {
  const box = document.createElement('div');
  box.className = 'empty';
  const h = document.createElement('h2'); h.textContent = title; box.appendChild(h);
  if (detail) { const p = document.createElement('p'); p.textContent = detail; box.appendChild(p); }
  if (retry) {
    const b = document.createElement('button');
    b.className = 'pri'; b.style.marginTop = '14px'; b.textContent = 'Retry';
    b.addEventListener('click', retry); box.appendChild(b);
  }
  return box;
}
function errorState(container, title, error, retry) {
  container.replaceChildren();
  const box = emptyState(title, errText(error), retry);
  box.querySelectorAll('h2').forEach(h => { h.style.color = 'var(--red)'; });
  container.appendChild(box);
}

/* ---------- Tabs ---------- */
function showTab(name) {
  if (!document.getElementById('p-' + name)) return;
  $$('nav button[data-p]').forEach(b => {
    b.classList.toggle('on', b.dataset.p === name);
    b.setAttribute('aria-current', b.dataset.p === name ? 'page' : 'false');
  });
  document.body.dataset.tab = name;
  document.body.classList.remove('nav-more', 'sources-open', 'folders-open');
  const more = $('#navmore');
  if (more) more.classList.toggle('on', !!document.querySelector('nav .navextra.on'));
  try { localStorage.setItem('recall.tab', name); } catch (_) { /* private mode */ }
  $$('section.pane').forEach(s => s.classList.toggle('on', s.id === 'p-' + name));
  if (name === 'progress' && window.recallMap) window.recallMap.open();
  if (name === 'history') loadHistory();
}
$$('nav button[data-p]').forEach(b => b.addEventListener('click', () => showTab(b.dataset.p)));

/* Reopen where the learner left off; the phone app starts on the offline Bank. */
const IN_APP = /RecallApp\//.test(navigator.userAgent);
function restoreTab() {
  let name = null;
  try { name = localStorage.getItem('recall.tab'); } catch (_) { /* private mode */ }
  const button = document.querySelector(`nav button[data-p="${CSS.escape(name || (IN_APP ? 'bank' : 'quiz'))}"]`);
  if (button) button.click();
}
/* Android back button: close the top layer. Returns false when nothing was open. */
function recallBack() {
  if (window.recallMap && window.recallMap.expand(false)) return true;
  if ($('#pdfdrawer').classList.contains('open')) { closePdfDrawer(); return true; }
  if ($('#syncmodal').classList.contains('show')) { bank.closeSync(); return true; }
  for (const layer of ['folders-open', 'sources-open', 'nav-more']) {
    if (document.body.classList.contains(layer)) { document.body.classList.remove(layer); return true; }
  }
  return false;
}

/* ---------- Sources & scope ---------- */
const state = { sources: [], folders: [], selected: new Set() };

function visibleSources() {
  const query = ($('#sourcefilter').value || '').trim().toLowerCase();
  const folder = $('#sourcefolder').value;
  return state.sources.filter(s => (!query || (s.source + ' ' + (s.folder || '')).toLowerCase().includes(query))
    && (!folder || s.source.startsWith(folder + '/')));
}
function updateSelection() {
  $('#selectioncount').textContent = state.selected.size + ' selected · ' + visibleSources().length + ' shown';
}
function selectVisible() { visibleSources().forEach(s => state.selected.add(s.source)); renderRail(); }
function clearSources() { state.selected.clear(); renderRail(); }

async function refreshSources() {
  try {
    const j = await api('/api/sources', undefined, 'GET');
    state.sources = Array.isArray(j.sources) ? j.sources : [];
    state.folders = Array.isArray(j.coverage && j.coverage.folders) ? j.coverage.folders : [];
    const folder = $('#sourcefolder'), previous = folder.value;
    folder.replaceChildren(new Option('All folders', ''));
    state.folders.forEach(f => folder.add(new Option(f.folder, f.folder_path || f.folder)));
    if ([...folder.options].some(o => o.value === previous)) folder.value = previous;
    renderRail();
    renderScopeSelect();
  } catch (e) {
    $('#srclist').replaceChildren();
    const box = emptyState('Sources unavailable',
      errText(e) + ' The rail keeps working with any already-loaded list; retry when the host is reachable.',
      refreshSources);
    $('#srclist').appendChild(box);
  }
}
function renderRail() {
  const list = $('#srclist'); list.replaceChildren();
  updateSelection();
  if (!state.sources.length) {
    const p = document.createElement('div');
    p.style.cssText = 'color:var(--dim);font-size:12.5px;padding:6px 2px';
    p.textContent = 'No local source PDFs indexed yet. Run the Desktop pipeline.';
    list.appendChild(p);
    return;
  }
  visibleSources().forEach(s => {
    const row = document.createElement('div');
    row.className = 'src' + (state.selected.has(s.source) ? ' sel' : '');
    row.title = [s.source, s.folder ? 'folder: ' + s.folder : '', s.status ? 'status: ' + s.status : '',
      s.pages ? s.pages + ' pages' : ''].filter(Boolean).join(' · ');
    const name = document.createElement('span'); name.textContent = s.source;
    const check = document.createElement('input'); check.type = 'checkbox'; check.checked = state.selected.has(s.source);
    check.setAttribute('aria-label', 'Select ' + s.source);
    check.addEventListener('click', ev => ev.stopPropagation());
    check.addEventListener('change', () => {
      if (check.checked) state.selected.add(s.source); else state.selected.delete(s.source);
      row.classList.toggle('sel', check.checked); updateSelection();
    });
    const meta = document.createElement('i'); meta.textContent = s.status === 'empty' ? 'no text' : (s.chunks ?? 0) + '¶';
    row.append(check, name, meta);
    row.addEventListener('click', ev => {
      if (ev.shiftKey) { openPdfDrawer(s.source); return; }
      if (state.selected.has(s.source)) state.selected.delete(s.source); else state.selected.add(s.source);
      row.classList.toggle('sel');
      check.checked = state.selected.has(s.source); updateSelection();
    });
    list.appendChild(row);
  });
}
function renderScopeSelect() {
  const sel = $('#quizscope'); const prev = sel.value;
  sel.replaceChildren();
  const opt = (v, label) => { const o = document.createElement('option'); o.value = v; o.textContent = label; sel.appendChild(o); };
  opt('Daily Adaptive Mix', 'Daily Adaptive Mix');
  state.folders.forEach(f => opt('folder:' + (f.folder_path || f.folder), 'Folder · ' + f.folder));
  state.sources.slice(0, 80).forEach(s => opt('note:' + s.source, 'Note · ' + s.source));
  if ([...sel.options].some(o => o.value === prev)) sel.value = prev;
}
function scopeSources() {
  const targeted = $('#quizscope').value;
  if (targeted && targeted.startsWith('topic:')) return [...state.selected, targeted];
  if (state.selected.size) return [...state.selected];
  const v = $('#quizscope').value;
  if (v && v !== 'Daily Adaptive Mix') return [v];
  return $('#sourcefolder').value ? ['folder:' + $('#sourcefolder').value] : [];
}

/* ---------- Uploads ---------- */
async function uploadFiles(list) {
  const ok = [...list].filter(f => /\.(pdf|md|txt)$/i.test(f.name) && f.size <= 15 * 1024 * 1024);
  if (!ok.length) { setStat('No supported PDF/markdown/txt files under the 15 MiB manual-upload limit.'); return; }
  setStat(`Indexing ${ok.length} file${ok.length > 1 ? 's' : ''}…`, true);
  let done = 0;
  for (const f of ok) {
    setStat(`Indexing ${f.name} (${++done}/${ok.length})…`, true);
    const b64 = btoa(await new Promise(res => { const r = new FileReader(); r.onload = () => res(r.result.split(',')[1]); r.readAsDataURL(f); }));
    try { await api('/api/upload', { files: [{ name: f.name, b64 }] }); } catch (e) { console.warn(f.name, e); }
  }
  setStat(`Indexed ${ok.length} files.`);
  refreshSources(); refreshState();
}
function setStat(t, busy) { const el = $('#ingeststat'); el.textContent = t; el.classList.toggle('busy', !!busy); }

/* ---------- State / intelligence ---------- */
async function refreshState() {
  try {
    const j = await api('/api/state', undefined, 'GET');
    const study = j.study || {};
    const pill = $('#activitypill');
    pill.style.display = 'inline-flex';
    pill.textContent = `${num(study.inactive_days)} inactive day(s) · cap ${num(study.daily_cap, 15)}/day`;
    const due = j.due || [];
    const dp = $('#duepill');
    if (due.length) {
      dp.style.display = 'inline-flex';
      $('#duetxt').textContent = `${due.length}/${num(study.daily_cap, 15)} due: ` +
        due.slice(0, 2).map(d => d.topic).join(', ');
    } else dp.style.display = 'none';
    return j;
  } catch (e) {
    console.warn('State unavailable', e);
  }
}
async function refreshIntelligence() {
  const el = $('#intelligence'); el.replaceChildren();
  let intel = null;
  try { intel = await api('/api/intelligence', undefined, 'GET'); }
  catch (e) {
    const p = document.createElement('p');
    p.textContent = isMissing(e) ? 'Learner intelligence endpoint not available on this server yet.'
      : 'Intelligence unavailable: ' + errText(e);
    el.appendChild(p); return;
  }
  const list = (title, items, cls) => {
    const h = document.createElement('h3'); h.textContent = title; el.appendChild(h);
    const ul = document.createElement('ul');
    (Array.isArray(items) ? items.slice(0, 8) : []).forEach(item => {
      const li = document.createElement('li'); if (cls) li.className = cls;
      li.textContent = fmtIntel(item);
      ul.appendChild(li);
    });
    if (!ul.children.length) { const li = document.createElement('li'); li.textContent = '—'; ul.appendChild(li); }
    el.appendChild(ul);
  };
  const h = document.createElement('h3');
  h.textContent = `Learner intelligence · last ${num(intel.days, 30)} days`;
  el.appendChild(h);
  if (num(intel.observations) === 0) {
    const p = document.createElement('p');
    p.textContent = 'No recorded study sessions in this window yet — nothing observed, so nothing is claimed.';
    el.appendChild(p);
    return;
  }
  list('Strengths', intel.strengths);
  list('Weaknesses', intel.weaknesses);
  list('Recommended', intel.recommended);
  list('Recent errors', intel.errors, 'err');
}
function fmtIntel(item) {
  if (typeof item === 'string') return item;
  if (item && typeof item === 'object') {
    if (item.topic) {
      const attempts = item.attempts === undefined ? '' : ` · ${num(item.attempts)} attempts`;
      return `${item.topic} · ${num(item.pct)}%${attempts}`;
    }
    if (item.tag) return `${item.tag} · ${num(item.count)}×`;
  }
  return String(item);
}

/* ---------- Coverage ---------- */
/* ---------- Studio ---------- */
let studioAction = 'chat';
function studio(action) {
  studioAction = action;
  $$('.studiobtn').forEach(x => x.classList.toggle('active', x.textContent.trim().toLowerCase() === action));
  runStudio();
}
async function runStudio() {
  const q = $('#studioq').value.trim() || (studioAction !== 'chat' ? studioAction : '');
  const out = $('#studioout');
  if (!q) { out.replaceChildren(emptyState('Ask something first', 'Type a question or topic, pick sources in the rail, then run an action.')); return; }
  out.replaceChildren(emptyState('Working…', 'Sending to the studio endpoint.'));
  try {
    const j = await api('/api/studio', { action: studioAction, question: q, sources: scopeSources() });
    out.replaceChildren();
    const box = document.createElement('div'); box.className = 'studio-result';
    richText(box, String(j.answer || ''));
    out.appendChild(box);
    const cites = (j.sources || []).filter(c => c && c.source);
    if (cites.length) out.appendChild(citationChips(cites));
  } catch (e) {
    errorState(out, 'Studio unavailable', e, runStudio);
  }
}
function citationChips(cites) {
  const wrap = document.createElement('div'); wrap.className = 'chips';
  cites.forEach(c => {
    if (!c || !c.source) return;
    wrap.appendChild(sourceAnchor(c.source, c.page,
      'chip', c.source + pageLabel(c.page)));
  });
  return wrap;
}
/* Anchor whose left-click opens the probed drawer; href kept for open-in-new-tab. */
function sourceAnchor(source, page, cls, text) {
  const a = document.createElement('a');
  a.className = cls; a.target = '_blank'; a.rel = 'noopener';
  const verified = num(page) > 0;
  a.href = '/source?path=' + encodeURIComponent(source) + (verified ? '#page=' + num(page) : '');
  a.textContent = text;
  a.title = verified ? 'Open at page ' + num(page)
    : 'Page not verified for this legacy row; the note is still linked.';
  a.addEventListener('click', ev => { ev.preventDefault(); openPdfDrawer(source, verified ? page : undefined); });
  return a;
}

/* ---------- Tutor ---------- */
const tutor = { session: null, pending: false };
async function askTutor() {
  const input = $('#tutorq');
  const msg = input.value.trim();
  if (!msg || tutor.pending) return;
  const sourceScope = scopeSources(), fingerprint = [...sourceScope].sort().join('|');
  if (tutor.scope !== fingerprint) { tutor.session = null; tutor.scope = fingerprint; }
  input.value = '';
  appendTutor('you', msg);
  tutor.pending = true;
  $('#tutorsend').disabled = true;
  const wait = appendTutor('bot', 'Reading your notes…');
  try {
    const j = await api('/api/tutor/step', {
      session_id: tutor.session || undefined,
      sources: sourceScope,
      message: msg
    });
    if (j.session_id) tutor.session = j.session_id;
    wait.remove();
    const node = appendTutor('bot', j.explanation || '');
    if (j.feedback) {
      const fb = document.createElement('div');
      fb.className = 'explain'; fb.textContent = j.feedback;
      node.appendChild(fb);
    }
    if (j.question) {
      const q = document.createElement('div');
      q.className = 'qq'; q.style.fontSize = '16px'; q.textContent = j.question;
      node.appendChild(q);
      const form = document.createElement('form');
      form.className = 'verify-row';
      const box = document.createElement('input');
      box.type = 'text'; box.maxLength = 400; box.required = true;
      box.placeholder = 'Your short answer…';
      box.setAttribute('aria-label', 'Verification answer');
      const send = document.createElement('button');
      send.className = 'pri'; send.type = 'submit'; send.textContent = 'Check';
      form.append(box, send);
      form.addEventListener('submit', ev => {
        ev.preventDefault();
        const v = box.value.trim();
        if (!v) return;
        // Retire this turn's input so only one active verification box exists.
        form.querySelectorAll('input,button').forEach(el => { el.disabled = true; });
        input.value = v; askTutor();
      });
      node.appendChild(form);
    }
    if (Array.isArray(j.sources) && j.sources.length) {
      node.appendChild(citationChips(j.sources.map(s => typeof s === 'string' ? { source: s } : s)));
    }
    if (!j.explanation && !j.question && !j.feedback) {
      node.textContent = 'The tutor returned an empty step.';
    }
    renderMath(node);
  } catch (e) {
    wait.remove();
    appendTutor('bot', 'Tutor unavailable — ' + errText(e), true);
    const forms = $$('.verify-row');
    if (forms.length) forms[forms.length-1].querySelectorAll('input,button').forEach(el => { el.disabled = false; });
  } finally {
    tutor.pending = false;
    $('#tutorsend').disabled = false;
    input.focus();
  }
}
function appendTutor(cls, text, isError) {
  const d = document.createElement('div');
  d.className = 'msg ' + (cls === 'you' ? 'you' : '');
  if (isError) d.style.color = 'var(--red)';
  richText(d, text);
  $('#tutorchat').appendChild(d);
  $('#tutorchat').scrollTop = 1e9;
  return d;
}

/* ---------- Exam ---------- */
const exam = { id: null, questions: [], deadline: 0, mode: 'practice', index: 0, answers: {}, finished: false, timer: null };
let quizMode = 'practice';

function setMode(m) {
  quizMode = m === 'exam' ? 'exam' : 'practice';
  $$('.modepill').forEach(b => b.classList.toggle('active',
    b.textContent.trim().toLowerCase() === quizMode));
}

async function startQuiz() {
  if (exam.pending) return;
  exam.pending = true;
  stopTimer();
  const card = $('#quizcard');
  card.replaceChildren(emptyState('Building your session…', 'Writing new questions from your notes. After about 20 seconds the rest come from your saved bank.'));
  try {
    const j = await api('/api/exam/start', {
      sources: scopeSources(),
      mode: quizMode,
      count: 25,
      duration_minutes: 45
    });
    exam.id = j.id;
    exam.questions = Array.isArray(j.questions) ? j.questions : [];
    exam.mode = j.mode === 'exam' ? 'exam' : 'practice';
    exam.deadline = parseDeadline(j.deadline);
    exam.index = 0; exam.answers = {}; exam.finished = false;
    if (!exam.questions.length) { card.replaceChildren(emptyState('No questions returned', 'The server returned an empty question set for this scope.')); return; }
    renderExam();
    startTimer();
    if (j.from_bank) window.recallToast?.(`${j.from_bank} of ${exam.questions.length} questions are from your saved bank`);
  } catch (e) {
    card.replaceChildren(emptyState('Could not start session', errText(e), startQuiz));
  } finally {
    exam.pending = false;
  }
}
function parseDeadline(d) {
  if (typeof d === 'number') return d > 1e12 ? d : d * 1000;
  const t = Date.parse(d);
  return Number.isFinite(t) ? t : Date.now() + 45 * 60000;
}
function startTimer() {
  stopTimer();
  exam.timer = setInterval(() => {
    const left = exam.deadline - Date.now();
    const el = $('#examtimer');
    if (!el) { stopTimer(); return; }
    if (left <= 0) { stopTimer(); el.textContent = '00:00'; el.classList.add('warn'); finishExam(true); return; }
    const m = Math.floor(left / 60000), s = Math.floor(left / 1000) % 60;
    el.textContent = String(m).padStart(2, '0') + ':' + String(s).padStart(2, '0');
    el.classList.toggle('warn', left < 60000);
  }, 500);
}
function stopTimer() { if (exam.timer) { clearInterval(exam.timer); exam.timer = null; } }

function renderExam() {
  const card = $('#quizcard'); card.replaceChildren();
  const wrap = document.createElement('div'); wrap.className = 'qcard';

  const head = document.createElement('div'); head.className = 'qtopic';
  const modeChip = document.createElement('span'); modeChip.className = 'modechip';
  modeChip.textContent = exam.mode === 'exam' ? 'Exam · silent until finish' : 'Practice · instant feedback';
  const timer = document.createElement('span'); timer.id = 'examtimer'; timer.className = 'timer';
  timer.textContent = '--:--';
  const finish = document.createElement('button');
  finish.className = 'ghost'; finish.textContent = 'Finish'; finish.style.marginLeft = 'auto';
  finish.addEventListener('click', () => finishExam(false));
  head.append(modeChip, timer, finish);

  const palette = document.createElement('div');
  palette.className = 'palette'; palette.id = 'palette';

  const q = document.createElement('div');
  q.className = 'qq'; q.id = 'examq';

  const opts = document.createElement('div'); opts.id = 'examopts';

  const nav = document.createElement('div'); nav.className = 'finishbar';
  const prev = document.createElement('button'); prev.className = 'ghost'; prev.textContent = '← Prev';
  const mark = document.createElement('button'); mark.className = 'ghost'; mark.textContent = 'Mark';
  const clear = document.createElement('button'); clear.className = 'ghost'; clear.textContent = 'Clear';
  const next = document.createElement('button'); next.className = 'ghost'; next.textContent = 'Next →';
  prev.addEventListener('click', () => jump(exam.index - 1));
  next.addEventListener('click', () => jump(exam.index + 1));
  mark.addEventListener('click', () => toggleMark());
  clear.addEventListener('click', () => clearAnswer());
  nav.append(prev, mark, clear, next);

  const fb = document.createElement('div'); fb.id = 'examfeedback';

  wrap.append(head, palette, q, opts, fb, nav);
  card.appendChild(wrap);
  renderQuestion();
  renderPalette();
  renderMath(wrap);
}
function renderPalette() {
  const pal = $('#palette'); if (!pal) return;
  pal.replaceChildren();
  exam.questions.forEach((qq, i) => {
    const b = document.createElement('button');
    b.className = 'palbtn'; b.textContent = String(i + 1);
    b.title = 'Question ' + (i + 1);
    const a = exam.answers[qq.id] || {};
    if (a.marked) b.classList.add('marked');
    if (a.choice !== undefined && a.choice !== null) {
      b.classList.add('answered');
      if (a.feedback) b.classList.add(a.feedback.correct ? 'done-good' : 'done-bad');
    }
    if (i === exam.index) b.classList.add('active');
    b.addEventListener('click', () => jump(i));
    pal.appendChild(b);
  });
}
function jump(i) {
  if (i < 0 || i >= exam.questions.length) return;
  exam.index = i;
  renderQuestion(); renderPalette();
}
function currentQ() { return exam.questions[exam.index]; }
function renderQuestion() {
  const q = $('#examq'), opts = $('#examopts'), fb = $('#examfeedback');
  if (!q || !opts || !fb) return;
  const item = currentQ();
  richText(q, (exam.index + 1) + '. ' + (item.question || ''));
  fb.replaceChildren();
  opts.replaceChildren();
  const a = exam.answers[item.id] || {};
  (item.options || []).forEach((text, idx) => {
    const b = document.createElement('button');
    b.className = 'opt';
    if (a.choice === idx) b.classList.add('selected');
    if (a.feedback) {
      if (idx === a.feedback.correct_index) b.classList.add('good');
      else if (a.choice === idx) b.classList.add('badd');
      b.disabled = true;
    }
    b.textContent = String.fromCharCode(65 + idx) + '. ' + text;
    b.addEventListener('click', () => answer(idx));
    opts.appendChild(b);
  });
  if (item.source && item.source.source) {
    const cite = document.createElement('span');
    cite.className = 'citation';
    cite.appendChild(sourceAnchor(item.source.source, item.source.page, '',
      item.source.source + pageLabel(item.source.page)));
    opts.appendChild(cite);
  }
  if (a.feedback) showFeedback(a.feedback, a.choice);
  renderMath(opts);
}
function showFeedback(fb, choice) {
  const box = $('#examfeedback'); if (!box) return;
  const d = document.createElement('div');
  d.className = 'explain' + (fb.correct ? '' : ' no');
  let text = fb.correct ? 'Correct.' : (choice === null || choice === undefined ? 'Not answered.' : 'Incorrect.');
  if (fb.explanation) text += ' ' + fb.explanation;
  richText(d, text);
  box.appendChild(d);
}
async function answer(choice) {
  const item = currentQ();
  const prev = exam.answers[item.id] || {};
  const payload = { exam_id: exam.id, question_id: item.id, choice, marked: !!prev.marked };
  const optimistic = { ...prev, choice };
  exam.answers[item.id] = optimistic;
  renderQuestion(); renderPalette();
  try {
    const j = await api('/api/exam/answer', payload);
    if (j.feedback) {
      exam.answers[item.id] = { ...optimistic, feedback: j.feedback };
      renderQuestion(); renderPalette();
    }
    if (j.saved) toast('Answer saved');
  } catch (e) {
    toast('Save failed: ' + errText(e));
  }
}
async function toggleMark() {
  const item = currentQ();
  const prev = exam.answers[item.id] || {};
  const marked = !prev.marked;
  exam.answers[item.id] = { ...prev, marked };
  renderPalette();
  try {
    await api('/api/exam/answer', {
      exam_id: exam.id, question_id: item.id,
      choice: prev.choice === undefined ? null : prev.choice, marked
    });
    toast(marked ? 'Marked for review' : 'Unmarked');
  } catch (e) { toast('Mark failed: ' + errText(e)); }
}
async function clearAnswer() {
  const item = currentQ();
  const prev = exam.answers[item.id] || {};
  exam.answers[item.id] = { choice: null, marked: !!prev.marked };
  renderQuestion(); renderPalette();
  try {
    await api('/api/exam/answer', { exam_id: exam.id, question_id: item.id, choice: null, marked: !!prev.marked });
  } catch (e) { toast('Clear failed: ' + errText(e)); }
}
async function finishExam(auto) {
  if (exam.finished) return;
  if (!auto && !confirm('Finish this session and see analytics?')) return;
  exam.finished = true;
  stopTimer();
  try {
    const j = await api('/api/exam/finish', { exam_id: exam.id });
    window.dispatchEvent(new CustomEvent('recall:answered'));
    renderResults(j);
  } catch (e) {
    exam.finished = false;
    const card = $('#quizcard');
    errorState(card, 'Could not finish session', e, startQuiz);
  }
}
function renderResults(j) {
  const card = $('#quizcard'); card.replaceChildren();
  const wrap = document.createElement('div'); wrap.className = 'qcard';

  const score = document.createElement('div');
  score.className = 'qq';
  score.textContent = `Score ${num(j.score)} / ${num(j.total)}`;
  wrap.appendChild(score);

  const results = Array.isArray(j.results) ? j.results : [];
  if (!results.length) {
    wrap.appendChild(emptyState('No results returned', 'The server returned an empty result set.'));
    card.appendChild(wrap); return;
  }
  results.forEach((r, i) => {
    const box = document.createElement('div'); box.className = 'result';
    const q = document.createElement('div'); q.className = 'q';
    richText(q, (i + 1) + '. ' + String(r.question || ''));
    const meta = document.createElement('div'); meta.className = 'meta';
    const sel = r.selected === null || r.selected === undefined ? 'not answered'
      : (r.options && r.options[r.selected]) || ('choice ' + r.selected);
    const correctText = (r.options && r.options[r.correct_index]) || ('choice ' + r.correct_index);
    richText(meta, `You: ${sel} · Correct: ${correctText}` + (r.error_tag ? ` · tag: ${r.error_tag}` : ''));
    box.append(q, meta);
    if (r.explanation) {
      const ex = document.createElement('div'); ex.className = 'explain';
      richText(ex, String(r.explanation)); box.appendChild(ex);
    }
    if (r.source) {
      const src = typeof r.source === 'string' ? { source: r.source } : r.source;
      if (src.source) box.appendChild(citationChips([src]));
    }
    wrap.appendChild(box);
  });
  const again = document.createElement('button');
  again.className = 'pri'; again.style.marginTop = '16px'; again.textContent = 'New session →';
  again.addEventListener('click', startQuiz);
  wrap.appendChild(again);
  card.appendChild(wrap);
}

/* ---------- History ---------- */
async function loadHistory() {
  const el = $('#histwrap'); el.replaceChildren();
  let hist = [], sessions = null;
  try {
    const j = await api('/api/history', undefined, 'GET');
    hist = Array.isArray(j.history) ? j.history : [];
  } catch (e) {
    errorState(el, 'History unavailable', e, loadHistory); return;
  }
  try {
    const lh = await api('/api/learning/history', undefined, 'GET');
    sessions = Array.isArray(lh.sessions) ? lh.sessions : null;
  } catch (_) { sessions = null; }
  let sessionSafe = true;
  try { if (sessions) JSON.stringify(sessions); } catch (_) { sessionSafe = false; }
  if (!sessionSafe) sessions = null;

  if (!hist.length && (!sessions || !sessions.length)) {
    el.appendChild(emptyState('No study sessions yet',
      'Every question you ask and every quiz you take is logged here by day.'));
    return;
  }
  const fmtDay = d => { const t = Date.parse(d + 'T12:00:00'); return Number.isFinite(t) ? new Date(t).toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' }) : d; };
  hist.forEach(d => {
    const day = document.createElement('details'); day.className = 'day'; day.open = hist.length <= 3;
    const sum = document.createElement('summary'); sum.className = 'dayhead';
    const h2 = document.createElement('h2'); h2.textContent = fmtDay(d.date);
    const s = document.createElement('span'); s.className = 'sum';
    const nq = (d.asked || []).length, nz = (d.quizzes || []).length;
    s.textContent = `${nq} question${nq === 1 ? '' : 's'} asked · ${nz} quiz${nz === 1 ? '' : 'zes'} (${num(d.correct)} correct)`;
    sum.append(h2, s);
    day.appendChild(sum);
    (d.asked || []).forEach(a => day.appendChild(hItem('asked', a.question, a.topic, '', a)));
    (d.quizzes || []).forEach(z => {
      const grade = z.grade ? ['', 'Again', 'Hard', 'Good', 'Easy'][z.grade] || 'quiz' : 'quiz';
      const suffix = z.mistake_pattern ? ' · ' + z.mistake_pattern : '';
      day.appendChild(hItem(z.pending ? 'unanswered' : grade, (z.pending ? '' : z.correct ? '✓ ' : '✗ ') + z.question + suffix,
        z.topic, z.pending ? '' : z.correct ? 'ok' : 'no', z));
    });
    el.appendChild(day);
  });
  if (sessions && sessions.length) {
    const sec = document.createElement('details'); sec.className = 'day exam-section'; sec.open = true;
    const sum = document.createElement('summary'); sum.className = 'dayhead';
    const h2 = document.createElement('h2'); h2.textContent = 'Recorded sessions';
    sum.appendChild(h2); sec.appendChild(sum);
    sessions.forEach(s => {
      const data = (s && typeof s === 'object' && s.data && typeof s.data === 'object') ? s.data : {};
      const created = num(s.created);
      const when = created
        ? new Date(created * (created < 1e12 ? 1000 : 1)).toLocaleString(undefined,
          { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })
        : '';
      const item = document.createElement('details'); item.className = 'history-session';
      const summary = document.createElement('summary'); summary.className = 'hitem';
      const mark = document.createElement('span'); mark.className = 'mark';
      mark.textContent = String(s.kind || 'session');
      const body = document.createElement('span'); body.className = 'qt';
      const bits = [];
      if (s.kind === 'exam') {
        const res = data.result;
        if (res && res.total !== undefined) bits.push(`score ${num(res.score)}/${num(res.total)}`);
        if (data.mode) bits.push(String(data.mode));
        bits.push(s.finished ? 'finished' : 'in progress — finish to reveal');
      } else if (s.kind === 'studio') {
        if (data.action) bits.push(String(data.action));
        if (data.question) bits.push(String(data.question).slice(0, 70));
      } else if (s.kind === 'tutor') {
        const turns = Array.isArray(data.turns) ? data.turns : [];
        bits.push(`${turns.length} turn${turns.length === 1 ? '' : 's'}`);
        const first = turns[0];
        const preview = first && (first.message || first.question);
        if (preview) bits.push(String(preview).slice(0, 60));
      }
      if (when) bits.push(when);
      body.textContent = bits.filter(Boolean).join(' · ') || String(s.id || 'session');
      body.title = String(s.id || '');
      summary.append(mark, body); item.appendChild(summary);
      if (s.kind === 'studio') {
        const content = document.createElement('div'); richText(content, data.answer || '');
        item.append(content, citationChips(data.sources || []));
      }
      if (s.kind === 'tutor') {
        (data.turns || []).forEach(turn => {
          const content = document.createElement('div'); content.className = 'history-turn';
          richText(content, `${turn.explanation || ''}\n\nVerification: ${turn.question || ''}\n\nYour input: ${turn.answer || ''}\n${turn.feedback || ''}`);
          if (turn.graded_previous) {
            const grade = document.createElement('p'), previous = turn.graded_previous;
            grade.textContent = `${previous.correct ? 'Correct' : 'Needs review'} · ${previous.error_tag || 'No error tag'}`
              + (previous.fsrs ? ` · FSRS stability ${previous.fsrs.stability ?? '—'} days · due ${previous.fsrs.due || '—'}` : '');
            content.appendChild(grade);
          }
          content.appendChild(citationChips(turn.sources || [])); item.appendChild(content);
        });
      }
      sec.appendChild(item);
      const results = data.result && Array.isArray(data.result.results) ? data.result.results : [];
      results.forEach(r => {
        const sub = document.createElement('details'); sub.className = 'history-question';
        const subSummary = document.createElement('summary'); subSummary.className = 'hitem';
        const m2 = document.createElement('span'); m2.className = 'mark';
        m2.textContent = r.correct ? '✓' : '✗';
        const t2 = document.createElement('span'); t2.className = 'qt ' + (r.correct ? 'ok' : 'no');
        const tag = r.error_tag ? ' · ' + r.error_tag : '';
        t2.textContent = String(r.question || '') + tag;
        renderMath(t2);
        subSummary.append(m2, t2); sub.appendChild(subSummary);
        const full = document.createElement('div'); full.className = 'history-full';
        richText(full, r.question || '');
        const options = document.createElement('ol'); options.type = 'A';
        (r.options || []).forEach((option,index) => {
          const line = document.createElement('li'); line.textContent = String(option)
            + (index === r.selected ? ' ← your choice' : '') + (index === r.correct_index ? ' ✓ correct' : '');
          renderMath(line);
          options.appendChild(line);
        });
        full.appendChild(options);
        const solution = document.createElement('div'); richText(solution, r.explanation || ''); full.appendChild(solution);
        const meta = document.createElement('p'); meta.textContent = r.error_tag ? 'Error tag: ' + r.error_tag : 'No error tag';
        if (r.fsrs) meta.textContent += ` · FSRS stability ${r.fsrs.stability_before ?? 'new'} → ${r.fsrs.stability ?? '—'} days · due ${r.fsrs.due || '—'}`;
        full.appendChild(meta);
        if (r.source) full.appendChild(citationChips([r.source]));
        sub.appendChild(full); item.appendChild(sub);
      });
    });
    el.appendChild(sec);
  }
}
function hItem(mark, text, topic, cls, record) {
  const item = document.createElement('details'); item.className = 'history-question';
  const summary = document.createElement('summary'); summary.className = 'hitem';
  const m = document.createElement('span'); m.className = 'mark'; m.textContent = mark;
  const t = document.createElement('span'); t.className = 'qt ' + (cls || ''); t.textContent = text; t.title = text;
  renderMath(t);
  const c = document.createElement('span'); c.className = 'chip'; c.textContent = topic || '';
  summary.append(m, t, c); item.appendChild(summary);
  const full = document.createElement('div'); full.className = 'history-full';
  richText(full, `${record?.question || text}\n\n${record?.answer || ''}\n\n${record?.feedback || ''}`);
  if (record?.source) full.appendChild(citationChips([{source: record.source, page: record.source_page}]));
  item.appendChild(full);
  return item;
}

/* ---------- PDF drawer (split screen, no arbitrary HTML) ----------
 * The backend resolves only NOTES_DIR-rooted or basename-only sources, so
 * folder-qualified names are probed with cheap Range GETs (no full download). */
async function probeSource(path) {
  const seen = [];
  const add = p => { if (p && !seen.includes(p)) seen.push(p); };
  add(path);
  if (path && !path.startsWith('/')) {
    // Backend prefers the compressed tree for category-relative logical paths.
    add('compressed/' + path);
    add('original/' + path);
    const base = path.split('/').pop();
    if (base && base !== path) add(base);
  }
  let sawNotPdf = false;
  for (const candidate of seen) {
    try {
      const r = await fetch('/source?path=' + encodeURIComponent(candidate),
        { headers: { Range: 'bytes=0-16' } });
      if (r.body && r.body.cancel) r.body.cancel();
      if (r.ok) return { path: candidate };
      if (r.status === 415) sawNotPdf = true;
    } catch (_) { /* try the next candidate */ }
  }
  return sawNotPdf ? { notPdf: true } : null;
}
async function openPdfDrawer(path, page) {
  if (!path) {
    const pick = [...state.selected][0] || (state.sources[0] && state.sources[0].source);
    if (!pick) { toast('No source selected — pick a source in the rail first.'); return; }
    path = pick;
  }
  if (IN_APP) { await openPageImages(String(path), Math.max(1, num(page, 1))); return; }
  const hit = await probeSource(String(path));
  if (!hit) { toast('Source not found on disk: ' + path); return; }
  if (hit.notPdf) { toast('Only PDF sources can be opened in the viewer.'); return; }
  const verified = num(page) > 0;
  const url = '/source?path=' + encodeURIComponent(hit.path) + (verified ? '#page=' + num(page) : '');
  $('#pdftitle').textContent = path + pageLabel(page);
  $('#pdfframe').src = url;
  $('#pdfdrawer').classList.add('open');
  $('#pdfdrawer').setAttribute('aria-hidden', 'false');
}
/* Android's web view cannot display PDFs, so the laptop sends pages as images. */
const viewer = { path: '', page: 1, pages: 1 };
async function openPageImages(path, page) {
  try {
    const info = await api('/source/info?path=' + encodeURIComponent(path), undefined, 'GET');
    viewer.path = path; viewer.pages = Math.max(1, num(info.pages, 1));
  } catch (e) { toast('Can’t open this note: ' + errText(e)); return; }
  $('#pdftitle').textContent = path.split('/').pop().replace(/__[0-9a-f-]{36}(?=\.pdf$)/i, '');
  document.body.classList.add('page-images');
  $('#pdfdrawer').classList.add('open');
  $('#pdfdrawer').setAttribute('aria-hidden', 'false');
  turnPage(Math.min(page, viewer.pages) - viewer.page);
}
function turnPage(step) {
  viewer.page = Math.min(viewer.pages, Math.max(1, viewer.page + step));
  $('#pdfimage').src = `/source/page?path=${encodeURIComponent(viewer.path)}&page=${viewer.page}`;
  $('#pdfcount').textContent = `${viewer.page} / ${viewer.pages}`;
  $('#pdfprev').disabled = viewer.page <= 1;
  $('#pdfnext').disabled = viewer.page >= viewer.pages;
  $('.pdfframewrap').scrollTo(0, 0);
}
function closePdfDrawer() {
  $('#pdfimage').removeAttribute('src');
  $('#pdfdrawer').classList.remove('open');
  $('#pdfdrawer').setAttribute('aria-hidden', 'true');
  $('#pdfframe').src = 'about:blank';
}

/* ---------- KaTeX (optional, local vendor primary) ---------- */
function richText(root, text) {
  // Fenced code is built with text nodes; no model-controlled HTML is executed.
  root.replaceChildren();
  const value = String(text ?? '');
  const pattern = /```([^\n]*)\n([\s\S]*?)```/g;
  let last = 0, match;
  const plain = s => { if (!s) return; const node = document.createElement('div'); node.className = 'rich-plain'; node.style.whiteSpace = 'pre-wrap'; node.textContent = s; root.appendChild(node); };
  while ((match = pattern.exec(value)) !== null) {
    plain(value.slice(last, match.index));
    const pre = document.createElement('pre'), code = document.createElement('code');
    const language = match[1].trim().replace(/[^a-zA-Z0-9_-]/g, '');
    if (language) code.className = 'language-' + language;
    code.textContent = match[2]; pre.appendChild(code); root.appendChild(pre);
    if (window.hljs) { try { window.hljs.highlightElement(code); } catch (_) {} }
    last = pattern.lastIndex;
  }
  plain(value.slice(last)); renderMath(root);
}

function renderMath(root) {
  if (typeof window.renderMathInElement !== 'function') return;
  try {
    window.renderMathInElement(root, {
      delimiters: [
        { left: '$$', right: '$$', display: true },
        { left: '$', right: '$', display: false },
        { left: '\\[', right: '\\]', display: true },
        { left: '\\(', right: '\\)', display: false }
      ],
      throwOnError: false
    });
  } catch (_) { /* math rendering is optional */ }
}

/* ---------- Boot (GET only — no Gemini call) ---------- */
async function boot() {
  $('#sourcefilter').addEventListener('input', renderRail);
  $('#sourcefolder').addEventListener('change', renderRail);
  $$('.modepill').forEach(b => b.classList.toggle('active', b.textContent.trim().toLowerCase() === quizMode));
  $('#folder').addEventListener('change', e => uploadFiles(e.target.files));
  $('#files').addEventListener('change', e => uploadFiles(e.target.files));
  $('#tutorq').addEventListener('keydown', e => { if (e.key === 'Enter') askTutor(); });
  $('#studioq').addEventListener('keydown', e => { if (e.key === 'Enter') runStudio(); });
  document.addEventListener('keydown', e => { if (e.key === 'Escape') closePdfDrawer(); });

  const today = document.createElement('div'); today.id = 'today';
  $('#quizcard').replaceChildren(today);

  document.body.classList.toggle('in-app', IN_APP);
  $('#pdfprev').addEventListener('click', () => turnPage(-1));
  $('#pdfnext').addEventListener('click', () => turnPage(1));
  $('#pdfimage').addEventListener('click', () => $('#pdfimage').classList.toggle('zoomed'));
  $('#pdfimage').addEventListener('error', () => { if (viewer.path) toast('That page could not be loaded.'); });
  $('#navmore').addEventListener('click', () => document.body.classList.toggle('nav-more'));
  $('#main').addEventListener('click', () => document.body.classList.remove('sources-open'));
  restoreTab();

  await Promise.allSettled([
    refreshState(), refreshSources(), refreshIntelligence()
  ]);
  const chunks = state.sources.reduce((n, s) => n + num(s.chunks), 0);
  setStat(`${chunks} chunks ready across ${state.sources.length} source(s).`);
}

/* Expose handlers used by inline markup. */
window.app = {
  showTab, setMode, startQuiz, askTutor, runStudio, studio,
  openPdfDrawer, closePdfDrawer, uploadFiles, selectVisible, clearSources
};

if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
else boot();
