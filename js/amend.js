/* ============================================================================
   amend.js — printing a correction over a slip that is already saved.

   When a slip's time turns out not to match the portal, the tutor corrects it
   in the app. The stored image still shows the old time, so on the way out —
   the month list, a WhatsApp share, the hand-in PDF — a small patch is drawn
   over the old figures with the corrected ones written in.

   THE STORED IMAGE IS NEVER CHANGED. The correction is a note in the slip's
   metadata (`meta.overlay`) that is re-applied every time the slip is shown.
   That keeps the original photo intact, lets a correction be corrected again
   without the JPEG being re-compressed each time, and means a patch that was
   placed badly can simply be moved.

     meta.overlay = { time, date, subject, student, dx, dy }

   `time` covers the two time boxes AND the hours box, because a slip that says
   15:30–17:00 next to "1 hour" is still wrong. `dx`/`dy` shift the whole patch,
   in slip points, for photographed slips whose crop is a little off the
   printed geometry. Digital and PACT slips were drawn by digital.js in the
   first place, so their patches are exact and never need shifting.
   ========================================================================== */

import {
  PAGE, FIELDS, makePainter, drawDateCells, drawTimes, drawBoxText,
  loadImage, fontsReady,
} from './digital.js';

/** Was this slip drawn by the app (so the printed geometry is exact)? */
export const isExact = (slip) => slip.source === 'digital' || slip.source === 'pact';

const PARTS = ['time', 'date', 'subject', 'student'];

/** The slip's overlay if it actually covers anything, otherwise null. */
export function overlayOf(slip) {
  const o = (slip.meta || {}).overlay;
  return o && PARTS.some((k) => o[k]) ? o : null;
}

/**
 * The colour of the paper, read off the blank strip between rows 1 and 2.
 * A photographed slip is never pure white, and a pure-white patch on cream
 * paper looks like correction fluid. The median ignores a stray pen mark.
 */
function samplePaper(ctx, s, overlay) {
  try {
    const x = Math.round((95 + (overlay.dx || 0)) * s);
    const y = Math.round((127.5 + (overlay.dy || 0)) * s);
    const w = Math.round(110 * s);
    const h = Math.max(1, Math.round(5.5 * s));
    const d = ctx.getImageData(x, y, w, h).data;
    const ch = [[], [], []];
    for (let i = 0; i < d.length; i += 4 * 7) {
      ch[0].push(d[i]); ch[1].push(d[i + 1]); ch[2].push(d[i + 2]);
    }
    const mid = (a) => a.sort((p, q) => p - q)[a.length >> 1];
    const [r, g, b] = ch.map(mid);
    if ([r, g, b].some((v) => typeof v !== 'number')) return '#FFFFFF';
    return `rgb(${r},${g},${b})`;
  } catch {
    return '#FFFFFF';
  }
}

/**
 * Where the printed boxes really are on a photographed slip.
 *
 * A crop is never exactly on the print geometry — a point or two out is
 * normal — and a patch drawn that far off leaves a sliver of the old box
 * showing beside the new one. The boxes are long straight dark lines, so this
 * slides their known outline around the neighbourhood and keeps the offset
 * where the most ink sits under it. Returns { dx, dy } in slip points, or
 * zeros when nothing stands out (a blurred photo, say); the tutor can still
 * drag the patch into place by hand.
 */
export function autoAlign(img) {
  const F = FIELDS;
  const s = 2;                                   // pixels per point: plenty for lines
  const REACH = 8 * s;                           // look this far each way
  const top = 96, bottom = 172;                  // rows 1-2 of the form, in points

  const canvas = document.createElement('canvas');
  canvas.width = Math.round(PAGE.w * s);
  canvas.height = Math.round((bottom - top) * s);
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  const k = (img.naturalWidth || img.width) / PAGE.w;
  try {
    ctx.drawImage(img, 0, top * k, PAGE.w * k, (bottom - top) * k, 0, 0, canvas.width, canvas.height);
  } catch {
    return { dx: 0, dy: 0 };
  }
  const { data, width: W, height: H } = ctx.getImageData(0, 0, canvas.width, canvas.height);
  const dark = new Float32Array(W * H);
  for (let i = 0; i < W * H; i++) {
    dark[i] = 255 - (data[i * 4] * 0.299 + data[i * 4 + 1] * 0.587 + data[i * 4 + 2] * 0.114);
  }

  // The outline to look for: every box edge in rows 1 and 2.
  const boxes = [
    ...F.dateCells.map((c) => ({ x0: c.x0, x1: c.x1, y0: F.row1.y0, y1: F.row1.y1 })),
    { ...F.timeFrom, ...F.row1 }, { ...F.timeTo, ...F.row1 },
    F.subject, F.hours,
  ];
  const pts = [];
  for (const b of boxes) {
    const x0 = Math.round(b.x0 * s), x1 = Math.round(b.x1 * s);
    const y0 = Math.round((b.y0 - top) * s), y1 = Math.round((b.y1 - top) * s);
    for (let x = x0; x <= x1; x++) pts.push(x, y0, x, y1);
    for (let y = y0; y <= y1; y++) pts.push(x0, y, x1, y);
  }

  let best = -1, bestDx = 0, bestDy = 0, total = 0, tried = 0;
  for (let dy = -REACH; dy <= REACH; dy++) {
    for (let dx = -REACH; dx <= REACH; dx++) {
      let sum = 0;
      for (let i = 0; i < pts.length; i += 2) {
        const x = pts[i] + dx, y = pts[i + 1] + dy;
        if (x >= 0 && x < W && y >= 0 && y < H) sum += dark[y * W + x];
      }
      total += sum; tried++;
      // Ties go to the smaller move.
      if (sum > best || (sum === best && Math.abs(dx) + Math.abs(dy) < Math.abs(bestDx) + Math.abs(bestDy))) {
        best = sum; bestDx = dx; bestDy = dy;
      }
    }
  }

  if (best < (total / tried) * 1.3) return { dx: 0, dy: 0 };
  return { dx: bestDx / s, dy: bestDy / s };
}

/**
 * The slip image with its corrections drawn on, as a canvas the same size as
 * the stored image. `img` is the decoded stored image. Montserrat must already
 * be loaded (see fontsReady) or the figures come out in a fallback face.
 */
export function amendedCanvas(img, slip, overlay = overlayOf(slip)) {
  const canvas = document.createElement('canvas');
  canvas.width = img.naturalWidth || img.width;
  canvas.height = img.naturalHeight || img.height;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
  if (!overlay) return canvas;

  const s = canvas.width / PAGE.w;
  const p = makePainter(ctx, s);
  const m = slip.meta || {};
  const F = FIELDS;

  const exact = isExact(slip);
  // How far past each box the patch reaches. A photographed box is never
  // exactly where the print file says, so the patch swallows its old border
  // and a fresh one is drawn; on an app-drawn slip a hair is enough.
  const bleed = exact ? 0.5 : 2;
  const paper = exact ? '#FFFFFF' : samplePaper(ctx, s, overlay);
  const wipe = (x0, y0, x1, y1) =>
    p.rect(x0 - bleed, y0 - bleed, x1 + bleed, y1 + bleed, { fill: paper });
  const wipeBox = (b) => wipe(b.x0, b.y0, b.x1, b.y1);

  ctx.save();
  ctx.translate((overlay.dx || 0) * s, (overlay.dy || 0) * s);

  if (overlay.date) {
    wipe(F.dateCells[0].x0, F.row1.y0, F.dateCells[F.dateCells.length - 1].x1, F.row1.y1);
    drawDateCells(p, slip.date);
  }
  if (overlay.time) {
    wipe(F.timeFrom.x0, F.row1.y0, F.timeTo.x1, F.row1.y1);
    drawTimes(p, m.timeFrom, m.timeTo);
    // Only when there is a figure to put there: wiping a handwritten "1.5"
    // and leaving the box empty would be worse than leaving it alone.
    if (m.hours) {
      wipeBox(F.hours);
      drawBoxText(p, ctx, s, F.hours, String(m.hours));
    }
  }
  if (overlay.subject) {
    wipeBox(F.subject);
    drawBoxText(p, ctx, s, F.subject, m.subject);
  }
  if (overlay.student) {
    wipeBox(F.student);
    drawBoxText(p, ctx, s, F.student, m.student);
  }

  ctx.restore();
  return canvas;
}

/* Rendering a patched slip means decoding a few hundred KB of JPEG, so each
   result is kept until the slip's details change. */
const cache = new Map();

const signature = (slip) => {
  const m = slip.meta || {};
  return JSON.stringify([slip.date, m.timeFrom, m.timeTo, m.hours, m.subject, m.student,
    m.overlay, (slip.image || '').length]);
};

/**
 * The image to show, share or print for a slip: the stored one, or — if the
 * slip has been corrected — the stored one with the correction drawn over it.
 */
export async function outputImage(slip) {
  const overlay = overlayOf(slip);
  if (!overlay) return slip.image;

  const sig = signature(slip);
  const hit = cache.get(slip.id);
  if (hit && hit.sig === sig) return hit.url;

  await fontsReady();
  const img = await loadImage(slip.image);
  const url = amendedCanvas(img, slip, overlay).toDataURL('image/jpeg', 0.92);
  cache.set(slip.id, { sig, url });
  return url;
}
