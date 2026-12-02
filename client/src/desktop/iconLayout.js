/**
 * =============================================================================
 * desktop/iconLayout.js — Where each desktop icon sits (drag to move)
 * =============================================================================
 * The desktop is an invisible grid of cells (one icon each), starting at the
 * top-left. With nothing saved the icons fill it column by column in APPS
 * order — the same columns the desktop always had. Dragging an icon
 * (Desktop.jsx) drops it into the nearest cell; if another icon is there the
 * two swap. The layout is saved per person with their other preferences
 * (prefs.icons = { appId: [col, row] }, server: services/prefs.js), so it
 * follows them to another computer.
 *
 * A saved cell that doesn't fit this screen (smaller window, other computer),
 * or an app added since the layout was saved, goes into the first free cell —
 * nothing is ever lost off-screen.
 * Phones ("compact", < 760 px) keep their home-screen grid and don't drag.
 * =============================================================================
 */

export const PAD = 16; // gap between the desktop's edge and the first cell
export const CELL_W = 104; // icon 96 px + 8 px gap
export const CELL_H = 118; // icon 114 px + 4 px gap

/** How many columns / rows of cells fit an area of w × h pixels. */
export function gridSize(w, h) {
  return {
    cols: Math.max(1, Math.floor((w - 2 * PAD + 8) / CELL_W)),
    rows: Math.max(1, Math.floor((h - 2 * PAD + 4) / CELL_H)),
  };
}

/**
 * Every app → its cell { [appId]: [col, row] }.
 * saved = prefs.icons (may be empty); apps = APPS (their order = default order).
 */
export function placeIcons(apps, saved, cols, rows) {
  const out = {};
  const taken = new Set();
  const key = (c, r) => `${c},${r}`;
  // 1. Saved cells that still fit (first one wins if two ever clash).
  for (const app of apps) {
    const cell = saved?.[app.id];
    if (!cell || cell[0] >= cols || cell[1] >= rows || taken.has(key(cell[0], cell[1]))) continue;
    out[app.id] = [cell[0], cell[1]];
    taken.add(key(cell[0], cell[1]));
  }
  // 2. Everything else: the first free cell, column by column.
  let c = 0;
  let r = 0;
  for (const app of apps) {
    if (out[app.id]) continue;
    while (taken.has(key(c, r))) {
      r += 1;
      if (r >= rows) {
        r = 0;
        c += 1;
      }
    }
    out[app.id] = [c, r];
    taken.add(key(c, r));
  }
  return out;
}

/** A cell → its top-left pixel inside the desktop area. */
export const cellToPx = ([c, r]) => ({ left: PAD + c * CELL_W, top: PAD + r * CELL_H });

/** A pixel top-left → the nearest cell on the grid. */
export function pxToCell(left, top, cols, rows) {
  const c = Math.round((left - PAD) / CELL_W);
  const r = Math.round((top - PAD) / CELL_H);
  return [Math.min(Math.max(c, 0), cols - 1), Math.min(Math.max(r, 0), rows - 1)];
}
