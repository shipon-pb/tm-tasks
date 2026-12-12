/* Tasks: Telegram Mini App for the task manager bot.
   Reads and edits the user's Google Sheet through the Apps Script web app.
   The script checks Telegram's signed initData, so each person only sees their own tab. */

const API_URL = 'https://script.google.com/macros/s/AKfycbyrV5jdIhMPVwwD-mXrEN6_khUA_d9kdFHCRz3juSoyfHD7EeI8AjU3oo0dWCx2Mih0/exec';
const SHIFT = 6 * 3600e3; // Asia/Dhaka, UTC+6, no daylight saving
const DAY = 86400e3;
const CLOSED = /^(done|completed|complete|cancel+ed|closed)$/i;
const PRIO_RANK = { High: 0, Medium: 1, Low: 2 };

const tg = window.Telegram && window.Telegram.WebApp;
const DEMO = !(tg && tg.initData);

const state = { tasks: [], tab: 'today', q: '', editing: null, draft: null, busy: 0 };
const $ = (s) => document.querySelector(s);

/* ---------------- time helpers (all in Dhaka time) ---------------- */
const dk = (d) => new Date(d.getTime() + SHIFT); // read with getUTC*
const dayNo = (d) => Math.floor((d.getTime() + SHIFT) / DAY);
const parse = (s) => { if (!s) return null; const d = new Date(s); return isNaN(d) ? null : d; };
const toInput = (d) => (d ? dk(d).toISOString().slice(0, 16) : '');
const fromInput = (s) => (s ? new Date(s + ':00+06:00') : null);
const at = (dayIndex, hh, mm) => new Date(dayIndex * DAY - SHIFT + (hh * 60 + (mm || 0)) * 60e3);
const DOW = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

function clock(d) {
  const x = dk(d);
  let h = x.getUTCHours();
  const m = x.getUTCMinutes();
  const ap = h < 12 ? 'AM' : 'PM';
  h = h % 12 || 12;
  return h + (m ? ':' + String(m).padStart(2, '0') : '') + ' ' + ap;
}
function when(d) {
  const diff = dayNo(d) - dayNo(new Date());
  const x = dk(d);
  if (diff === 0) return 'Today, ' + clock(d);
  if (diff === 1) return 'Tomorrow, ' + clock(d);
  if (diff === -1) return 'Yesterday, ' + clock(d);
  if (diff > 1 && diff < 7) return DOW[x.getUTCDay()] + ', ' + clock(d);
  return x.getUTCDate() + ' ' + MON[x.getUTCMonth()] + ', ' + clock(d);
}
function lateText(d) {
  const mins = Math.round((Date.now() - d.getTime()) / 60e3);
  if (mins < 60) return mins + ' min late';
  if (mins < 60 * 24) return Math.round(mins / 60) + ' h late';
  const days = Math.round(mins / 1440);
  return days + (days === 1 ? ' day late' : ' days late');
}

/* ---------------- data ---------------- */
const isClosed = (t) => CLOSED.test(String(t.status || '').trim());
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

async function api(action, extra) {
  if (DEMO) return demoApi(action, extra || {});
  const res = await fetch(API_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'text/plain;charset=utf-8' },
    body: JSON.stringify(Object.assign({ initData: tg.initData, action }, extra || {})),
  });
  const j = await res.json();
  if (!j.ok) {
    const msg = j.error === 'auth' ? 'Session expired. Close Tasks and open it again.'
      : j.error === 'not_allowed' ? 'This Telegram account is not set up for tasks yet.'
      : j.error || 'Something went wrong';
    throw new Error(msg);
  }
  return j;
}

async function load(quiet) {
  setBusy(+1, quiet ? '' : 'Loading');
  try {
    const j = await api('list');
    state.tasks = j.tasks || [];
    render();
  } catch (err) {
    toast(err.message);
  } finally {
    setBusy(-1);
  }
}

async function send(action, payload, optimistic) {
  const before = state.tasks.map((t) => Object.assign({}, t));
  if (optimistic) { optimistic(); render(); }
  setBusy(+1, 'Saving');
  try {
    const j = await api(action, payload);
    state.tasks = j.tasks || [];
    render();
    return true;
  } catch (err) {
    state.tasks = before;
    render();
    toast(err.message);
    haptic('error');
    return false;
  } finally {
    setBusy(-1);
  }
}

function setBusy(n, label) {
  state.busy = Math.max(0, state.busy + n);
  $('#refresh').classList.toggle('spin', state.busy > 0);
  $('#sync').textContent = state.busy > 0 ? (label || $('#sync').textContent) : '';
}

/* ---------------- list ---------------- */
function sortOpen(a, b) {
  const da = parse(a.deadline), db = parse(b.deadline);
  if (da && db && da - db) return da - db;
  if (!!da !== !!db) return da ? -1 : 1;
  return (PRIO_RANK[a.priority] ?? 1) - (PRIO_RANK[b.priority] ?? 1);
}

function groups() {
  const q = state.q.trim().toLowerCase();
  const match = (t) => !q || (t.task + ' ' + t.notes + ' ' + t.assignee + ' ' + t.id).toLowerCase().includes(q);
  const today = dayNo(new Date());
  const now = Date.now();
  const open = state.tasks.filter((t) => !isClosed(t) && match(t)).sort(sortOpen);

  if (state.tab === 'done') {
    const closed = state.tasks.filter((t) => isClosed(t) && match(t))
      .sort((a, b) => (parse(b.updated) || 0) - (parse(a.updated) || 0)).slice(0, 60);
    return [{ title: 'Recently closed', items: closed }];
  }

  const late = [], tdy = [], tmr = [], week = [], later = [], none = [];
  open.forEach((t) => {
    const d = parse(t.deadline);
    if (!d) return none.push(t);
    if (d.getTime() < now) return late.push(t);
    const diff = dayNo(d) - today;
    if (diff <= 0) tdy.push(t);
    else if (diff === 1) tmr.push(t);
    else if (diff < 7) week.push(t);
    else later.push(t);
  });

  if (state.tab === 'today') {
    return [
      { title: 'Overdue', items: late, late: true },
      { title: 'Today', items: tdy },
    ];
  }
  return [
    { title: 'Overdue', items: late, late: true },
    { title: 'Today', items: tdy },
    { title: 'Tomorrow', items: tmr },
    { title: 'This week', items: week },
    { title: 'Later', items: later },
    { title: 'No deadline', items: none },
  ];
}

function taskHtml(t) {
  const closed = isClosed(t);
  const d = parse(t.deadline);
  const meta = [];
  if (d) {
    if (!closed && d.getTime() < Date.now()) meta.push('<span class="late">' + lateText(d) + '</span>');
    else if (!closed && d.getTime() - Date.now() < 3 * 3600e3) meta.push('<span class="soon">' + when(d) + '</span>');
    else meta.push('<span>' + when(d) + '</span>');
  }
  if (t.priority) meta.push('<span><i class="dot ' + esc(t.priority.toLowerCase()) + '"></i>' + esc(t.priority) + '</span>');
  if (t.assignee) meta.push('<span>' + esc(t.assignee) + '</span>');
  if (closed) meta.push('<span>' + esc(t.status) + '</span>');
  const mark = /^cancel/i.test(t.status) ? 'x' : closed ? 'on' : '';
  const icon = /^cancel/i.test(t.status)
    ? '<svg viewBox="0 0 24 24"><path d="M7 7l10 10M17 7L7 17"/></svg>'
    : '<svg viewBox="0 0 24 24"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg>';
  return '<div class="task' + (closed ? ' closed' : '') + '" data-id="' + esc(t.id) + '">' +
    '<button class="check ' + mark + '" data-check="' + esc(t.id) + '" aria-label="Mark done">' + icon + '</button>' +
    '<div class="body"><div class="name">' + esc(t.task || '(no text)') + '</div>' +
    '<div class="meta">' + meta.join('') + '</div></div></div>';
}

function render() {
  const now = Date.now();
  const open = state.tasks.filter((t) => !isClosed(t));
  const late = open.filter((t) => { const d = parse(t.deadline); return d && d.getTime() < now; });
  const weekAgo = now - 7 * DAY;
  const doneWeek = state.tasks.filter((t) => /^(done|completed?)$/i.test(t.status) && (parse(t.updated) || 0) >= weekAgo);
  $('#st-open').textContent = open.length;
  $('#st-late').textContent = late.length;
  $('#st-done').textContent = doneWeek.length;

  const gs = groups().filter((g) => g.items.length);
  if (!gs.length) {
    const empty = state.q ? ['No match', 'Try another word.']
      : state.tab === 'today' ? ['Nothing due today', 'Tap + to add a task, or send one to the bot.']
      : state.tab === 'done' ? ['Nothing closed yet', 'Finished tasks show up here.']
      : ['No open tasks', 'Tap + to add one.'];
    $('#list').innerHTML = '<div class="empty"><b>' + empty[0] + '</b>' + empty[1] + '</div>';
    return;
  }
  $('#list').innerHTML = gs.map((g) =>
    '<section class="group"><h3' + (g.late ? ' class="late"' : '') + '><span>' + g.title + '</span><span>' + g.items.length + '</span></h3>' +
    '<div class="cards">' + g.items.map(taskHtml).join('') + '</div></section>'
  ).join('');
}

/* ---------------- edit sheet ---------------- */
function openSheet(task) {
  state.editing = task ? task.id : null;
  const t = task || { task: '', deadline: '', priority: 'Medium', notes: '', status: '' };
  state.draft = { priority: t.priority || 'Medium' };
  $('#sheet-title').textContent = task ? 'Edit task' : 'New task';
  const pill = $('#sheet-status');
  pill.textContent = task ? (t.status || 'Not Started') : '';
  pill.className = 'pill ' + (t.status || '').replace(/\s/g, '');
  pill.hidden = !task;
  $('#f-task').value = t.task;
  $('#f-deadline').value = toInput(parse(t.deadline));
  $('#f-notes').value = t.notes || '';
  setPrio(state.draft.priority);
  const closed = task && isClosed(task);
  $('#save').textContent = task ? 'Save changes' : 'Add task';
  $('#status-actions').hidden = !task;
  $('#done').hidden = closed;
  $('#cancel').hidden = closed;
  $('#reopen').hidden = !closed;
  $('#wa').hidden = !(task && !closed && (task.assignee || /^delegated$/i.test(task.type || '')));
  const bits = [];
  if (task) bits.push(task.id);
  const c = task && parse(task.created);
  if (c) bits.push('Created ' + when(c));
  $('#f-meta').textContent = bits.join(' · ');
  $('#scrim').hidden = false;
  $('#sheet').hidden = false;
  if (tg && tg.BackButton) tg.BackButton.show();
  if (!task) setTimeout(() => $('#f-task').focus(), 250);
}

function closeSheet() {
  $('#scrim').hidden = true;
  $('#sheet').hidden = true;
  state.editing = null;
  if (tg && tg.BackButton) tg.BackButton.hide();
}

function setPrio(p) {
  state.draft.priority = p;
  document.querySelectorAll('#f-prio button').forEach((b) => b.classList.toggle('on', b.dataset.p === p));
}

function quick(kind) {
  const cur = fromInput($('#f-deadline').value);
  const today = dayNo(new Date());
  let d = null;
  if (kind === 'd1') {
    d = cur ? new Date(cur.getTime() + DAY) : at(today + 1, 18);
    while (d.getTime() <= Date.now()) d = new Date(d.getTime() + DAY);
  } else if (kind === 'tm') {
    const hour = dk(new Date()).getUTCHours();
    d = at(hour < 5 ? today : today + 1, 10);
  } else if (kind === 'nw') {
    d = cur && cur.getTime() > Date.now() ? new Date(cur.getTime() + 7 * DAY) : at(today + 7, 10);
  }
  $('#f-deadline').value = toInput(d);
  haptic('select');
}

function find(id) { return state.tasks.find((t) => t.id === id); }

async function save() {
  const text = $('#f-task').value.trim();
  if (!text) { toast('Write the task first'); return; }
  const deadlineIn = $('#f-deadline').value;
  const notes = $('#f-notes').value.trim();
  const priority = state.draft.priority;
  const deadlineIso = deadlineIn ? fromInput(deadlineIn).toISOString() : '';

  if (!state.editing) {
    closeSheet();
    haptic('success');
    await send('add', { task: text, deadline: deadlineIn, priority, notes }, () => {
      state.tasks.push({ id: 'new-' + Date.now(), task: text, deadline: deadlineIso, priority, notes, status: 'Not Started', assignee: '', updated: new Date().toISOString() });
    });
    return;
  }

  const t = find(state.editing);
  if (!t) { closeSheet(); return; }
  const patch = { id: t.id };
  if (text !== t.task) patch.task = text;
  if (notes !== (t.notes || '')) patch.notes = notes;
  if (priority !== t.priority) patch.priority = priority;
  if (deadlineIn !== toInput(parse(t.deadline))) patch.deadline = deadlineIn;
  closeSheet();
  if (Object.keys(patch).length === 1) return;
  haptic('success');
  await send('update', patch, () => {
    if ('task' in patch) t.task = text;
    if ('notes' in patch) t.notes = notes;
    if ('priority' in patch) t.priority = priority;
    if ('deadline' in patch) t.deadline = deadlineIso;
  });
}

async function setStatus(id, status) {
  const t = find(id);
  if (!t) return;
  if (state.editing) closeSheet();
  haptic(status === 'Done' ? 'success' : 'warning');
  const ok = await send('update', { id, status }, () => { t.status = status; t.updated = new Date().toISOString(); });
  if (ok && status !== 'Not Started') toast(status === 'Done' ? 'Marked done' : 'Task cancelled', 'Undo', () => setStatus(id, 'Not Started'));
}

/* WhatsApp opens with the message ready; you pick the contact there. */
function askOnWhatsApp(id) {
  const t = find(id);
  if (!t) return;
  const d = parse(t.deadline);
  let msg = '\u0986\u09b8\u09b8\u09be\u09b2\u09be\u09ae\u09c1 \u0986\u09b2\u09be\u0987\u0995\u09c1\u09ae' + (t.assignee ? ' ' + t.assignee : '') + ', "' + t.task + '" \u0995\u09be\u099c\u099f\u09be\u09b0 \u0986\u09aa\u09a1\u09c7\u099f \u099c\u09be\u09a8\u09be\u09ac\u09c7\u09a8 \u09aa\u09cd\u09b2\u09bf\u099c?';
  if (d) msg += ' Deadline: ' + when(d) + '.';
  msg += ' \u09a7\u09a8\u09cd\u09af\u09ac\u09be\u09a6\u0964';
  const url = 'https://wa.me/?text=' + encodeURIComponent(msg);
  if (tg && tg.openLink) tg.openLink(url); else window.open(url, '_blank');
}

/* ---------------- small UI bits ---------------- */
let toastTimer;
function toast(msg, actionLabel, action) {
  const el = $('#toast');
  el.innerHTML = esc(msg) + (actionLabel ? ' <button id="toast-act" style="color:#7fb4ff;font-weight:600;margin-left:8px">' + esc(actionLabel) + '</button>' : '');
  el.hidden = false;
  if (actionLabel) $('#toast-act').onclick = () => { el.hidden = true; action(); };
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.hidden = true; }, actionLabel ? 5000 : 3200);
}

function haptic(kind) {
  const h = tg && tg.HapticFeedback;
  if (!h) return;
  try {
    if (kind === 'select') h.selectionChanged();
    else if (kind === 'success' || kind === 'error' || kind === 'warning') h.notificationOccurred(kind);
    else h.impactOccurred('light');
  } catch (e) { /* older Telegram */ }
}

/* ---------------- events ---------------- */
$('#tabs').addEventListener('click', (e) => {
  const b = e.target.closest('button');
  if (!b) return;
  state.tab = b.dataset.tab;
  document.querySelectorAll('#tabs button').forEach((x) => x.classList.toggle('on', x === b));
  haptic('select');
  render();
  window.scrollTo(0, 0);
});
$('#q').addEventListener('input', (e) => { state.q = e.target.value; render(); });
$('#refresh').addEventListener('click', () => load());
$('#add').addEventListener('click', () => openSheet(null));
$('#scrim').addEventListener('click', closeSheet);
$('#save').addEventListener('click', save);
$('#done').addEventListener('click', () => setStatus(state.editing, 'Done'));
$('#cancel').addEventListener('click', () => setStatus(state.editing, 'Cancelled'));
$('#reopen').addEventListener('click', () => setStatus(state.editing, 'Not Started'));
$('#wa').addEventListener('click', () => askOnWhatsApp(state.editing));
$('#f-prio').addEventListener('click', (e) => { const b = e.target.closest('button'); if (b) { setPrio(b.dataset.p); haptic('select'); } });
document.querySelector('.chips').addEventListener('click', (e) => {
  const b = e.target.closest('button');
  if (!b) return;
  if (b.dataset.quick === 'clear') { $('#f-deadline').value = ''; haptic('select'); } else quick(b.dataset.quick);
});
$('#list').addEventListener('click', (e) => {
  const c = e.target.closest('[data-check]');
  if (c) {
    const t = find(c.dataset.check);
    if (t) setStatus(t.id, isClosed(t) ? 'Not Started' : 'Done');
    return;
  }
  const row = e.target.closest('.task');
  if (row) { const t = find(row.dataset.id); if (t) openSheet(t); }
});
document.addEventListener('visibilitychange', () => { if (!document.hidden && !state.editing) load(true); });

/* ---------------- start ---------------- */
if (tg) {
  tg.ready();
  tg.expand();
  try { tg.disableVerticalSwipes && tg.disableVerticalSwipes(); } catch (e) { /* older Telegram */ }
  try { tg.setHeaderColor && tg.setHeaderColor('secondary_bg_color'); } catch (e) { /* older Telegram */ }
  if (tg.BackButton) tg.BackButton.onClick(closeSheet);
}
if (DEMO) $('#demo').hidden = false;
load();

/* ---------------- demo data (only outside Telegram) ---------------- */
function demoApi(action, b) {
  const now = Date.now();
  const iso = (ms) => new Date(ms).toISOString();
  if (!window.__demo) {
    const today = dayNo(new Date());
    window.__demo = [
      { id: 'TASK-1', task: 'Invoice review', deadline: iso(now - 26 * 3600e3), priority: 'High', status: 'Not Started', notes: '', assignee: '' },
      { id: 'TASK-2', task: 'আর্মি স্টেডিয়াম থেকে ম্যারাথনের কিট আনা', deadline: at(today, 23, 30).toISOString(), priority: 'Medium', status: 'Not Started', notes: 'Voice: kal 11 tay kit ante hobe', assignee: '' },
      { id: 'TASK-3', task: 'Call Rafi about the laptop stock', deadline: at(today + 1, 10).toISOString(), priority: 'High', status: 'Not Started', notes: '', assignee: 'Rafi' },
      { id: 'TASK-4', task: 'পাঁচ পেজ বই পড়া', deadline: at(today + 3, 21).toISOString(), priority: 'Low', status: 'Not Started', notes: '', assignee: '' },
      { id: 'TASK-5', task: 'Plan next month budget', deadline: '', priority: 'Medium', status: 'Not Started', notes: '', assignee: '' },
      { id: 'TASK-6', task: 'Send report to team', deadline: iso(now - 50 * 3600e3), priority: 'Medium', status: 'Done', notes: '', assignee: '', updated: iso(now - 20 * 3600e3) },
      { id: 'TASK-7', task: 'চার পেজ বই পড়া', deadline: iso(now - 30 * 3600e3), priority: 'Low', status: 'Cancelled', notes: '', assignee: '', updated: iso(now - 10 * 3600e3) },
    ];
  }
  const list = window.__demo;
  if (action === 'add') {
    list.push({ id: 'TASK-A' + now, task: b.task, deadline: b.deadline ? fromInput(b.deadline).toISOString() : '', priority: b.priority, status: 'Not Started', notes: b.notes, assignee: '', created: iso(now), updated: iso(now) });
  } else if (action === 'update') {
    const t = list.find((x) => x.id === b.id);
    if (!t) return Promise.reject(new Error('Task not found'));
    ['task', 'notes', 'priority', 'status'].forEach((k) => { if (k in b) t[k] = b[k]; });
    if ('deadline' in b) t.deadline = b.deadline ? fromInput(b.deadline).toISOString() : '';
    t.updated = iso(now);
  }
  return new Promise((r) => setTimeout(() => r({ ok: true, tasks: list.map((t) => Object.assign({}, t)) }), 400));
}
