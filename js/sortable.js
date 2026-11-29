/* ============================================================================
   sortable.js — drag a card up or down a list to reorder it.

   Written with pointer events rather than the browser's built-in drag and
   drop, because HTML5 drag and drop does not fire on a touch screen and most
   slips are handled on a phone.

   Only the handle starts a drag. The rest of the card still scrolls the page
   under a finger, which matters on a list of thirty slips. The handle is a
   real button, so the same reordering works from the keyboard with the arrow
   keys.
   ========================================================================== */

/**
 * Make the children of `list` reorderable.
 *
 *   item      selector for a draggable row
 *   handle    selector, inside a row, for the part that starts a drag
 *   idOf      (row) => the id reported back
 *   onChange  (ids) => called once, after a drop that changed the order
 *
 * Listeners are delegated to `list`, so its rows can be re-rendered freely.
 */
export function makeSortable(list, { item, handle, idOf, onChange }) {
  let drag = null;

  const ids = () => Array.from(list.querySelectorAll(item)).map(idOf);
  const rowSibling = (el, dir) => {
    const sib = dir < 0 ? el.previousElementSibling : el.nextElementSibling;
    return sib && sib.matches(item) ? sib : null;
  };

  function place() {
    const { el } = drag;
    const top = drag.y - drag.grab;                 // where the card's top belongs
    const centre = top + el.offsetHeight / 2;

    // Step past every neighbour whose midpoint the card has crossed.
    for (let guard = 0; guard < 60; guard++) {
      const prev = rowSibling(el, -1);
      if (prev) {
        const r = prev.getBoundingClientRect();
        if (centre < r.top + r.height / 2) { list.insertBefore(el, prev); continue; }
      }
      const next = rowSibling(el, 1);
      if (next) {
        const r = next.getBoundingClientRect();
        if (centre > r.top + r.height / 2) { list.insertBefore(next, el); continue; }
      }
      break;
    }

    // Re-measured every frame, so the card stays under the finger whether the
    // page scrolled or the card just changed places in the document.
    const base = el.getBoundingClientRect().top - drag.t;
    drag.t = top - base;
    el.style.transform = `translateY(${drag.t}px)`;
  }

  function frame() {
    if (!drag) return;
    const edge = 72;
    if (drag.y < edge) window.scrollBy(0, -Math.ceil((edge - drag.y) / 5));
    else if (drag.y > window.innerHeight - edge) {
      window.scrollBy(0, Math.ceil((drag.y - (window.innerHeight - edge)) / 5));
    }
    place();
    drag.raf = requestAnimationFrame(frame);
  }

  function finish() {
    if (!drag) return;
    const { el, before } = drag;
    cancelAnimationFrame(drag.raf);
    el.style.transform = '';
    el.classList.remove('is-dragging');
    list.classList.remove('is-sorting');
    drag = null;

    const after = ids();
    if (after.join('|') !== before.join('|')) onChange(after);
  }

  list.addEventListener('pointerdown', (e) => {
    const grip = e.target.closest(handle);
    if (!grip || drag || (e.pointerType === 'mouse' && e.button !== 0)) return;
    const el = grip.closest(item);
    if (!el) return;

    e.preventDefault();                              // no text selection, no image drag
    grip.focus({ preventScroll: true });
    try { grip.setPointerCapture(e.pointerId); } catch { /* fine without it */ }

    drag = {
      el,
      pointer: e.pointerId,
      grab: e.clientY - el.getBoundingClientRect().top,
      y: e.clientY,
      t: 0,
      before: ids(),
      raf: 0,
    };
    el.classList.add('is-dragging');
    list.classList.add('is-sorting');
    drag.raf = requestAnimationFrame(frame);
  });

  list.addEventListener('pointermove', (e) => {
    if (drag && e.pointerId === drag.pointer) drag.y = e.clientY;
  });
  const onUp = (e) => { if (drag && e.pointerId === drag.pointer) finish(); };
  list.addEventListener('pointerup', onUp);
  list.addEventListener('pointercancel', onUp);

  list.addEventListener('keydown', (e) => {
    if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') return;
    const grip = e.target.closest(handle);
    if (!grip) return;
    const el = grip.closest(item);
    const sib = rowSibling(el, e.key === 'ArrowUp' ? -1 : 1);
    e.preventDefault();
    if (!sib) return;

    if (e.key === 'ArrowUp') list.insertBefore(el, sib);
    else list.insertBefore(sib, el);
    grip.focus();
    el.scrollIntoView({ block: 'nearest' });
    onChange(ids());
  });
}
