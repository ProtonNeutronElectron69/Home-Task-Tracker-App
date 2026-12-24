/* Home Task Tracker: the web app.
 * Reads and writes one JSON file in a private GitHub repo through the GitHub API.
 * This file contains no personal data; everything comes from the private repo after unlocking.
 */
(function () {
  'use strict';
  const L = window.Logic;
  const CONN_KEY = 'htt.connection';
  const THEME_KEY = 'htt.theme'; // 'auto', 'light' or 'dark'; read by the small script at the top of index.html
  const $ = (s, el) => (el || document).querySelector(s);
  const $$ = (s, el) => Array.from((el || document).querySelectorAll(s));

  const state = {
    conn: null,          // { repo, token, branch, path }
    data: null,          // contents of tasks.json
    tab: 'list',
    calMonth: null,      // "YYYY-MM"
    calMode: 'type',
    floor: 'Downstairs',
    room: null,          // selected room id on floorplan
  };

  // ---------- Small helpers ----------
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }
  function today() { return L.todayStr(); }
  function soonDays() { return (state.data.settings && state.data.settings.dueSoonDays) || L.DUE_SOON_DAYS; }
  function status(t) { return L.statusOf(t, today(), soonDays()); }
  function cat(id) { return state.data.categories.find(c => c.id === id) || { id: '', name: 'Other', color: '#8a96a3' }; }
  function room(id) { return state.data.rooms.find(r => r.id === id); }
  function roomName(id) { const r = room(id); return r ? r.name : 'No room'; }
  // A task can also belong to extra rooms (e.g. watering trees in both yards).
  function roomsOf(t) { return [t.room].concat(t.alsoRooms || []).filter(Boolean); }
  function inRoom(t, id) { return id ? roomsOf(t).includes(id) : roomsOf(t).length === 0; }
  function prettyDate(d) {
    const p = L.parse(d);
    return new Date(p.y, p.m - 1, p.d).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
  }
  // Short message at the bottom. With onUndo, it also shows an Undo button and stays longer.
  let toastTimer, toastMs, toastUndo = null;
  function toast(msg, isErr, onUndo) {
    const el = $('#toast');
    $('#toast-msg').textContent = msg;
    toastUndo = onUndo || null;
    $('#toast-undo').hidden = !toastUndo;
    el.className = 'toast' + (isErr ? ' err' : '');
    el.hidden = false;
    toastMs = toastUndo ? 8000 : isErr ? 6000 : 2500;
    startToastTimer();
  }
  function startToastTimer() {
    clearTimeout(toastTimer);
    toastTimer = setTimeout(hideToast, toastMs);
  }
  function hideToast() { clearTimeout(toastTimer); $('#toast').hidden = true; toastUndo = null; }
  // Don't let the message disappear while the mouse or keyboard is on it.
  ['mouseenter', 'focusin'].forEach(ev => $('#toast').addEventListener(ev, () => clearTimeout(toastTimer)));
  ['mouseleave', 'focusout'].forEach(ev => $('#toast').addEventListener(ev, () => { if (!$('#toast').hidden) startToastTimer(); }));
  $('#toast-undo').addEventListener('click', () => {
    const run = toastUndo;
    hideToast();
    if (run) run();
  });
  function setSync(text) { $('#sync').textContent = text; }

  // ---------- GitHub storage ----------
  function b64encode(str) {
    const bytes = new TextEncoder().encode(str);
    let bin = '';
    for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    return btoa(bin);
  }
  function b64decode(b64) {
    const bin = atob(b64.replace(/\s/g, ''));
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return new TextDecoder().decode(bytes);
  }
  function apiUrl(conn) {
    const path = conn.path.split('/').map(encodeURIComponent).join('/');
    return `https://api.github.com/repos/${conn.repo}/contents/${path}`;
  }
  function headers(conn) {
    return { Authorization: `Bearer ${conn.token}`, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28' };
  }
  async function explain(res) {
    if (res.status === 401) return 'GitHub did not accept the access key. It may have expired or been mistyped.';
    if (res.status === 403) return 'The access key is not allowed to do that. Check it has Contents: Read and write on this repository.';
    if (res.status === 404) return 'Could not find the repository or data file. Check the repository name.';
    let msg = '';
    try { msg = (await res.json()).message; } catch (e) { /* ignore */ }
    return `GitHub error ${res.status}${msg ? ': ' + msg : ''}`;
  }
  async function loadRemote(conn) {
    const res = await fetch(`${apiUrl(conn)}?ref=${encodeURIComponent(conn.branch)}`, { headers: headers(conn), cache: 'no-store' });
    if (!res.ok) throw new Error(await explain(res));
    const body = await res.json();
    return { data: JSON.parse(b64decode(body.content)), sha: body.sha };
  }
  async function saveRemote(conn, data, sha, message) {
    const res = await fetch(apiUrl(conn), {
      method: 'PUT',
      headers: Object.assign({ 'Content-Type': 'application/json' }, headers(conn)),
      body: JSON.stringify({ message, content: b64encode(JSON.stringify(data, null, 2) + '\n'), sha, branch: conn.branch }),
    });
    if (res.status === 409 || res.status === 422) return null; // someone else changed it; caller retries
    if (!res.ok) throw new Error(await explain(res));
    return true;
  }

  // Every change: grab the newest copy, apply the change, save. Retries if the file changed meanwhile.
  let busy = Promise.resolve();
  function commit(message, mutate) {
    busy = busy.then(async () => {
      setSync('Saving...');
      try {
        for (let attempt = 0; attempt < 3; attempt++) {
          const { data, sha } = await loadRemote(state.conn);
          mutate(data);
          if (await saveRemote(state.conn, data, sha, message)) {
            state.data = data;
            setSync('Saved');
            render();
            return true;
          }
        }
        throw new Error('Could not save because the file kept changing. Please try again.');
      } catch (e) {
        setSync('Not saved');
        toast(e.message, true);
        return false;
      }
    });
    return busy;
  }

  // Save a Done, Skip or Delay, then offer to undo it. `change` edits the task and may return a history entry.
  // `doneMsg` gets the updated task and returns the pop-up text.
  function commitWithUndo(verb, id, change, doneMsg) {
    const t0 = state.data.tasks.find(x => x.id === id);
    if (!t0) return;
    let undo = null;
    commit(`${verb}: ${t0.title}`, d => { undo = L.changeTask(d, id, change); }).then(ok => {
      const t = state.data && state.data.tasks.find(x => x.id === id);
      if (ok && t && undo) toast(doneMsg(t), false, () => undoLast(verb, t0.title, undo));
    });
  }
  function undoLast(verb, title, undo) {
    commit(`Undo ${verb.toLowerCase()}: ${title}`, d => {
      if (!L.undoChange(d, undo)) throw new Error(`"${title}" was changed again since then, so it was left as it is.`);
    }).then(ok => { if (ok) toast(`Undone. "${title}" is back how it was.`); });
  }

  // ---------- Startup and login ----------
  async function start() {
    try { state.conn = JSON.parse(localStorage.getItem(CONN_KEY) || 'null'); } catch (e) { state.conn = null; }
    if (!state.conn) return showLogin();
    setSync('Loading...');
    try {
      const { data } = await loadRemote(state.conn);
      state.data = data;
      showApp();
      setSync('Up to date');
    } catch (e) {
      showLogin(e.message);
    }
  }

  function showLogin(err) {
    $('#app').hidden = true;
    $('#login').hidden = false;
    const f = $('#login-form');
    if (state.conn) { f.repo.value = state.conn.repo; f.branch.value = state.conn.branch; f.path.value = state.conn.path; }
    $('#login-error').hidden = !err;
    $('#login-error').textContent = err || '';
  }

  $('#login-form').addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const f = ev.target;
    const repo = f.repo.value.trim().replace(/^https?:\/\/github\.com\//, '').replace(/\/$/, '');
    const conn = { repo, token: f.token.value.trim(), branch: f.branch.value.trim() || 'main', path: f.path.value.trim() || 'data/tasks.json' };
    $('#login-error').hidden = true;
    try {
      const { data } = await loadRemote(conn);
      state.conn = conn;
      state.data = data;
      localStorage.setItem(CONN_KEY, JSON.stringify(conn));
      f.token.value = '';
      showApp();
      setSync('Up to date');
    } catch (e) {
      showLogin(e.message);
    }
  });

  function showApp() {
    $('#login').hidden = true;
    $('#app').hidden = false;
    const t = today();
    if (!state.calMonth) state.calMonth = t.slice(0, 7);
    fillSelects();
    render();
  }

  // Refresh when coming back to the tab, so a phone and a laptop stay in sync.
  document.addEventListener('visibilitychange', async () => {
    if (document.hidden || !state.conn || !state.data) return;
    try { state.data = (await loadRemote(state.conn)).data; render(); setSync('Up to date'); } catch (e) { /* keep what we have */ }
  });

  function fillSelects() {
    const d = state.data;
    const catOpts = d.categories.map(c => `<option value="${esc(c.id)}">${esc(c.name)}</option>`).join('');
    const roomOpts = d.rooms.map(r => `<option value="${esc(r.id)}">${esc(r.name)}</option>`).join('');
    $('#f-category').innerHTML = '<option value="">All types</option>' + catOpts;
    $('#h-category').innerHTML = '<option value="">All types</option>' + catOpts;
    $('#f-room').innerHTML = '<option value="">All rooms</option>' + roomOpts + '<option value="__none">No room</option>';
    $('#h-room').innerHTML = '<option value="">All rooms</option>' + roomOpts + '<option value="__none">No room</option>';
    for (const f of [$('#task-form'), $('#done-form')]) {
      f.category.innerHTML = catOpts;
      f.room.innerHTML = '<option value="">No room</option>' + roomOpts;
    }
  }

  // ---------- Rendering ----------
  function render() {
    if (!state.data) return;
    renderSummary();
    $$('.tabs button').forEach(b => b.classList.toggle('active', b.dataset.tab === state.tab));
    $$('.tab').forEach(s => { s.hidden = s.id !== 'tab-' + state.tab; });
    if (state.tab === 'list') { renderList(); renderCalendar(); }
    if (state.tab === 'floorplan') renderFloorplan();
    if (state.tab === 'history') renderHistory();
  }

  function renderSummary() {
    const open = state.data.tasks.filter(t => !t.done);
    const over = open.filter(t => status(t) === 'overdue').length;
    const soon = open.filter(t => status(t) === 'soon').length;
    $('#summary').innerHTML =
      (over ? `<button class="pill overdue" data-jump="list">${over} overdue</button>` : '') +
      (soon ? `<button class="pill soon" data-jump="list">${soon} due soon</button>` : '') +
      `<button class="pill" data-jump="list">${open.length} open</button>`;
  }
  $('#summary').addEventListener('click', (e) => { if (e.target.dataset.jump) { state.tab = e.target.dataset.jump; render(); } });

  const ICON_SKIP = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 5l9 7-9 7z"/><path d="M19 5v14"/></svg>';
  const ICON_DELAY = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="13" r="8"/><path d="M12 9v4l2.5 2.5"/><path d="M9 2h6"/></svg>';

  function taskRow(t) {
    const st = status(t);
    const c = cat(t.category);
    const meta = [
      `<span class="chip" style="--c:${esc(c.color)}"><i></i>${esc(c.name)}</span>`,
      roomsOf(t).length ? `<span>${esc(roomsOf(t).map(roomName).join(' & '))}</span>` : '',
      `<span>${esc(L.describeRepeat(t.repeat, today()))}</span>`,
      t.priority ? `<span class="prio p${t.priority}">P${t.priority}</span>` : '',
      L.isSuggested(t) ? '<span class="tag" title="From the recommended Phoenix maintenance list">Suggested</span>' : '',
    ].join('');
    const dueText = L.describeDue(t, today()) + (t.due && !t.done ? `<div class="muted small">${esc(prettyDate(t.due))}</div>` : '');
    return `<div class="task st-${st}" data-task="${esc(t.id)}" data-due="${esc(t.due || '')}">
      ${t.done ? '<span class="done-gap"></span>' : `<button class="done-btn" data-done="${esc(t.id)}" title="Mark done" aria-label="Mark done">&#10003;</button>`}
      <div class="t-main"><div class="t-title">${esc(t.title)}</div><div class="t-meta">${meta}</div></div>
      <div class="t-due">${dueText}</div>
      ${!t.done && t.due ? `<div class="t-actions">
        ${t.repeat ? `<button class="icon-btn" data-skip="${esc(t.id)}" title="Skip this one" aria-label="Skip this one">${ICON_SKIP}</button>` : ''}
        <button class="icon-btn" data-delay="${esc(t.id)}" title="Delay" aria-label="Delay" aria-haspopup="menu">${ICON_DELAY}</button>
      </div>` : ''}
    </div>`;
  }

  function renderList() {
    const q = $('#f-search').value.trim().toLowerCase();
    const fc = $('#f-category').value, fr = $('#f-room').value, fp = $('#f-priority').value;
    const showDone = $('#f-showdone').checked;
    const tasks = state.data.tasks.filter(t =>
      (!q || (t.title + ' ' + (t.notes || '')).toLowerCase().includes(q)) &&
      (!fc || t.category === fc) &&
      (!fr || (fr === '__none' ? inRoom(t, '') : inRoom(t, fr))) &&
      (!fp || String(t.priority) === fp) &&
      (showDone || !t.done));
    const t0 = today();
    const monthOut = L.diffDays(t0, L.addMonths(t0, 1));
    const bucket = (t) => {
      if (t.done) return 'done';
      if (!t.due) return 'nodate';
      const days = L.diffDays(t0, t.due);
      if (days < 0) return 'overdue';
      if (days <= 7) return 'week';
      if (days <= 14) return 'twoweeks';
      if (days <= monthOut) return 'month';
      return 'later';
    };
    const groups = [
      ['overdue', 'Overdue'], ['week', 'Due in the next 7 days'], ['twoweeks', 'Due in 8 to 14 days'],
      ['month', 'Due within a month'], ['later', 'Coming up later'], ['done', 'Finished'],
    ];
    const byDue = (a, b) => (a.due || '').localeCompare(b.due || '') || a.title.localeCompare(b.title);
    const byPrio = (a, b) => (a.priority || 9) - (b.priority || 9) || a.title.localeCompare(b.title);
    const byDone = (a, b) => (b.doneDate || '').localeCompare(a.doneDate || '');
    let html = '';
    for (const [key, label] of groups) {
      const items = tasks.filter(t => bucket(t) === key).sort(key === 'done' ? byDone : byDue);
      if (!items.length) continue;
      html += `<div class="group g-${key}"><h3>${label} <span class="count">${items.length}</span></h3>${items.map(taskRow).join('')}</div>`;
    }
    $('#list').innerHTML = html || '<div class="empty">Nothing with a due date matches.</div>';

    // To-do items without a date get their own panel, sorted by priority.
    const nodate = tasks.filter(t => bucket(t) === 'nodate').sort(byPrio);
    let nd = '';
    for (const p of [1, 2, 3, 4, null]) {
      const items = nodate.filter(t => (t.priority || null) === p);
      if (!items.length) continue;
      nd += `<h4>${p ? 'P' + p : 'No priority'} <span class="count">${items.length}</span></h4>${items.map(taskRow).join('')}`;
    }
    $('#nodate').innerHTML = `<h3>No date set <span class="count">${nodate.length}</span></h3>` +
      (nd || '<p class="muted small">Nothing here. Tasks without a due date show up in this panel.</p>');
  }
  ['#f-search', '#f-category', '#f-room', '#f-priority', '#f-showdone'].forEach(s => $(s).addEventListener('input', renderList));

  // Clicking a task opens the editor; clicking the check mark marks it done.
  document.addEventListener('click', (e) => {
    const doneBtn = e.target.closest('[data-done]');
    if (doneBtn) { e.stopPropagation(); openDone(doneBtn.dataset.done); return; }
    const skipBtn = e.target.closest('[data-skip]');
    if (skipBtn) { skipTask(skipBtn.dataset.skip); return; }
    const delayBtn = e.target.closest('[data-delay]');
    if (delayBtn) { openDelayMenu(delayBtn); return; }
    const by = e.target.closest('[data-delay-by]');
    if (by) { delayTask(delayTaskId, by.dataset.delayBy); closeDelayMenu(); return; }
    if (!e.target.closest('#delay-menu')) closeDelayMenu();
    const row = e.target.closest('[data-task]');
    if (row) openTask(row.dataset.task);
  });

  // Skip the next repeat of a task, and note it in history.
  function skipTask(id) {
    const t0 = state.data.tasks.find(x => x.id === id);
    if (!t0 || !t0.repeat || !t0.due) return;
    commitWithUndo('Skip', id, t => {
      if (!t.repeat || !t.due) return null;
      const entry = { id: L.newId('h'), taskId: t.id, title: t.title, category: t.category, room: t.room || null, date: t.due, note: '', cost: null, skipped: true };
      t.due = L.nextDueAfterSkip(t);
      if (t.repeat.from === 'completion') t.start = t.due;
      return entry;
    }, t => `Skipped. Next one is ${prettyDate(t.due)}.`);
  }

  // Delay menu: push the due date back 1 day, 1 week or 2 weeks.
  let delayTaskId = null;
  function openDelayMenu(btn) {
    const menu = $('#delay-menu');
    delayTaskId = btn.dataset.delay;
    menu.hidden = false;
    const r = btn.getBoundingClientRect();
    const left = Math.min(window.scrollX + r.right - menu.offsetWidth, window.scrollX + document.documentElement.clientWidth - menu.offsetWidth - 8);
    menu.style.left = Math.max(8, left) + 'px';
    menu.style.top = (window.scrollY + r.bottom + 4) + 'px';
    menu.querySelector('button').focus();
  }
  function closeDelayMenu() { $('#delay-menu').hidden = true; delayTaskId = null; }
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeDelayMenu(); });
  window.addEventListener('scroll', closeDelayMenu, true);

  function delayTask(id, by) {
    const days = { '1d': 1, '1w': 7, '2w': 14 }[by];
    const t0 = state.data.tasks.find(x => x.id === id);
    if (!t0 || !t0.due || !days) return;
    const label = { '1d': '1 day', '1w': '1 week', '2w': '2 weeks' }[by];
    commitWithUndo(`Delay ${label}`, id, t => {
      if (t.due) t.due = L.addDays(t.due, days);
    }, t => `Delayed to ${prettyDate(t.due)}.`);
  }

  // ----- Calendar -----
  function renderCalendar() {
    const [y, m] = state.calMonth.split('-').map(Number);
    $('#cal-title').textContent = new Date(y, m - 1, 1).toLocaleDateString(undefined, { month: 'long', year: 'numeric' });
    $$('#cal-mode button').forEach(b => b.classList.toggle('active', b.dataset.mode === state.calMode));

    const first = L.fmt(y, m, 1);
    const startDow = new Date(y, m - 1, 1).getDay();
    const gridStart = L.addDays(first, -startDow);
    const gridEnd = L.addDays(gridStart, 41);
    const t0 = today();

    const events = {}; // date -> [{label, color, cls, taskId}]
    const push = (d, ev) => { (events[d] = events[d] || []).push(ev); };
    const statusColor = { overdue: 'var(--overdue)', soon: 'var(--soon)', upcoming: 'var(--upcoming)', done: 'var(--done)', nodate: 'var(--nodate)' };

    for (const t of state.data.tasks) {
      const st = status(t);
      L.occurrencesBetween(t, gridStart, gridEnd).forEach((d, i) => {
        const isNext = d === t.due;
        const color = state.calMode === 'type' ? cat(t.category).color : (isNext ? statusColor[st] : statusColor.upcoming);
        push(d, { label: t.title, color, taskId: t.id, cls: (isNext ? '' : ' future') + (isNext && st === 'overdue' ? ' is-overdue' : '') });
      });
    }
    // Overdue tasks also show on today so they aren't lost in a past month.
    if (t0 >= gridStart && t0 <= gridEnd) {
      for (const t of state.data.tasks) {
        if (status(t) === 'overdue' && t.due < gridStart) {
          push(t0, { label: 'Late: ' + t.title, color: state.calMode === 'type' ? cat(t.category).color : statusColor.overdue, taskId: t.id, cls: ' is-overdue' });
        }
      }
    }
    for (const h of state.data.history) {
      if (h.date < gridStart || h.date > gridEnd) continue;
      push(h.date, { label: h.title, color: state.calMode === 'type' ? cat(h.category).color : (h.skipped ? statusColor.nodate : statusColor.done), histId: h.id, cls: h.skipped ? ' is-skipped' : ' is-done' });
    }

    let html = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].map(d => `<div class="dow">${d}</div>`).join('');
    for (let i = 0; i < 42; i++) {
      const d = L.addDays(gridStart, i);
      const evs = events[d] || [];
      const cls = ['day', d.slice(0, 7) !== state.calMonth ? 'other' : '', d === t0 ? 'today' : ''].join(' ');
      const shown = evs.slice(0, 4).map(ev =>
        `<div class="ev${ev.cls}" style="--c:${esc(ev.color)}" ${ev.taskId ? `data-task="${esc(ev.taskId)}"` : `data-hist="${esc(ev.histId)}"`} title="${esc(ev.label)}">${esc(ev.label)}</div>`).join('');
      const more = evs.length > 4 ? `<div class="ev-more">+${evs.length - 4} more</div>` : '';
      html += `<div class="${cls}" data-date="${d}"><div class="num">${L.parse(d).d}</div>${shown}${more}</div>`;
    }
    $('#calendar').innerHTML = html;

    $('#cal-legend').innerHTML = state.calMode === 'type'
      ? state.data.categories.map(c => `<span><i class="sw" style="--c:${esc(c.color)}"></i>${esc(c.name)}</span>`).join('')
      : [['overdue', 'Overdue'], ['soon', 'Due soon'], ['upcoming', 'Upcoming'], ['done', 'Done']].map(([k, n]) => `<span><i class="sw st-${k}"></i>${n}</span>`).join('');
  }
  // Scroll the list to the first task due on or after a date.
  function jumpToDate(d) {
    const rows = $$('#list .task[data-due]').filter(r => r.dataset.due && r.dataset.due >= d);
    rows.sort((a, b) => a.dataset.due.localeCompare(b.dataset.due));
    const row = rows[0];
    if (!row) { toast('Nothing due on or after that day.'); return; }
    row.scrollIntoView({ behavior: 'smooth', block: 'center' });
    $$('#list .task.flash').forEach(r => r.classList.remove('flash'));
    $$(`#list .task[data-due="${row.dataset.due}"]`).forEach(r => r.classList.add('flash'));
    setTimeout(() => $$('#list .task.flash').forEach(r => r.classList.remove('flash')), 2000);
  }

  function shiftMonth(n) {
    const [y, m] = state.calMonth.split('-').map(Number);
    state.calMonth = L.addMonths(L.fmt(y, m, 1), n).slice(0, 7);
    renderCalendar();
  }
  $('#cal-prev').addEventListener('click', () => shiftMonth(-1));
  $('#cal-next').addEventListener('click', () => shiftMonth(1));
  $('#cal-today').addEventListener('click', () => { state.calMonth = today().slice(0, 7); renderCalendar(); });
  $('#cal-mode').addEventListener('click', (e) => { if (e.target.dataset.mode) { state.calMode = e.target.dataset.mode; renderCalendar(); } });
  $('#calendar').addEventListener('click', (e) => {
    if (!e.target.closest('[data-task],[data-hist]')) {
      const day = e.target.closest('[data-date]');
      if (day) jumpToDate(day.dataset.date);
      return;
    }
    const h = e.target.closest('[data-hist]');
    if (h) { state.tab = 'history'; $('#h-search').value = ''; render(); const el = $(`[data-hist-row="${CSS.escape(h.dataset.hist)}"]`); if (el) el.scrollIntoView({ block: 'center' }); }
  });

  // ----- Floorplan -----
  function roomTasks(id) { return state.data.tasks.filter(t => !t.done && inRoom(t, id || '')); }
  function roomState(id) {
    const ts = roomTasks(id).map(status);
    if (ts.includes('overdue')) return 'overdue';
    if (ts.includes('soon')) return 'soon';
    if (ts.includes('nodate')) return 'open';
    return 'clear';
  }
  const phoneQuery = window.matchMedia('(max-width: 760px)');
  phoneQuery.addEventListener('change', () => { if (state.data && state.tab === 'floorplan') renderFloorplan(); });

  function renderFloorplan() {
    const rooms = state.data.rooms;
    const floors = [...new Set(rooms.filter(r => r.floor && r.w).map(r => r.floor))];
    if (!floors.includes(state.floor)) state.floor = floors[0];
    $('#fp-floor').innerHTML = floors.map(f => `<button data-floor="${esc(f)}" class="${f === state.floor ? 'active' : ''}">${esc(f)}</button>`).join('');

    const outsideIds = ['backyard', 'frontyard'];
    let svg = '';
    const compact = phoneQuery.matches;
    for (const r of rooms.filter(r => r.floor === state.floor && r.w)) {
      const n = roomTasks(r.id).length;
      const st = roomState(r.id);
      const outside = outsideIds.includes(r.id) || /yard|patio|deck/i.test(r.name);
      if (compact) {
        // Phone: the whole map fits the screen, so use bigger text, short names and a count bubble.
        const label = r.short || r.name;
        const room = r.w - 20 - (n ? 56 : 0); // leave space for the count bubble
        const size = Math.max(20, Math.min(36, Math.floor(room / (label.length * 0.58))));
        svg += `<g class="room is-${st}${outside ? ' outside' : ''}${state.room === r.id ? ' selected' : ''}" data-room="${esc(r.id)}">
          <rect x="${r.x}" y="${r.y}" width="${r.w}" height="${r.h}" rx="4"></rect>
          <text x="${r.x + 10}" y="${r.y + size + 8}" style="font-size:${size}px">${esc(label)}</text>
          ${n ? `<circle class="count-bubble" cx="${r.x + r.w - 30}" cy="${r.y + 30}" r="22"></circle>
                 <text class="count-text" x="${r.x + r.w - 30}" y="${r.y + 30}">${n}</text>` : ''}
        </g>`;
      } else {
        svg += `<g class="room is-${st}${outside ? ' outside' : ''}${state.room === r.id ? ' selected' : ''}" data-room="${esc(r.id)}">
          <rect x="${r.x}" y="${r.y}" width="${r.w}" height="${r.h}" rx="4"></rect>
          <text x="${r.x + 12}" y="${r.y + 28}">${esc(r.name)}</text>
          ${n ? `<text class="badge" x="${r.x + 12}" y="${r.y + 50}">${n} task${n > 1 ? 's' : ''}</text>` : ''}
        </g>`;
      }
    }
    $('#floorplan').innerHTML = svg;

    const others = rooms.filter(r => !r.floor || !r.w);
    const noRoom = roomTasks('').length;
    $('#fp-other').innerHTML = '<span class="muted small" style="align-self:center">Not on the map:</span>' +
      others.map(r => `<button data-room="${esc(r.id)}" class="${state.room === r.id ? 'selected' : ''}"><i class="sw st-${roomState(r.id)}"></i>${esc(r.name)} (${roomTasks(r.id).length})</button>`).join('') +
      `<button data-room="__none" class="${state.room === '__none' ? 'selected' : ''}"><i class="sw st-${roomState('')}"></i>No room: vehicles, finances, etc. (${noRoom})</button>`;

    $('#btn-guide').hidden = !(state.data.guides && state.data.guides.watering);
    renderRoomPanel();
  }

  function openGuide() {
    const g = state.data.guides.watering;
    const safeUrl = u => (/^https:\/\//.test(u) ? u : '#');
    $('#guide').innerHTML = `<h2>${esc(g.title)}</h2>
      <p class="muted small">Days between waterings for established plants.</p>
      <div class="guide-wrap"><table>
        <tr><th>Plant</th>${g.seasons.map(x => `<th>${esc(x)}</th>`).join('')}<th>Water this deep</th></tr>
        ${g.rows.map(r => `<tr><td><b>${esc(r.plant)}</b></td>${r.days.map(x => `<td>${esc(x)}</td>`).join('')}<td>${esc(r.depth)}</td></tr>`).join('')}
      </table></div>
      <h3>How much water</h3>
      <ul><li><b>Shrubs:</b> ${esc(g.gallons.shrubs)}</li><li><b>Trees:</b> ${esc(g.gallons.trees)}</li><li>${esc(g.gallons.runtime)}</li></ul>
      <h3>Good to know</h3><ul>${g.notes.map(n => `<li>${esc(n)}</li>`).join('')}</ul>
      <h3>Sources</h3><ul class="small">${g.sources.map(x => `<li><a href="${esc(safeUrl(x.url))}" target="_blank" rel="noopener">${esc(x.name)}</a></li>`).join('')}</ul>`;
    $('#dlg-guide').showModal();
  }
  $('#btn-guide').addEventListener('click', openGuide);
  function renderRoomPanel() {
    const panel = $('#fp-panel');
    if (!state.room) { panel.innerHTML = '<h3>Pick a room</h3><p class="muted">Tap any room or yard to see its open tasks and past work.</p>'; return; }
    const id = state.room === '__none' ? '' : state.room;
    const name = id ? roomName(id) : 'No room';
    const open = roomTasks(id).sort((a, b) => (a.due || '9999').localeCompare(b.due || '9999') || (a.priority || 9) - (b.priority || 9));
    const hist = state.data.history.filter(h => (h.room || '') === id).sort((a, b) => b.date.localeCompare(a.date)).slice(0, 5);
    panel.innerHTML = `<h3>${esc(name)}</h3>
      ${open.length ? open.map(taskRow).join('') : '<p class="muted">Nothing open here.</p>'}
      <button class="primary" id="fp-add" style="margin-top:8px">+ Add task here</button>
      ${hist.length ? `<h4>Recent work</h4>${hist.map(h => `<div class="small"><b>${esc(h.date)}</b> ${esc(h.title)}</div>`).join('')}` : ''}`;
    $('#fp-add').addEventListener('click', () => openTask(null, { room: id }));
  }
  document.addEventListener('click', (e) => {
    const r = e.target.closest('[data-room]');
    if (r) {
      state.room = r.dataset.room;
      renderFloorplan();
      // On a phone the room details sit below the map, so bring them into view.
      if (window.matchMedia('(max-width: 760px)').matches) $('#fp-panel').scrollIntoView({ behavior: 'smooth', block: 'start' });
      return;
    }
    const f = e.target.closest('[data-floor]');
    if (f) { state.floor = f.dataset.floor; state.room = null; renderFloorplan(); }
  });

  // ----- History -----
  function renderHistory() {
    const q = $('#h-search').value.trim().toLowerCase();
    const fc = $('#h-category').value, fr = $('#h-room').value;
    const items = state.data.history.filter(h =>
      (!q || (h.title + ' ' + (h.note || '')).toLowerCase().includes(q)) &&
      (!fc || h.category === fc) &&
      (!fr || (fr === '__none' ? !h.room : h.room === fr))
    ).sort((a, b) => b.date.localeCompare(a.date));
    let html = '', year = '';
    for (const h of items) {
      if (h.date.slice(0, 4) !== year) { year = h.date.slice(0, 4); html += `<div class="year">${year}</div>`; }
      const c = cat(h.category);
      html += `<div class="hist" data-hist-row="${esc(h.id)}">
        <div class="h-date">${esc(prettyDate(h.date))}</div>
        <div class="h-main"><div class="t-title"><b>${esc(h.title)}</b>${h.skipped ? '<span class="skip-tag">Skipped</span>' : ''}</div>
          <div class="t-meta small muted"><span class="chip" style="--c:${esc(c.color)}"><i></i>${esc(c.name)}</span> ${h.room ? esc(roomName(h.room)) : ''} ${h.cost ? ' · $' + esc(h.cost) : ''}</div>
          ${h.note ? `<div class="h-note">${esc(h.note)}</div>` : ''}</div>
        <button class="h-del" data-del-hist="${esc(h.id)}" title="Remove this entry" aria-label="Remove entry">&#10005;</button>
      </div>`;
    }
    $('#history').innerHTML = html || '<div class="empty">No history yet. When you mark tasks done they show up here. Use "+ Log past work" to record older jobs, like when the air conditioner was replaced.</div>';
  }
  ['#h-search', '#h-category', '#h-room'].forEach(s => $(s).addEventListener('input', renderHistory));
  $('#history').addEventListener('click', (e) => {
    const b = e.target.closest('[data-del-hist]');
    if (!b) return;
    const h = state.data.history.find(x => x.id === b.dataset.delHist);
    if (!h || !confirm(`Remove "${h.title}" on ${h.date} from history?`)) return;
    commit(`Remove history: ${h.title}`, d => { d.history = d.history.filter(x => x.id !== h.id); });
  });

  // ---------- Tabs ----------
  $('.tabs').addEventListener('click', (e) => {
    const b = e.target.closest('[data-tab]');
    if (b) { state.tab = b.dataset.tab; render(); }
  });

  // ---------- Dialogs ----------
  $$('dialog [data-close]').forEach(b => b.addEventListener('click', () => b.closest('dialog').close()));

  let editingId = null;
  function openTask(id, defaults) {
    const f = $('#task-form');
    const t = id ? state.data.tasks.find(x => x.id === id) : null;
    if (id && !t) return;
    editingId = id;
    autoDue = null;
    const v = Object.assign({ title: '', category: state.data.categories[0].id, room: '', priority: '', due: '', repeat: null, notes: '' }, defaults || {}, t || {});
    $('#task-form-title').textContent = t ? 'Edit task' : 'New task';
    f.title.value = v.title;
    f.category.value = v.category;
    f.room.value = v.room || '';
    f.priority.value = v.priority ? String(v.priority) : '';
    f.due.value = v.due || '';
    f.repeats.checked = !!v.repeat;
    const ranged = L.hasRanges(v.repeat);
    f.pattern.value = ranged ? 'ranges' : 'same';
    f.every.value = v.repeat && !ranged ? v.repeat.every : 6;
    f.unit.value = v.repeat && !ranged ? v.repeat.unit : 'months';
    f.from.value = (v.repeat && v.repeat.from) || 'schedule';
    showRanges(ranged ? L.rangesOf(v.repeat) : []);
    f.notes.value = v.notes || '';
    showTaskError('');
    $('#task-delete').hidden = !t;
    $('#keep-field').hidden = !t || t.source !== 'recommended';
    f.kept.checked = !!(t && t.kept);
    toggleRepeat();
    $('#dlg-task').showModal();
  }
  // New tasks: picking a priority fills in a default due date (P1 1 week, P2 2 weeks, P3 1 month, P4 none),
  // unless the user has typed their own date.
  let autoDue = null;
  $('#task-form').priority.addEventListener('change', () => {
    const f = $('#task-form');
    if (editingId) return;
    if (f.due.value && f.due.value !== autoDue) return;
    autoDue = L.defaultDueForPriority(f.priority.value, today()) || '';
    f.due.value = autoDue;
  });

  // Show only the repeat settings that apply.
  function toggleRepeat() {
    const f = $('#task-form');
    const ranged = f.pattern.value === 'ranges';
    $('#repeat-fields').hidden = !f.repeats.checked;
    $('#repeat-same').hidden = ranged;
    $('#repeat-ranges').hidden = !ranged;
  }
  $('#task-form').repeats.addEventListener('change', toggleRepeat);
  $('#task-form').pattern.addEventListener('change', () => {
    const f = $('#task-form');
    // First switch to date ranges: start with two halves of the year at the current frequency.
    if (f.pattern.value === 'ranges' && !$('#range-list').children.length) {
      const yearly = f.unit.value === 'years';
      const every = yearly ? 12 * (parseInt(f.every.value, 10) || 1) : f.every.value;
      const unit = yearly ? 'months' : f.unit.value;
      showRanges([
        { label: 'Warm months', start: '04-01', end: '09-30', every, unit },
        { label: 'Cool months', start: '10-01', end: '03-31', every, unit },
      ]);
    }
    toggleRepeat();
  });

  function showTaskError(msg) {
    const el = $('#task-error');
    el.textContent = msg;
    el.hidden = !msg;
    if (msg) el.scrollIntoView({ block: 'nearest' });
  }

  // ---------- Date ranges in the task editor ----------
  const MONTH_NAMES = Array.from({ length: 12 }, (_, i) => new Date(2027, i, 1).toLocaleDateString(undefined, { month: 'short' }));

  function dayPicker(which, md) {
    const [m, d] = md.split('-').map(Number);
    const months = MONTH_NAMES.map((n, i) => `<option value="${i + 1}"${i + 1 === m ? ' selected' : ''}>${esc(n)}</option>`).join('');
    return `<select data-r="${which}-m" aria-label="${which === 'start' ? 'Start' : 'End'} month">${months}</select>
      <select data-r="${which}-d" aria-label="${which === 'start' ? 'Start' : 'End'} day">${dayOptions(m, d)}</select>`;
  }
  function dayOptions(m, d) {
    const last = L.daysInMonth(2027, m);
    return Array.from({ length: last }, (_, i) => `<option${i + 1 === Math.min(d, last) ? ' selected' : ''}>${i + 1}</option>`).join('');
  }
  function rangeRow(x) {
    const units = ['days', 'weeks', 'months'].map(u => `<option${u === x.unit ? ' selected' : ''}>${u}</option>`).join('');
    return `<div class="range">
      <input class="r-name" data-r="label" value="${esc(x.label)}" placeholder="Name, like Summer" aria-label="Range name (optional)">
      <div class="r-every inline"><span>every</span><input data-r="every" type="number" min="1" value="${esc(x.every)}" aria-label="Every how many"><select data-r="unit" aria-label="Days, weeks or months">${units}</select></div>
      <button type="button" class="r-del" data-r="remove" title="Remove this range" aria-label="Remove this range">&times;</button>
      <div class="r-from inline"><span>from</span>${dayPicker('start', x.start)}</div>
      <div class="r-to inline"><span>to</span>${dayPicker('end', x.end)}</div>
    </div>`;
  }
  function showRanges(ranges) {
    $('#range-list').innerHTML = ranges.map(rangeRow).join('');
    updateRangeNote();
  }
  function readRanges() {
    return $$('#range-list .range').map(el => {
      const v = k => $(`[data-r="${k}"]`, el).value;
      return {
        label: v('label').trim(), start: L.monthDay(v('start-m'), v('start-d')), end: L.monthDay(v('end-m'), v('end-d')),
        every: Math.max(1, parseInt(v('every'), 10) || 1), unit: v('unit'),
      };
    });
  }
  function rangeText(x) { return `${L.describeMonthDay(x.start)} to ${L.describeMonthDay(x.end)}`; }
  function overlapText(pair) {
    const name = x => (x.label ? `${x.label} (${rangeText(x)})` : rangeText(x));
    return `These date ranges overlap: ${name(pair[0])} and ${name(pair[1])}.`;
  }
  // Under the ranges: say if any overlap, or which part of the year has nothing due.
  function updateRangeNote() {
    const el = $('#range-note');
    const ranges = readRanges();
    const { overlap, gaps } = L.checkRanges(ranges);
    el.classList.toggle('error', !!overlap);
    el.classList.toggle('muted', !overlap);
    if (!ranges.length) el.textContent = 'Add at least one date range.';
    else if (overlap) el.textContent = overlapText(overlap);
    else if (gaps.length) el.textContent = `Nothing is due ${gaps.map(rangeText).join(' or ')}. It picks back up when the next range starts.`;
    else el.textContent = 'These ranges cover the whole year.';
  }
  $('#range-list').addEventListener('input', updateRangeNote);
  $('#range-list').addEventListener('change', (e) => {
    const which = /^(start|end)-m$/.exec(e.target.dataset.r || '');
    if (which) {
      const day = $(`[data-r="${which[1]}-d"]`, e.target.closest('.range'));
      // An end date on the last day of its month stays on the last day (Apr 30 becomes May 31).
      const keepLast = which[1] === 'end' && day.selectedIndex === day.options.length - 1;
      day.innerHTML = dayOptions(Number(e.target.value), keepLast ? 31 : Number(day.value));
    }
    updateRangeNote();
  });
  $('#range-list').addEventListener('click', (e) => {
    if (!e.target.closest('[data-r="remove"]')) return;
    e.target.closest('.range').remove();
    updateRangeNote();
  });
  // A new range starts out filling the first part of the year that nothing covers yet.
  $('#range-add').addEventListener('click', () => {
    const ranges = readRanges();
    const last = ranges[ranges.length - 1] || { every: 1, unit: 'weeks' };
    const gap = L.checkRanges(ranges).gaps[0] || { start: '01-01', end: '01-31' };
    $('#range-list').insertAdjacentHTML('beforeend', rangeRow({ label: '', start: gap.start, end: gap.end, every: last.every, unit: last.unit }));
    updateRangeNote();
    $('#range-list').lastElementChild.scrollIntoView({ block: 'nearest' });
  });

  // The repeat settings as entered, or null for a one-time task.
  function readRepeat(f) {
    if (!f.repeats.checked) return null;
    if (f.pattern.value === 'ranges') return { from: f.from.value, ranges: L.sortRanges(readRanges()) };
    return { every: Math.max(1, parseInt(f.every.value, 10) || 1), unit: f.unit.value, from: f.from.value };
  }

  $('#task-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const f = e.target;
    const repeat = readRepeat(f);
    if (L.hasRanges(repeat)) {
      if (!repeat.ranges.length) { showTaskError('Add at least one date range, or choose "The same all year".'); return; }
      const { overlap } = L.checkRanges(repeat.ranges);
      if (overlap) { showTaskError(overlapText(overlap)); return; }
    }
    if (repeat && !f.due.value) { showTaskError('Recurring tasks need a next due date.'); return; }
    // Monthly-or-longer repeats are due on the last day of the month.
    if (L.snapsToMonthEnd(repeat)) f.due.value = L.endOfMonth(f.due.value);
    const fields = {
      title: f.title.value.trim(), category: f.category.value, room: f.room.value || null,
      priority: f.priority.value ? Number(f.priority.value) : null, due: f.due.value || null, repeat, notes: f.notes.value.trim(),
    };
    const id = editingId;
    const kept = f.kept.checked;
    $('#dlg-task').close();
    if (id) {
      commit(`Edit task: ${fields.title}`, d => {
        const t = d.tasks.find(x => x.id === id);
        if (!t) return;
        const scheduleChanged = JSON.stringify(t.repeat) !== JSON.stringify(repeat) || t.due !== fields.due;
        Object.assign(t, fields);
        if (repeat && repeat.from === 'schedule' && (scheduleChanged || !t.start)) t.start = fields.due;
        if (!repeat) delete t.start;
        if (t.source === 'recommended' && kept) t.kept = true;
        else delete t.kept;
      });
    } else {
      const t = Object.assign({ id: L.newId('t'), done: false, createdAt: today() }, fields);
      if (repeat && repeat.from === 'schedule') t.start = fields.due;
      commit(`Add task: ${fields.title}`, d => { d.tasks.push(t); });
    }
  });

  $('#task-delete').addEventListener('click', () => {
    const t = state.data.tasks.find(x => x.id === editingId);
    if (!t || !confirm(`Delete "${t.title}"? Its past history stays in the History tab.`)) return;
    $('#dlg-task').close();
    commit(`Delete task: ${t.title}`, d => { d.tasks = d.tasks.filter(x => x.id !== t.id); });
  });

  $('#btn-add').addEventListener('click', () => openTask(null));
  $('#fab-add').addEventListener('click', () => openTask(null));

  // Phones: fold the filters away behind a button.
  $('#btn-filters').addEventListener('click', () => {
    const open = $('#task-filters').classList.toggle('open');
    $('#btn-filters').setAttribute('aria-expanded', String(open));
  });

  // Phones: hide or show the calendar (remembered on this device).
  const CAL_KEY = 'htt.calendarHidden';
  function applyCalHidden(hidden) {
    $('#calendar').classList.toggle('collapsed', hidden);
    $('#cal-toggle').textContent = hidden ? 'Show' : 'Hide';
    $('#cal-toggle').setAttribute('aria-expanded', String(!hidden));
  }
  applyCalHidden(localStorage.getItem(CAL_KEY) === '1');
  $('#cal-toggle').addEventListener('click', () => {
    const hidden = !$('#calendar').classList.contains('collapsed');
    localStorage.setItem(CAL_KEY, hidden ? '1' : '0');
    applyCalHidden(hidden);
  });

  // Mark done, or log past work (when no task id).
  let doneId = null;
  function openDone(id) {
    const f = $('#done-form');
    doneId = id;
    const t = id ? state.data.tasks.find(x => x.id === id) : null;
    $('#done-title').textContent = t ? 'Mark done' : 'Log past work';
    $('#done-sub').textContent = t ? t.title + (t.repeat ? ` (next one will be scheduled automatically)` : '') : 'Record a job that was done, like "Air conditioner replaced".';
    $('.log-only').hidden = !!t;
    f.title.required = !t;
    f.title.value = '';
    f.category.value = state.data.categories[0].id;
    f.room.value = '';
    f.date.value = today();
    f.cost.value = '';
    f.note.value = '';
    $('#dlg-done').showModal();
  }
  $('#btn-log').addEventListener('click', () => openDone(null));

  $('#done-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const f = e.target;
    const date = f.date.value;
    const note = f.note.value.trim();
    const cost = f.cost.value.trim().replace(/^\$/, '');
    const id = doneId;
    $('#dlg-done').close();
    if (id) {
      commitWithUndo('Done', id, t => {
        const entry = { id: L.newId('h'), taskId: t.id, title: t.title, category: t.category, room: t.room || null, date, note, cost: cost || null };
        if (t.repeat) {
          t.due = L.nextDueAfterCompletion(t, date);
          if (t.repeat.from === 'completion') t.start = t.due;
        } else {
          t.done = true;
          t.doneDate = date;
        }
        return entry;
      }, () => 'Nice work! Marked done.');
    } else {
      const entry = { id: L.newId('h'), taskId: null, title: f.title.value.trim(), category: f.category.value, room: f.room.value || null, date, note, cost: cost || null };
      commit(`Log: ${entry.title}`, d => { d.history.push(entry); });
    }
  });

  // Settings
  $('#btn-settings').addEventListener('click', () => {
    const f = $('#settings-form');
    const s = state.data.settings || {};
    f.dueSoonDays.value = s.dueSoonDays || L.DUE_SOON_DAYS;
    f.theme.value = localStorage.getItem(THEME_KEY) || 'auto';
    const n = state.data.tasks.filter(L.isSuggested).length;
    $('#keep-all-field').hidden = !n;
    $('#keep-all-text').textContent = `${n} task${n === 1 ? ' is' : 's are'} still tagged "Suggested". To keep just one, open it and check "Keep this task".`;
    $('#settings-conn').textContent = `Connected to ${state.conn.repo} (${state.conn.path} on ${state.conn.branch}).`;
    $('#dlg-settings').showModal();
  });
  $('#settings-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const f = e.target;
    const vals = { dueSoonDays: Math.max(1, parseInt(f.dueSoonDays.value, 10) || 14) };
    $('#dlg-settings').close();
    localStorage.setItem(THEME_KEY, f.theme.value);
    window.applyTheme();
    if (vals.dueSoonDays === soonDays()) return;
    commit('Update settings', d => { d.settings = Object.assign({}, d.settings, vals); });
  });
  $('#btn-keep-all').addEventListener('click', () => {
    const n = state.data.tasks.filter(L.isSuggested).length;
    if (!confirm(`Keep all ${n} suggested tasks and remove their "Suggested" tags? You can still edit or delete any of them.`)) return;
    $('#dlg-settings').close();
    commit('Keep all suggested tasks', d => { d.tasks.filter(L.isSuggested).forEach(t => { t.kept = true; }); })
      .then(ok => { if (ok) toast('Kept. The "Suggested" tags are gone.'); });
  });
  $('#btn-logout').addEventListener('click', () => {
    if (!confirm('Remove the access key from this device? You will need to paste it again to unlock.')) return;
    localStorage.removeItem(CONN_KEY);
    state.conn = null; state.data = null;
    $('#dlg-settings').close();
    showLogin();
  });

  start();
})();
