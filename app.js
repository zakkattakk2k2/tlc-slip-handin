/* ============================================================================
   Genius Premium Tuition — TLC Slip Hand-in
   app.js — sign-in, the six tabs, and everything that is not detection.

   WHAT CHANGED FROM THE ORIGINAL
   The first version of this app was a single form: upload a scan of the whole
   month, fill in the cover, download a combined PDF. It stored nothing, which
   meant every tutor still had to collect a month of paper slips and scan them
   in one go.

   Now a slip is captured the day it happens — photographed in the app or
   uploaded — cropped to the slip alone, saved, and shared to WhatsApp. At the
   end of the month the hand-in builds itself from what is already stored.

   The old path is still here. "Compile" accepts a scanned PDF instead of the
   stored slips, so a tutor who prefers the office copier is not forced to
   change how they work.
   ========================================================================== */

import { initializeApp } from 'https://www.gstatic.com/firebasejs/11.6.1/firebase-app.js';
import {
  getAuth, onAuthStateChanged, signInWithPopup, GoogleAuthProvider, signOut,
} from 'https://www.gstatic.com/firebasejs/11.6.1/firebase-auth.js';

import {
  initStore, listSlips, listMonths, deleteSlip, saveSlip, todayISO,
  updateSlip, reorderSlips, clearSlipOrder, slipChrono, orderSlips,
  saveAppendix, listAppendices, deleteAppendix, reorderAppendices,
  loadProfile, saveProfile, encodeSlip, dataUrlBytes,
} from './js/store.js';
import { initCapture, suspendCapture } from './js/capture.js';
import { shareSlip, copyCaption, longDate } from './js/share.js';
import { renderSlip, loadImage, fontsReady, PAGE } from './js/digital.js';
import { outputImage, amendedCanvas, autoAlign, overlayOf, isExact } from './js/amend.js';
import { makeSortable } from './js/sortable.js';
import { buildHandInPdf, MAX_SYNDICATES, sanitizeFilename } from './js/compile.js';

const $ = (id) => document.getElementById(id);

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December'];

/* ────────────────────────────────────────────────────────────────────────
   Small formatting helpers (unchanged from the original app)
   ──────────────────────────────────────────────────────────────────────── */

/** "2026-06" → "June 2026". Parsed by parts to avoid timezone drift. */
function formatPayMonth(value) {
  if (!value) return '';
  const [y, m] = value.split('-').map(Number);
  if (!y || !m || m < 1 || m > 12) return '';
  return `${MONTHS[m - 1]} ${y}`;
}

/** "2026-07-14" → "14" (day only, no leading zero). */
function formatDayOnly(value) {
  if (!value) return '';
  const d = Number((value.split('-'))[2]);
  return d ? String(d) : '';
}

const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

/** "2026-11-01" → "Sun, 01 Nov" — the way the portal's lesson list writes it. */
function portalDate(iso) {
  const [y, m, d] = String(iso || '').split('-').map(Number);
  if (!y || !m || !d) return '';
  const day = DAYS[new Date(y, m - 1, d).getDay()];
  return `${day}, ${String(d).padStart(2, '0')} ${MONTHS[m - 1].slice(0, 3)}`;
}

/** "09:40" → 580. Null when it is not a time. */
function minutesOf(time) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(time || '');
  return m ? Number(m[1]) * 60 + Number(m[2]) : null;
}

/** Hours between two times, or null if either is missing or they run backwards. */
function hoursBetween(from, to) {
  const a = minutesOf(from);
  const b = minutesOf(to);
  if (a == null || b == null || b <= a) return null;
  return (b - a) / 60;
}

/** 1.5 → "1.5", 0.25 → "0.25", 1 → "1". */
const fmtHours = (n) => String(+Number(n).toFixed(2));

/** "09:40" + 15 → "09:55". */
function addMinutes(time, mins) {
  const start = minutesOf(time);
  if (start == null) return '';
  const t = (start + mins) % (24 * 60);
  return `${String(Math.floor(t / 60)).padStart(2, '0')}:${String(t % 60).padStart(2, '0')}`;
}

/** "09:40–10:40", or '' when the slip has no times recorded. */
function timeRange(meta) {
  const m = meta || {};
  return m.timeFrom && m.timeTo ? `${m.timeFrom}–${m.timeTo}` : '';
}

/** A slip's length in hours: from its times when it has them, else as entered. */
function slipHours(slip) {
  const m = slip.meta || {};
  const fromTimes = hoursBetween(m.timeFrom, m.timeTo);
  if (fromTimes != null) return fromTimes;
  return parseFloat(String(m.hours || '').replace(',', '.')) || 0;
}

/** Keep an Hours box in step with its two time boxes. */
function linkHours(fromId, toId, hoursId) {
  const sync = () => {
    const h = hoursBetween($(fromId).value, $(toId).value);
    if (h != null) $(hoursId).value = fmtHours(h);
  };
  $(fromId).addEventListener('input', sync);
  $(toId).addEventListener('input', sync);
}

const escapeHtml = (s) => String(s == null ? '' : s)
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;').replace(/'/g, '&#39;');

function showError(id, msg) { const el = $(id); if (el) el.textContent = msg; }
function clearError(id) { showError(id, ''); }

function toast(msg) {
  if (!msg) return;
  const el = $('toast');
  el.textContent = msg;
  el.hidden = false;
  el.classList.add('is-shown');
  clearTimeout(toast._t);
  toast._t = setTimeout(() => {
    el.classList.remove('is-shown');
    setTimeout(() => { el.hidden = true; }, 300);
  }, 3200);
}

/* ────────────────────────────────────────────────────────────────────────
   Application state
   ──────────────────────────────────────────────────────────────────────── */

const app = {
  user: null,
  tutorName: '',
  month: (todayISO()).slice(0, 7),
  slips: [],
  appendices: [],
  pads: {},                 // SignaturePad instances, by canvas id
  lastSaved: null,
  tab: 'capture',
};

/* ────────────────────────────────────────────────────────────────────────
   Signature pads
   ──────────────────────────────────────────────────────────────────────── */

function makePad(canvasId, clearBtnId) {
  const canvas = $(canvasId);
  if (!canvas || !window.SignaturePad) return null;

  const pad = new window.SignaturePad(canvas, {
    penColor: '#1A1816',
    minWidth: 0.7,
    maxWidth: 2.2,
    backgroundColor: 'rgba(0,0,0,0)',      // transparent → a clean PNG to overlay
  });

  /* Scale the backing store by devicePixelRatio so strokes stay crisp and the
     exported PNG is high resolution. Also re-run whenever the pad becomes
     visible: a canvas inside a hidden tab measures 0x0, and a pad sized 0x0
     exports an empty image no matter how carefully it was signed. */
  const resize = () => {
    if (!canvas.offsetWidth) return;
    const ratio = Math.max(window.devicePixelRatio || 1, 1);
    const data = pad.toData();
    canvas.width = canvas.offsetWidth * ratio;
    canvas.height = canvas.offsetHeight * ratio;
    canvas.getContext('2d').scale(ratio, ratio);
    pad.clear();
    if (data && data.length) pad.fromData(data);
  };

  resize();
  pad._resize = resize;

  const clearBtn = $(clearBtnId);
  if (clearBtn) clearBtn.addEventListener('click', () => pad.clear());

  app.pads[canvasId] = pad;
  return pad;
}

/** isEmpty() only flips once a stroke forms, so consult the stroke data too. */
const padHasInk = (pad) => !!pad && (!pad.isEmpty() || pad.toData().length > 0);

const resizeAllPads = () => Object.values(app.pads).forEach((p) => p._resize && p._resize());

/* ────────────────────────────────────────────────────────────────────────
   Tabs
   ──────────────────────────────────────────────────────────────────────── */

const TABS = ['capture', 'month', 'digital', 'pact', 'compile', 'crosscheck'];

function selectTab(which) {
  app.tab = which;
  document.body.dataset.tab = which;       // the print stylesheet keys off this
  TABS.forEach((key) => {
    const on = key === which;
    const tab = $(`tab-${key}`);
    const panel = $(`panel-${key}`);
    if (tab) {
      tab.setAttribute('aria-selected', on ? 'true' : 'false');
      tab.classList.toggle('is-active', on);
    }
    if (panel) panel.hidden = !on;
  });

  if (which !== 'capture') suspendCapture();
  if (which === 'month') refreshMonth();
  if (which === 'compile') refreshCompile();
  if (which === 'crosscheck') refreshCrossCheck();
  // Pads in a freshly revealed tab were 0x0 a moment ago.
  setTimeout(resizeAllPads, 40);
  if (which === 'digital') setTimeout(renderDigitalPreview, 60);
  if (which === 'pact') setTimeout(renderPactPreview, 60);
}

/* ────────────────────────────────────────────────────────────────────────
   This month
   ──────────────────────────────────────────────────────────────────────── */

const SOURCE_PILLS = { digital: 'Digital slip', pact: 'PACT' };

async function refreshMonth() {
  const list = $('month-list');
  const summary = $('month-summary');
  if (!app.user) { list.innerHTML = ''; return; }

  list.innerHTML = '<p class="muted">Loading…</p>';
  $('month-order').hidden = true;
  try {
    await refreshMonthPicker();
    app.slips = await listSlips(app.month);
  } catch (e) {
    console.error(e);
    list.innerHTML = `<p class="field-error">Could not load your slips. ${escapeHtml(e.message || '')}</p>`;
    return;
  }
  renderMonth();
}

/** Draw the month list from what is already in memory — no fetching. */
function renderMonth() {
  const list = $('month-list');
  const summary = $('month-summary');

  if (!app.slips.length) {
    summary.textContent = '';
    $('month-order').hidden = true;
    list.innerHTML = '<div class="empty"><p><strong>No slips saved for this month yet.</strong></p>'
      + '<p class="muted">Capture one on the “Add a slip” tab, or fill in a digital slip.</p></div>';
    return;
  }

  const hours = app.slips.reduce((a, s) => a + slipHours(s), 0);
  const bytes = app.slips.reduce((a, s) => a + dataUrlBytes(s.image), 0);
  summary.textContent =
    `${app.slips.length} slip${app.slips.length === 1 ? '' : 's'}`
    + (hours ? ` · ${+hours.toFixed(2)} hours` : '')
    + ` · ${(bytes / 1024 / 1024).toFixed(1)} MB stored`;

  list.innerHTML = app.slips.map((s) => {
    const m = s.meta || {};
    const when = [longDate(s.date), timeRange(m) || (m.hours ? `${m.hours}h` : '')]
      .filter(Boolean).join(' · ');
    const detail = [m.student, m.subject].filter(Boolean).join(' · ');
    const pills = [
      SOURCE_PILLS[s.source] ? `<span class="pill">${SOURCE_PILLS[s.source]}</span>` : '',
      overlayOf(s) ? '<span class="pill pill-gold">Corrected</span>' : '',
    ].join('');
    return `
      <article class="slip-card" data-id="${escapeHtml(s.id)}">
        <button type="button" class="drag-handle" aria-label="Move the slip for ${escapeHtml(longDate(s.date))}. Drag, or use the up and down arrow keys."><span aria-hidden="true">⠿</span></button>
        <img class="slip-thumb" src="${s.image}" alt="Slip for ${escapeHtml(longDate(s.date))}" loading="lazy" draggable="false" />
        <div class="slip-body">
          <p class="slip-date">${escapeHtml(when)}</p>
          <p class="slip-detail">${escapeHtml(detail || 'No details entered')}</p>
          ${pills}
        </div>
        <div class="slip-actions">
          <button type="button" class="btn btn-ghost btn-sm" data-act="edit">Edit</button>
          <button type="button" class="btn btn-ghost btn-sm" data-act="share">Send</button>
          <button type="button" class="btn btn-ghost btn-sm" data-act="copy">Copy caption</button>
          <button type="button" class="btn btn-ghost btn-sm btn-danger" data-act="delete">Delete</button>
        </div>
      </article>`;
  }).join('');

  updateOrderControls();
  showCorrectedThumbs(list);
}

/** Swap in the corrected picture for any slip that has a correction on it.
    Doing it now also warms the cache, so "Send" has the image ready and does
    not spend the tap's user-gesture waiting for one to render. */
function showCorrectedThumbs(list) {
  app.slips.filter(overlayOf).forEach(async (slip) => {
    try {
      const url = await outputImage(slip);
      const card = list.querySelector(`.slip-card[data-id="${CSS.escape(slip.id)}"] .slip-thumb`);
      if (card) card.src = url;
    } catch (e) {
      console.warn('Could not draw the correction on slip', slip.id, e);
    }
  });
}

function updateOrderControls() {
  $('month-order').hidden = app.slips.length < 2;
  $('month-order-reset').hidden = !app.slips.some((s) => typeof s.order === 'number');
}

/**
 * A slip was just edited (`fields` are its new values) or deleted (`fields`
 * is null). Update the list in memory and redraw it where it stands.
 *
 * This used to reload the whole month, which blanked the list to "Loading…"
 * first. With the list gone the page was suddenly short, the browser snapped
 * to the top, and a tutor working down thirty slips had to scroll back to
 * their place after every single change. Nothing needs fetching: the change
 * is already known, so the list is patched and the scroll position kept.
 */
function slipChangedInPlace(id, fields) {
  const y = window.scrollY;

  const rows = fields
    ? app.slips.map((s) => (s.id === id ? { ...s, ...fields } : s))
    : app.slips.filter((s) => s.id !== id);
  // An edit can move a slip into another month, which takes it off this list.
  app.slips = orderSlips(rows.filter((s) => s.month === app.month));

  if (app.tab === 'crosscheck') renderCrossCheck(); else renderMonth();
  window.scrollTo(0, y);

  // Hand the keyboard back to the slip that was being worked on.
  if (fields) {
    const again = document.querySelector(
      `#panel-${app.tab} [data-id="${CSS.escape(id)}"] [data-act="edit"]`);
    if (again) again.focus({ preventScroll: true });
  }

  refreshMonthPicker().catch(() => {});       // the counts beside each month
}

/** A slip was dragged: `ids` is the month's new order, top to bottom. */
async function onSlipsReordered(ids) {
  const byId = new Map(app.slips.map((s) => [s.id, s]));
  app.slips = ids.map((id, i) => ({ ...byId.get(id), order: i }));
  updateOrderControls();
  try {
    await reorderSlips(ids);
    toast('Order saved ✓');
  } catch (err) {
    console.error(err);
    toast('The new order could not be saved.');
    refreshMonth();
  }
}

async function resetSlipOrder() {
  try {
    await clearSlipOrder(app.slips.map((s) => s.id));
    toast('Back in date order');
    const y = window.scrollY;
    app.slips = orderSlips(app.slips.map((s) => ({ ...s, order: null })));
    renderMonth();
    window.scrollTo(0, y);
  } catch (err) {
    console.error(err);
    toast('Could not reset the order.');
    refreshMonth();
  }
}

/** Fill both month dropdowns (This month, Cross check) from what is stored. */
async function refreshMonthPicker() {
  const months = await listMonths();
  const known = new Set(months.map((m) => m.month));
  known.add(app.month);

  const options = [...known].sort().reverse();
  const html = options.map((m) => {
    const found = months.find((x) => x.month === m);
    const count = found ? ` (${found.count})` : '';
    return `<option value="${m}"${m === app.month ? ' selected' : ''}>${formatPayMonth(m)}${count}</option>`;
  }).join('');
  $('month-picker').innerHTML = html;
  $('xc-month').innerHTML = html;
}

/** The slip as it should be sent or printed — corrections drawn on. */
async function forOutput(slip) {
  return { ...slip, image: await outputImage(slip) };
}

async function onMonthListClick(e) {
  const btn = e.target.closest('[data-act]');
  if (!btn) return;
  const card = e.target.closest('.slip-card');
  const slip = app.slips.find((s) => s.id === card.dataset.id);
  if (!slip) return;

  if (btn.dataset.act === 'edit') {
    openEdit(slip);
  } else if (btn.dataset.act === 'share') {
    toast(await shareSlip(await forOutput(slip), app.tutorName));
  } else if (btn.dataset.act === 'copy') {
    toast(await copyCaption(slip, app.tutorName));
  } else if (btn.dataset.act === 'delete') {
    confirmAndDelete(slip);
  }
}

/**
 * Delete a slip, after asking. A slip is a payroll record and deleting one by
 * accident is expensive, so the question says exactly which one — on the
 * cross-check list there is no picture to go by, only the line of text.
 */
async function confirmAndDelete(slip) {
  const m = slip.meta || {};
  const what = [timeRange(m), [m.subject, m.student].filter(Boolean).join(' — ')]
    .filter(Boolean).join(', ');
  const which = `${longDate(slip.date)}${what ? ` (${what})` : ''}`;
  if (!window.confirm(`Delete the slip for ${which}? This cannot be undone.`)) return;

  try {
    await deleteSlip(slip.id);
    toast('Slip deleted');
    slipChangedInPlace(slip.id, null);
  } catch (err) {
    console.error(err);
    toast('Could not delete that slip.');
  }
}

/* ────────────────────────────────────────────────────────────────────────
   Digital slip
   ──────────────────────────────────────────────────────────────────────── */

function digitalValues() {
  return {
    date: $('dig-date').value || todayISO(),
    timeFrom: $('dig-from').value,
    timeTo: $('dig-to').value,
    subject: $('dig-subject').value.trim(),
    hours: $('dig-hours').value.trim(),
    student: $('dig-student').value.trim(),
    tutor: $('dig-tutor').value.trim() || app.tutorName,
    notes: $('dig-notes').value.trim(),
  };
}

async function renderDigitalPreview() {
  await fontsReady();
  const values = digitalValues();

  const studentPad = app.pads['dig-sig-student'];
  const tutorPad = app.pads['dig-sig-tutor'];
  values.studentSig = padHasInk(studentPad) ? await loadImage(studentPad.toDataURL('image/png')) : null;
  values.tutorSig = padHasInk(tutorPad) ? await loadImage(tutorPad.toDataURL('image/png')) : null;

  const canvas = renderSlip(values, { width: 900 });
  canvas.className = 'dig-preview-canvas';
  canvas.setAttribute('role', 'img');
  canvas.setAttribute('aria-label', 'Preview of the completed lesson slip');

  const holder = $('dig-preview');
  holder.innerHTML = '';
  holder.appendChild(canvas);
  return canvas;
}

function validateDigital() {
  const problems = [];
  const v = digitalValues();
  if (!v.date) problems.push('Choose the lesson date.');
  if (!v.subject) problems.push('Enter the subject.');
  if (!v.student) problems.push('Enter the student’s name.');
  if (!v.tutor) problems.push('Enter the tutor’s name.');
  if (!padHasInk(app.pads['dig-sig-student'])) problems.push('The student still needs to sign.');
  if (!padHasInk(app.pads['dig-sig-tutor'])) problems.push('The tutor still needs to sign.');

  const box = $('dig-error');
  if (problems.length) {
    box.hidden = false;
    box.innerHTML = '<strong>Before this slip can be saved:</strong><ul>'
      + problems.map((p) => `<li>${escapeHtml(p)}</li>`).join('') + '</ul>';
    box.setAttribute('tabindex', '-1');
    box.focus();
    return null;
  }
  box.hidden = true;
  return v;
}

async function saveDigital() {
  const values = validateDigital();
  if (!values) return;

  const btn = $('dig-save');
  btn.disabled = true;
  try {
    const canvas = await renderDigitalPreview();
    const { dataUrl } = encodeSlip(canvas);
    const record = await saveSlip({
      image: dataUrl,
      date: values.date,
      source: 'digital',
      width: canvas.width,
      height: canvas.height,
      meta: {
        student: values.student,
        subject: values.subject,
        hours: values.hours,
        timeFrom: values.timeFrom,
        timeTo: values.timeTo,
        notes: values.notes,
        tutor: values.tutor,
      },
    });

    app.lastSaved = record;
    $('dig-done').hidden = false;
    toast('Digital slip saved ✓');
  } catch (e) {
    console.error(e);
    toast(`Could not save: ${e.message || 'unexpected error'}`);
  } finally {
    btn.disabled = false;
  }
}

function resetDigital() {
  ['dig-subject', 'dig-hours', 'dig-student', 'dig-notes', 'dig-from', 'dig-to']
    .forEach((id) => { $(id).value = ''; });
  $('dig-date').value = todayISO();
  Object.entries(app.pads).forEach(([id, pad]) => { if (id.startsWith('dig-')) pad.clear(); });
  $('dig-done').hidden = true;
  $('dig-error').hidden = true;
  app.lastSaved = null;
  renderDigitalPreview();
}

/* ────────────────────────────────────────────────────────────────────────
   Editing a saved slip

   The stored photo is never altered. A changed time or date is kept in the
   slip's details and, when asked, drawn over the old one whenever the slip is
   shown, sent or printed — see js/amend.js.
   ──────────────────────────────────────────────────────────────────────── */

/* The strip of the slip shown in the dialog: rows 1-3, where the date, times,
   subject, hours and student are. Big enough to read the handwriting. */
const EDIT_VIEW = { y0: 102, y1: 204 };

let edit = null;      // { slip, img, exact, dx, dy, hadTime, touchedTime }

async function openEdit(slip) {
  const m = slip.meta || {};
  const o = m.overlay || {};

  $('edit-title').textContent = `Edit slip — ${longDate(slip.date)}`;
  $('edit-date').value = slip.date || '';
  $('edit-from').value = m.timeFrom || '';
  $('edit-to').value = m.timeTo || '';
  $('edit-hours').value = m.hours || '';
  $('edit-subject').value = m.subject || '';
  $('edit-student').value = m.student || '';
  $('edit-cover-time').checked = !!o.time;
  $('edit-cover-date').checked = !!o.date;
  clearError('edit-error');

  const exact = isExact(slip);
  $('edit-photo-opts').hidden = exact;
  $('edit-exact-note').hidden = !exact;

  edit = {
    slip,
    img: null,
    exact,
    dx: o.dx || 0,
    dy: o.dy || 0,
    hadTime: !!(m.timeFrom && m.timeTo),
    touchedTime: false,
  };

  $('edit-dialog').showModal();
  try {
    await fontsReady();
    const img = await loadImage(slip.image);
    if (!edit || edit.slip !== slip) return;
    edit.img = img;
    // First correction on a photographed slip: find where its boxes really
    // are, so the patch starts in the right place. A placement the tutor has
    // already saved is left exactly where they put it.
    if (!exact && !overlayOf(slip)) Object.assign(edit, autoAlign(img));
    renderEditPreview();
  } catch (e) {
    console.error(e);
  }
}

/** The slip as the form currently describes it. */
function editDraft() {
  const s = edit.slip;
  const m = s.meta || {};
  const prev = m.overlay || {};

  const date = $('edit-date').value || s.date;
  const meta = {
    ...m,
    timeFrom: $('edit-from').value,
    timeTo: $('edit-to').value,
    hours: $('edit-hours').value.trim(),
    subject: $('edit-subject').value.trim(),
    student: $('edit-student').value.trim(),
  };

  const changed = (k) => (meta[k] || '') !== (m[k] || '');
  const overlay = edit.exact
    // The app drew this slip, so the picture must keep saying what the details
    // say: anything that has ever been changed stays patched.
    ? {
      time: !!prev.time || changed('timeFrom') || changed('timeTo') || changed('hours'),
      date: !!prev.date || date !== s.date,
      subject: !!prev.subject || changed('subject'),
      student: !!prev.student || changed('student'),
    }
    : {
      time: $('edit-cover-time').checked,
      date: $('edit-cover-date').checked,
      dx: +edit.dx.toFixed(2),
      dy: +edit.dy.toFixed(2),
    };

  if (overlay.time || overlay.date || overlay.subject || overlay.student) meta.overlay = overlay;
  else delete meta.overlay;

  return { ...s, date, meta };
}

function renderEditPreview() {
  if (!edit || !edit.img) return;
  const draft = editDraft();
  const full = amendedCanvas(edit.img, draft);

  const canvas = $('edit-preview');
  const s = full.width / PAGE.w;
  canvas.width = full.width;
  canvas.height = Math.round((EDIT_VIEW.y1 - EDIT_VIEW.y0) * s);
  canvas.getContext('2d').drawImage(
    full, 0, EDIT_VIEW.y0 * s, full.width, canvas.height, 0, 0, canvas.width, canvas.height);

  const movable = !edit.exact && !!overlayOf(draft);
  canvas.classList.toggle('is-movable', movable);
  $('edit-drag-hint').hidden = !movable;
}

/** On a photographed slip, ticking "print over" is the tutor's call — but if
    a time that was already on record is being changed, it is almost certainly
    what they want, so tick it for them until they say otherwise. */
function onEditTimeInput() {
  if (!edit) return;
  if (!edit.exact && edit.hadTime && !edit.touchedTime) {
    const m = edit.slip.meta || {};
    $('edit-cover-time').checked = !!(m.overlay || {}).time
      || $('edit-from').value !== (m.timeFrom || '')
      || $('edit-to').value !== (m.timeTo || '');
  }
  renderEditPreview();
}

function closeEdit() {
  edit = null;
  if ($('edit-dialog').open) $('edit-dialog').close();
}

async function saveEdit(e) {
  e.preventDefault();
  if (!edit) return;
  clearError('edit-error');

  if (!$('edit-date').value) { showError('edit-error', 'Choose the lesson date.'); return; }
  const from = $('edit-from').value;
  const to = $('edit-to').value;
  if (!!from !== !!to) { showError('edit-error', 'Enter both a start and an end time, or leave both empty.'); return; }
  if (from && to && hoursBetween(from, to) == null) {
    showError('edit-error', 'The end time needs to be after the start time.');
    return;
  }
  if (!edit.exact && $('edit-cover-time').checked && !from) {
    showError('edit-error', 'Enter the time you want printed over the slip.');
    return;
  }

  const { slip } = edit;
  const draft = editDraft();
  const patch = { date: draft.date, meta: draft.meta };
  // A new date means a new place in the month. Dropping the slip's dragged
  // position lets it settle where its date puts it.
  const dateChanged = draft.date !== slip.date;
  if (dateChanged) patch.order = null;

  const btn = $('edit-save');
  btn.disabled = true;
  try {
    const saved = await updateSlip(slip.id, patch);
    closeEdit();
    const moved = draft.date.slice(0, 7) !== app.month;
    toast(moved ? `Saved — moved to ${formatPayMonth(draft.date.slice(0, 7))}` : 'Slip updated ✓');
    slipChangedInPlace(slip.id, saved);
  } catch (err) {
    console.error(err);
    showError('edit-error', `Could not save. ${err.message || ''}`.trim());
  } finally {
    btn.disabled = false;
  }
}

/** Slide the patch around by dragging the preview. */
function wireEditPreviewDrag() {
  const canvas = $('edit-preview');
  let last = null;

  canvas.addEventListener('pointerdown', (e) => {
    if (!edit || !canvas.classList.contains('is-movable')) return;
    e.preventDefault();
    last = { x: e.clientX, y: e.clientY, id: e.pointerId };
    try { canvas.setPointerCapture(e.pointerId); } catch { /* fine */ }
  });
  canvas.addEventListener('pointermove', (e) => {
    if (!last || !edit || e.pointerId !== last.id) return;
    const perPx = PAGE.w / canvas.clientWidth;        // slip points per CSS pixel
    const clamp = (v) => Math.max(-30, Math.min(30, v));
    edit.dx = clamp(edit.dx + (e.clientX - last.x) * perPx);
    edit.dy = clamp(edit.dy + (e.clientY - last.y) * perPx);
    last.x = e.clientX; last.y = e.clientY;
    renderEditPreview();
  });
  const stop = (e) => { if (last && e.pointerId === last.id) last = null; };
  canvas.addEventListener('pointerup', stop);
  canvas.addEventListener('pointercancel', stop);
}

/* ────────────────────────────────────────────────────────────────────────
   Cross check slips

   The month written out the way the portal lists lessons — date, time,
   subject, student — so a tutor can run down both lists together and catch a
   slip whose time does not match before it is handed in.
   ──────────────────────────────────────────────────────────────────────── */

async function refreshCrossCheck() {
  const list = $('xc-list');
  if (!app.user) { list.innerHTML = ''; return; }

  list.innerHTML = '<p class="muted">Loading…</p>';
  try {
    await refreshMonthPicker();
    app.slips = await listSlips(app.month);
  } catch (e) {
    console.error(e);
    list.innerHTML = `<p class="field-error">Could not load your slips. ${escapeHtml(e.message || '')}</p>`;
    return;
  }
  renderCrossCheck();
}

function renderCrossCheck() {
  const list = $('xc-list');
  const summary = $('xc-summary');
  $('xc-print-title').textContent =
    `Lesson slips — ${formatPayMonth(app.month)}${app.tutorName ? ` — ${app.tutorName}` : ''}`;

  if (!app.slips.length) {
    summary.textContent = '';
    list.innerHTML = '<div class="empty"><p><strong>No slips saved for this month yet.</strong></p></div>';
    return;
  }

  // Lesson order, like the portal — whatever order the hand-in is in.
  const rows = [...app.slips].sort(slipChrono);
  const hours = rows.reduce((a, s) => a + slipHours(s), 0);
  const pacts = rows.filter((s) => s.source === 'pact').length;
  const untimed = rows.filter((s) => !timeRange(s.meta)).length;

  // The portal writes "40,75 hours, 35 lessons"; matching it makes the two
  // totals comparable at a glance.
  summary.innerHTML =
    `<strong>${escapeHtml(fmtHours(hours).replace('.', ','))} hours</strong>, `
    + `${rows.length} lesson${rows.length === 1 ? '' : 's'}`
    + (pacts ? ` <span class="muted">(${pacts} of them PACT${pacts === 1 ? '' : 's'})</span>` : '')
    + (untimed ? `<span class="xc-warn no-print"> · ${untimed} with no time yet</span>` : '');

  list.innerHTML = rows.map((s) => {
    const m = s.meta || {};
    const what = [m.subject, m.student].filter(Boolean).join(' — ');
    const range = timeRange(m);
    return `
      <div class="xc-row" data-id="${escapeHtml(s.id)}">
        <span class="xc-date">${escapeHtml(portalDate(s.date))}</span>
        <span class="xc-time${range ? '' : ' xc-warn'}">${escapeHtml(range || 'no time')}</span>
        <span class="xc-what">${escapeHtml(what || 'No details entered')}${
          overlayOf(s) ? ' <span class="pill pill-gold no-print">Corrected</span>' : ''}</span>
        <span class="xc-actions no-print">
          <button type="button" class="btn btn-ghost btn-sm" data-act="edit">Edit</button>
          <button type="button" class="btn btn-ghost btn-sm btn-danger" data-act="delete">Delete</button>
        </span>
      </div>`;
  }).join('');
}

function onCrossCheckClick(e) {
  const btn = e.target.closest('[data-act]');
  if (!btn) return;
  const slip = app.slips.find((s) => s.id === btn.closest('.xc-row').dataset.id);
  if (!slip) return;
  if (btn.dataset.act === 'edit') openEdit(slip);
  else if (btn.dataset.act === 'delete') confirmAndDelete(slip);
}

/* ────────────────────────────────────────────────────────────────────────
   PACTs

   A PACT needs a slip in the hand-in but not a lesson slip's detail: it is
   always fifteen minutes, there are no lesson notes, and the student does not
   sign. So one student and a list of dates and times is all that is asked for,
   and one ordinary slip is made per line — from there on a PACT is stored,
   listed, edited and compiled like any other slip.
   ──────────────────────────────────────────────────────────────────────── */

const PACT_MINUTES = 15;
let pactRowSeq = 0;

function addPactRow(time = '') {
  const n = pactRowSeq++;
  const row = document.createElement('div');
  row.className = 'pact-row';
  row.innerHTML = `
    <div class="field">
      <label for="pact-date-${n}">Date</label>
      <input id="pact-date-${n}" class="pact-date" type="date" />
    </div>
    <div class="field">
      <label for="pact-time-${n}">Start time</label>
      <input id="pact-time-${n}" class="pact-time" type="time" value="${escapeHtml(time)}" />
    </div>
    <p class="pact-end muted" aria-live="polite"></p>
    <button type="button" class="btn btn-ghost btn-sm btn-danger" data-act="remove" aria-label="Remove this date">✕</button>`;
  $('pact-rows').appendChild(row);
  updatePactRows();
  return row;
}

const pactRows = () => Array.from(document.querySelectorAll('#pact-rows .pact-row')).map((row) => ({
  row,
  date: row.querySelector('.pact-date').value,
  time: row.querySelector('.pact-time').value,
}));

function updatePactRows() {
  const rows = pactRows();
  rows.forEach(({ row, time }) => {
    row.querySelector('.pact-end').textContent = time ? `to ${addMinutes(time, PACT_MINUTES)}` : '';
    row.querySelector('[data-act="remove"]').disabled = rows.length === 1;
  });
  $('pact-save').textContent = rows.length === 1 ? 'Save PACT slip' : `Save ${rows.length} PACT slips`;
}

/** What goes on the slip for one date. */
function pactSlipValues({ date, time }) {
  return {
    date,
    timeFrom: time,
    timeTo: addMinutes(time, PACT_MINUTES),
    subject: $('pact-subject').value.trim() || 'PACT',
    hours: fmtHours(PACT_MINUTES / 60),
    student: $('pact-student').value.trim(),
    tutor: $('pact-tutor').value.trim() || app.tutorName,
    notes: '',
    studentSig: null,
  };
}

async function pactSignature() {
  const pad = app.pads['pact-sig-tutor'];
  return padHasInk(pad) ? loadImage(pad.toDataURL('image/png')) : null;
}

async function renderPactPreview() {
  await fontsReady();
  const first = pactRows()[0] || { date: '', time: '' };
  const canvas = renderSlip({ ...pactSlipValues(first), tutorSig: await pactSignature() }, { width: 900 });
  canvas.className = 'dig-preview-canvas';
  canvas.setAttribute('role', 'img');
  canvas.setAttribute('aria-label', 'Preview of the first PACT slip');
  const holder = $('pact-preview');
  holder.innerHTML = '';
  holder.appendChild(canvas);
}

function schedulePactPreview() {
  clearTimeout(schedulePactPreview._t);
  schedulePactPreview._t = setTimeout(renderPactPreview, 260);
}

function setPactStatus(msg, kind) {
  const el = $('pact-status');
  el.hidden = !msg;
  el.className = 'status' + (kind ? ` ${kind}` : '');
  el.textContent = msg || '';
}

function validatePacts() {
  const problems = [];
  const rows = pactRows();
  if (!$('pact-student').value.trim()) problems.push('Enter the student’s name.');
  if (!($('pact-tutor').value.trim() || app.tutorName)) problems.push('Enter the tutor’s name.');
  rows.forEach((r, i) => {
    if (!r.date || !r.time) problems.push(`Line ${i + 1} needs both a date and a start time.`);
  });
  const seen = new Set();
  rows.forEach((r, i) => {
    const key = `${r.date} ${r.time}`;
    if (r.date && r.time && seen.has(key)) problems.push(`Line ${i + 1} repeats a date and time already listed.`);
    seen.add(key);
  });
  if (!padHasInk(app.pads['pact-sig-tutor'])) problems.push('The tutor still needs to sign.');

  const box = $('pact-error');
  if (problems.length) {
    box.hidden = false;
    box.innerHTML = '<strong>Before these can be saved:</strong><ul>'
      + problems.map((p) => `<li>${escapeHtml(p)}</li>`).join('') + '</ul>';
    box.setAttribute('tabindex', '-1');
    box.focus();
    return null;
  }
  box.hidden = true;
  return rows;
}

async function savePacts() {
  const rows = validatePacts();
  if (!rows) return;

  const btn = $('pact-save');
  btn.disabled = true;
  let saved = 0;
  try {
    await fontsReady();
    const tutorSig = await pactSignature();

    for (const r of rows) {
      setPactStatus(`Saving ${saved + 1} of ${rows.length}…`, 'busy');
      const values = pactSlipValues(r);
      const canvas = renderSlip({ ...values, tutorSig }, { width: 900 });
      const { dataUrl } = encodeSlip(canvas);
      app.lastSaved = await saveSlip({
        image: dataUrl,
        date: values.date,
        source: 'pact',
        width: canvas.width,
        height: canvas.height,
        meta: {
          student: values.student,
          subject: values.subject,
          hours: values.hours,
          timeFrom: values.timeFrom,
          timeTo: values.timeTo,
          notes: '',
          tutor: values.tutor,
        },
      });
      // Out of the form as soon as it is safely stored, so that if a later
      // one fails, pressing Save again cannot store this one twice.
      r.row.remove();
      saved++;
    }

    const who = $('pact-student').value.trim();
    setPactStatus(`✓ ${saved} PACT slip${saved === 1 ? '' : 's'} saved for ${who}. `
      + 'Add more dates above, or change the name for another student.', 'done');
    toast(`${saved} PACT slip${saved === 1 ? '' : 's'} saved ✓`);
  } catch (e) {
    console.error(e);
    setPactStatus(`${saved ? `${saved} saved, then it stopped. ` : ''}`
      + `Could not save: ${e.message || 'unexpected error'}`, 'error');
  } finally {
    if (!pactRows().length) addPactRow();
    updatePactRows();
    renderPactPreview();
    refreshMonthPicker().catch(() => {});
    btn.disabled = false;
  }
}

/* ────────────────────────────────────────────────────────────────────────
   Compile
   ──────────────────────────────────────────────────────────────────────── */

async function refreshCompile() {
  if (!app.user) return;
  $('cmp-month').value = app.month;
  if (!$('cmp-pay-month').value) $('cmp-pay-month').value = app.month;

  try {
    app.slips = await listSlips(app.month);
    app.appendices = await listAppendices(app.month);
  } catch (e) {
    console.error(e);
  }

  const n = app.slips.length;
  $('cmp-slip-count').textContent = n
    ? `${n} saved slip${n === 1 ? '' : 's'} will be added after the cover page, in the order shown on “This month”.`
    : 'No saved slips for this month — either capture some, or attach a scanned PDF below.';

  renderAppendixList();
  updateCoverPreview();
}

function renderAppendixList() {
  const list = $('cmp-appendix-list');
  if (!app.appendices.length) {
    list.innerHTML = '<li class="muted apx-empty">Nothing appended yet.</li>';
    return;
  }
  list.innerHTML = app.appendices.map((a, i) => `
    <li class="apx-row" data-id="${escapeHtml(a.id)}">
      <span class="apx-name">${escapeHtml(a.name)}</span>
      <span class="apx-size muted">${(a.bytes / 1024).toFixed(0)} KB</span>
      <span class="apx-tools">
        <button type="button" class="btn btn-ghost btn-sm" data-act="up" ${i === 0 ? 'disabled' : ''} aria-label="Move up">↑</button>
        <button type="button" class="btn btn-ghost btn-sm" data-act="down" ${i === app.appendices.length - 1 ? 'disabled' : ''} aria-label="Move down">↓</button>
        <button type="button" class="btn btn-ghost btn-sm btn-danger" data-act="remove">Remove</button>
      </span>
    </li>`).join('');
}

async function onAppendixClick(e) {
  const btn = e.target.closest('[data-act]');
  if (!btn) return;
  const row = e.target.closest('.apx-row');
  const idx = app.appendices.findIndex((a) => a.id === row.dataset.id);
  if (idx < 0) return;

  if (btn.dataset.act === 'remove') {
    if (!window.confirm(`Remove “${app.appendices[idx].name}” from this month?`)) return;
    try {
      await deleteAppendix(app.appendices[idx]);
      app.appendices.splice(idx, 1);
      renderAppendixList();
      toast('Removed');
    } catch (err) {
      console.error(err);
      toast('Could not remove that document.');
    }
    return;
  }

  const to = btn.dataset.act === 'up' ? idx - 1 : idx + 1;
  if (to < 0 || to >= app.appendices.length) return;
  const [moved] = app.appendices.splice(idx, 1);
  app.appendices.splice(to, 0, moved);
  renderAppendixList();
  try {
    await reorderAppendices(app.appendices);
  } catch (err) {
    console.error(err);
    toast('New order could not be saved.');
  }
}

function renderSyndicateDates() {
  const wrap = $('cmp-syndicate-dates');
  const list = $('cmp-syndicate-list');
  const capNote = $('cmp-syndicate-cap');

  let n = parseInt($('cmp-syndicate-count').value, 10);
  if (Number.isNaN(n) || n < 0) n = 0;

  capNote.hidden = n <= MAX_SYNDICATES;
  if (n > MAX_SYNDICATES) n = MAX_SYNDICATES;
  wrap.hidden = n === 0;

  const existing = Array.from(list.querySelectorAll('input')).map((i) => i.value);
  list.innerHTML = '';
  for (let i = 0; i < n; i++) {
    const field = document.createElement('div');
    field.className = 'field';
    const label = document.createElement('label');
    label.setAttribute('for', `cmp-syn-${i}`);
    label.textContent = `Syndicate ${i + 1}`;
    const input = document.createElement('input');
    input.type = 'date';
    input.id = `cmp-syn-${i}`;
    input.className = 'syndicate-date';
    if (existing[i]) input.value = existing[i];
    input.addEventListener('change', updateCoverPreview);
    field.append(label, input);
    list.append(field);
  }
  updateCoverPreview();
}

const syndicateDates = () =>
  Array.from(document.querySelectorAll('#cmp-syndicate-list input')).map((i) => i.value);

function updateCoverPreview() {
  $('pv-pay-month').textContent = formatPayMonth($('cmp-pay-month').value) || '—';
  $('pv-date-issued').textContent = $('cmp-date-issued').value
    ? longDate($('cmp-date-issued').value) : '—';
  const days = syndicateDates().map(formatDayOnly).filter(Boolean);
  $('pv-syndicate-dates').textContent = days.length ? days.join(', ') : '—';
}

function validateCompile() {
  const problems = [];
  ['cmp-name-err', 'cmp-pay-month-err', 'cmp-date-issued-err', 'cmp-syndicate-err']
    .forEach(clearError);

  const name = $('cmp-name').value.trim();
  if (!name) { showError('cmp-name-err', 'Your full name is required.'); problems.push('Enter your full name.'); }
  if (!$('cmp-pay-month').value) { showError('cmp-pay-month-err', 'Choose the pay month.'); problems.push('Choose the pay month.'); }
  if (!$('cmp-date-issued').value) { showError('cmp-date-issued-err', 'Choose the date issued.'); problems.push('Choose the date issued.'); }

  let count = parseInt($('cmp-syndicate-count').value, 10);
  if ($('cmp-syndicate-count').value === '' || Number.isNaN(count) || count < 0 || count > MAX_SYNDICATES) {
    showError('cmp-syndicate-err', 'Enter a number from 0 to 5.');
    problems.push('Enter how many syndicates you attended (0–5).');
    count = null;
  }

  if (count) {
    const dates = syndicateDates();
    const missing = [];
    for (let i = 0; i < count; i++) if (!dates[i]) missing.push(i + 1);
    if (missing.length) {
      problems.push(`Fill in the date${missing.length > 1 ? 's' : ''} for syndicate ${missing.join(', ')}.`);
    }
  }

  if (!padHasInk(app.pads['cmp-signature'])) problems.push('Draw your signature.');

  const scanned = $('cmp-scan-file').files[0] || null;
  if (!scanned && !app.slips.length && !app.appendices.length) {
    problems.push('There is nothing to hand in yet — capture some slips, or attach a scanned PDF.');
  }

  const box = $('cmp-error');
  if (problems.length) {
    box.hidden = false;
    box.innerHTML = '<strong>Please fix the following before generating:</strong><ul>'
      + problems.map((p) => `<li>${escapeHtml(p)}</li>`).join('') + '</ul>';
    box.setAttribute('tabindex', '-1');
    box.focus();
    return null;
  }
  box.hidden = true;

  return {
    name,
    payMonth: formatPayMonth($('cmp-pay-month').value),
    dateIssued: longDate($('cmp-date-issued').value),
    syndicateCount: count,
    syndicateDates: syndicateDates().slice(0, count).map(formatDayOnly),
    signaturePng: app.pads['cmp-signature'].toDataURL('image/png'),
    scanned,
  };
}

let lastPdfUrl = null;
let lastPdfName = 'TLC Slip Handin.pdf';

function triggerDownload(url, filename) {
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.rel = 'noopener';
  document.body.appendChild(a);      // Safari ignores detached anchors
  a.click();
  a.remove();
}

function setCompileStatus(msg, kind) {
  const el = $('cmp-status');
  el.hidden = !msg;
  el.className = 'status' + (kind ? ` ${kind}` : '');
  el.textContent = msg || '';
}

async function generate(e) {
  e.preventDefault();
  const cover = validateCompile();
  if (!cover) return;

  const btn = $('cmp-generate');
  btn.disabled = true;
  $('cmp-download-again').hidden = true;
  setCompileStatus('Building your hand-in…', 'busy');
  await new Promise((r) => setTimeout(r, 30));   // let the busy state paint

  try {
    try { await saveProfile({ name: cover.name }); } catch { /* not fatal */ }

    // Each slip goes in as it should print — corrected times drawn over the old.
    const slips = cover.scanned ? [] : await Promise.all(app.slips.map(forOutput));

    const bytes = await buildHandInPdf({
      cover,
      slips,
      appendices: app.appendices,
      scannedFile: cover.scanned,
      onProgress: (m) => setCompileStatus(m, 'busy'),
    });

    const blob = new Blob([bytes], { type: 'application/pdf' });
    if (lastPdfUrl) URL.revokeObjectURL(lastPdfUrl);
    lastPdfUrl = URL.createObjectURL(blob);
    lastPdfName = `TLC Slip Handin - ${sanitizeFilename(cover.name)} - ${sanitizeFilename(cover.payMonth)}.pdf`;

    triggerDownload(lastPdfUrl, lastPdfName);
    setCompileStatus(`✓ Done — “${lastPdfName}” downloaded. If it didn’t start, use “Download again”.`, 'done');
    $('cmp-download-again').hidden = false;
  } catch (err) {
    console.error(err);
    setCompileStatus('');
    const box = $('cmp-error');
    box.hidden = false;
    box.innerHTML = `<strong>Couldn’t build the PDF.</strong><p>${escapeHtml((err && err.message) || 'Unexpected error.')}</p>`;
  } finally {
    btn.disabled = false;
  }
}

/* ────────────────────────────────────────────────────────────────────────
   Auth
   ──────────────────────────────────────────────────────────────────────── */

function deriveFirstName(user) {
  if (!user) return null;
  if (user.displayName) {
    const first = user.displayName.trim().split(/\s+/)[0];
    if (first) return first;
  }
  if (user.email) {
    const cleaned = user.email.split('@')[0].replace(/[._\-]+/g, ' ').replace(/\d+$/, '').trim();
    const first = cleaned.split(/\s+/)[0];
    if (first) return first.charAt(0).toUpperCase() + first.slice(1).toLowerCase();
  }
  return null;
}

async function onSignedIn(firebaseApp, user) {
  app.user = user;
  app.tutorName = user.displayName || '';
  initStore(firebaseApp, user);

  $('user-area').hidden = false;
  $('user-email').textContent = user.email || '';

  // Remembered from last month, so the cover page is not retyped every time.
  try {
    const profile = await loadProfile();
    if (profile.name) app.tutorName = profile.name;
  } catch (err) {
    console.warn('Could not load profile', err);
  }

  if (!$('cmp-name').value) $('cmp-name').value = app.tutorName;
  if (!$('dig-tutor').value) $('dig-tutor').value = app.tutorName;
  if (!$('pact-tutor').value) $('pact-tutor').value = app.tutorName;

  refreshMonth();
}

/* ────────────────────────────────────────────────────────────────────────
   Boot
   ──────────────────────────────────────────────────────────────────────── */

function fatal(html) {
  const box = $('boot-error');
  box.hidden = false;
  box.innerHTML = html;
  if (window.__onAuth) window.__onAuth({ signedIn: false });
}

function init() {
  const settings = window.TLC_SETTINGS || {};

  const missing = [];
  if (!window.PDFLib) missing.push('pdf-lib');
  if (!window.SignaturePad) missing.push('signature_pad');
  if (missing.length) {
    fatal('<strong>Could not load required libraries.</strong>'
      + `<p>Missing: ${escapeHtml(missing.join(', '))}. Check your internet connection and reload the page.</p>`);
    return;
  }

  if (!settings.firebase || String(settings.firebase.apiKey || '').startsWith('PASTE_')) {
    fatal('<strong>Setup isn’t finished.</strong>'
      + '<p>The Firebase settings at the top of <code>index.html</code> are still placeholders. '
      + 'Follow <code>FIREBASE-SETUP.md</code> to create the project and paste its config in.</p>');
    return;
  }

  const firebaseApp = initializeApp(settings.firebase);
  const auth = getAuth(firebaseApp);
  const allowedDomain = settings.ALLOWED_DOMAIN || '';

  window.__signIn = function () {
    const err = $('auth-error');
    if (err) err.hidden = true;
    signInWithPopup(auth, new GoogleAuthProvider()).catch((e) => {
      console.error(e);
      if (!err) return;
      err.hidden = false;
      err.textContent = e && e.code === 'auth/unauthorized-domain'
        ? 'This site isn’t authorised for sign-in yet. (Add its domain in Firebase → Authentication → Settings → Authorized domains.)'
        : 'Sign-in was cancelled or failed. Please try again.';
    });
  };
  window.__signOut = function () { signOut(auth).then(() => window.location.reload()); };

  onAuthStateChanged(auth, (user) => {
    if (user && allowedDomain
        && !(user.email || '').toLowerCase().endsWith('@' + allowedDomain)) {
      const err = $('auth-error');
      if (err) { err.hidden = false; err.textContent = `Please sign in with your @${allowedDomain} account.`; }
      signOut(auth);                               // re-fires this handler with null
      if (window.__onAuth) window.__onAuth({ signedIn: false });
      return;
    }

    const firstName = deriveFirstName(user);
    if (firstName && window.__setWelcomeName) window.__setWelcomeName(firstName);

    if (user) {
      onSignedIn(firebaseApp, user);
    } else {
      app.user = null;
      $('user-area').hidden = true;
    }

    if (window.__onAuth) window.__onAuth({ signedIn: !!user });
  });

  /* ── Wiring ─────────────────────────────────────────────────────────── */

  TABS.forEach((key) => $(`tab-${key}`).addEventListener('click', () => selectTab(key)));

  initCapture({
    tutorName: () => app.tutorName,
    onSaved: (record) => {
      app.lastSaved = record;
      refreshMonthPicker().catch(() => {});
    },
  });

  linkHours('cap-from', 'cap-to', 'cap-hours');

  $('cap-share').addEventListener('click', async () => {
    if (app.lastSaved) toast(await shareSlip(app.lastSaved, app.tutorName));
  });
  $('cap-copy').addEventListener('click', async () => {
    if (app.lastSaved) toast(await copyCaption(app.lastSaved, app.tutorName));
  });

  $('month-picker').addEventListener('change', (e) => {
    app.month = e.target.value;
    refreshMonth();
  });
  $('month-list').addEventListener('click', onMonthListClick);
  $('month-refresh').addEventListener('click', refreshMonth);
  $('month-order-reset').addEventListener('click', resetSlipOrder);
  makeSortable($('month-list'), {
    item: '.slip-card',
    handle: '.drag-handle',
    idOf: (el) => el.dataset.id,
    onChange: onSlipsReordered,
  });

  // Editing a saved slip
  $('edit-form').addEventListener('submit', saveEdit);
  $('edit-cancel').addEventListener('click', closeEdit);
  $('edit-dialog').addEventListener('close', () => { edit = null; });
  linkHours('edit-from', 'edit-to', 'edit-hours');
  ['edit-from', 'edit-to'].forEach((id) => $(id).addEventListener('input', onEditTimeInput));
  ['edit-date', 'edit-hours', 'edit-subject', 'edit-student', 'edit-cover-date']
    .forEach((id) => $(id).addEventListener('input', renderEditPreview));
  $('edit-cover-time').addEventListener('change', () => {
    if (edit) edit.touchedTime = true;
    renderEditPreview();
  });
  wireEditPreviewDrag();

  // Cross check
  $('xc-month').addEventListener('change', (e) => {
    app.month = e.target.value;
    refreshCrossCheck();
  });
  $('xc-list').addEventListener('click', onCrossCheckClick);
  $('xc-print').addEventListener('click', () => window.print());

  // PACTs
  makePad('pact-sig-tutor', 'pact-sig-tutor-clear');
  addPactRow();
  $('pact-add-row').addEventListener('click', () => {
    const rows = pactRows();
    const row = addPactRow(rows.length ? rows[rows.length - 1].time : '');
    row.querySelector('.pact-date').focus();
  });
  $('pact-rows').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-act="remove"]');
    if (!btn) return;
    btn.closest('.pact-row').remove();
    updatePactRows();
    schedulePactPreview();
  });
  $('pact-rows').addEventListener('input', () => { updatePactRows(); schedulePactPreview(); });
  ['pact-student', 'pact-subject', 'pact-tutor']
    .forEach((id) => $(id).addEventListener('input', schedulePactPreview));
  app.pads['pact-sig-tutor'].addEventListener('endStroke', schedulePactPreview);
  $('pact-sig-tutor-clear').addEventListener('click', schedulePactPreview);
  $('pact-save').addEventListener('click', savePacts);

  // Digital slip
  $('dig-date').value = todayISO();
  linkHours('dig-from', 'dig-to', 'dig-hours');
  makePad('dig-sig-student', 'dig-sig-student-clear');
  makePad('dig-sig-tutor', 'dig-sig-tutor-clear');
  ['dig-date', 'dig-from', 'dig-to', 'dig-subject', 'dig-hours', 'dig-student', 'dig-tutor', 'dig-notes']
    .forEach((id) => $(id).addEventListener('input', () => {
      clearTimeout(init._digTimer);
      init._digTimer = setTimeout(renderDigitalPreview, 260);
    }));
  $('dig-refresh').addEventListener('click', renderDigitalPreview);
  $('dig-save').addEventListener('click', saveDigital);
  $('dig-another').addEventListener('click', resetDigital);
  $('dig-share').addEventListener('click', async () => {
    if (app.lastSaved) toast(await shareSlip(app.lastSaved, app.tutorName));
  });

  // Compile
  $('cmp-date-issued').value = todayISO();
  makePad('cmp-signature', 'cmp-signature-clear');
  $('cmp-month').addEventListener('change', (e) => {
    app.month = e.target.value;
    refreshCompile();
  });
  $('cmp-syndicate-count').addEventListener('input', renderSyndicateDates);
  ['cmp-pay-month', 'cmp-date-issued'].forEach((id) =>
    $(id).addEventListener('change', updateCoverPreview));
  $('cmp-appendix-list').addEventListener('click', onAppendixClick);
  $('cmp-appendix-add').addEventListener('click', () => $('cmp-appendix-file').click());
  $('cmp-appendix-file').addEventListener('change', async (e) => {
    const files = Array.from(e.target.files || []);
    e.target.value = '';
    if (!files.length) return;
    setCompileStatus('Uploading…', 'busy');
    try {
      for (const file of files) {
        const rec = await saveAppendix({ file, month: app.month, order: app.appendices.length });
        app.appendices.push(rec);
      }
      renderAppendixList();
      setCompileStatus('');
      toast(`Added ${files.length} document${files.length === 1 ? '' : 's'}`);
    } catch (err) {
      console.error(err);
      setCompileStatus(`Could not add that document. ${err.message || ''}`.trim(), 'error');
    }
  });
  $('cmp-scan-file').addEventListener('change', () => {
    const f = $('cmp-scan-file').files[0];
    $('cmp-scan-status').textContent = f
      ? `✓ ${f.name} — this will be used instead of your saved slips.` : '';
  });
  $('cmp-form').addEventListener('submit', generate);
  $('cmp-download-again').addEventListener('click', () => {
    if (lastPdfUrl) triggerDownload(lastPdfUrl, lastPdfName);
  });

  renderSyndicateDates();
  selectTab('capture');
  renderDigitalPreview();

  window.addEventListener('resize', resizeAllPads);
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', init);
} else {
  init();
}
