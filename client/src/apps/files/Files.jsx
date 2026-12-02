/**
 * =============================================================================
 * apps/files/Files.jsx — The Files app (the server's whole disk)
 * =============================================================================
 *   sidebar   places (Whole disk, Behemoth, Logs, /etc, Web files) and the
 *             Recycle Bin (GlassSidebar)
 *   toolbar   back / forward / up, the path as clickable crumbs (click the
 *             empty part to type a path), filter, New folder, Upload,
 *             list / icon view
 *   folder    sortable list (or icons): name, size, modified, permissions,
 *             owner. Double-click a folder to open it, a file to view / edit
 *             it (FileViewer). Right-click (or the ⋯ button) for: Open,
 *             Download, Rename, Permissions, Copy path, Delete.
 *             Keys: Enter open · F2 rename · Delete delete · Backspace up.
 *   upload    drop files on the folder, or Upload → each one streams up with
 *             a progress bar (asks for a 2FA code first if needed).
 *   delete    goes to the Recycle Bin (kept 7 days); you type the name to
 *             confirm. Locked items (private keys…) show a lock and can't be
 *             opened; read-only ones can be viewed but not changed.
 * Every change is checked by the server (rules + 2FA) and audited.
 * =============================================================================
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useOpenRequest } from '../../lib/openRequest.js';
import { GlassCheckbox, GlassProgress, GlassSidebar, GlassTextField } from 'glassparency';
import { api, askStepUp } from '../../lib/api.js';
import { bytes } from '../../lib/format.js';
import GlassButton from '../../components/GlassButton.jsx';
import GlassSelect from '../../components/GlassSelect.jsx';
import Icon from '../../components/Icon.jsx';
import FileViewer, { isImage, rawUrl } from './FileViewer.jsx';
import RecycleBin from './RecycleBin.jsx';
import styles from './Files.module.css';

const BIN = '__bin__';
const PLACE_ICONS = { disk: 'disk', app: 'folder', home: 'home', logs: 'fileText', settings: 'settings', web: 'globe' };
const VIEW_KEY = 'behemoth.files.view';

const iconFor = (e) => (e.type === 'dir' ? 'folder' : e.type === 'link' ? 'link' : isImage(e.name) ? 'image' : /\.(txt|log|conf|json|js|jsx|ya?ml|env|md|sh|ini|cfg|html|css|xml|service)$/i.test(e.name) ? 'fileText' : 'file');
const when = (ms) => (ms ? new Date(ms).toLocaleString([], { year: 'numeric', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) : '—');
const parentOf = (p) => (p === '/' ? null : p.replace(/\/[^/]+$/, '') || '/');
const join = (dir, name) => (dir === '/' ? `/${name}` : `${dir}/${name}`);

function readView() {
  try {
    return localStorage.getItem(VIEW_KEY) === 'grid' ? 'grid' : 'list';
  } catch {
    return 'list';
  }
}

/** Upload one file with a progress callback (XHR: fetch can't report upload progress). */
function uploadFile(dir, file, overwrite, onProgress) {
  const send = () =>
    new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      xhr.open('PUT', `/api/files/upload?dir=${encodeURIComponent(dir)}&name=${encodeURIComponent(file.name)}${overwrite ? '&overwrite=1' : ''}`);
      xhr.setRequestHeader('Content-Type', 'application/octet-stream');
      xhr.upload.onprogress = (e) => e.lengthComputable && onProgress(e.loaded / e.total);
      xhr.onload = () => {
        let body = {};
        try {
          body = JSON.parse(xhr.responseText || '{}');
        } catch {
          /* keep {} */
        }
        if (xhr.status < 400) return resolve(body);
        return reject(Object.assign(new Error(body.error || `Upload failed (${xhr.status})`), { status: xhr.status, code: body.code }));
      };
      xhr.onerror = () => reject(new Error('Upload failed (network).'));
      xhr.send(file);
    });
  return send().catch(async (err) => {
    // Needs a fresh 2FA code → ask, then send again once.
    if (err.code === 'STEP_UP_REQUIRED' && (await askStepUp())) return send();
    throw err;
  });
}

export default function Files() {
  const [mode, setMode] = useState(null);
  const [places, setPlaces] = useState([]);
  const [cwd, setCwd] = useState(null); // folder path, or BIN
  const [hist, setHist] = useState({ back: [], fwd: [] });
  const [listing, setListing] = useState(null);
  const [error, setError] = useState('');
  const [filter, setFilter] = useState('');
  const [sort, setSort] = useState({ key: 'name', desc: false });
  const [view, setView] = useState(readView);
  const [selected, setSelected] = useState(null); // path
  const [menu, setMenu] = useState(null); // { x, y, entry }
  const [dialog, setDialog] = useState(null); // { kind, entry }
  const [opened, setOpened] = useState(null); // entry in FileViewer
  const [uploads, setUploads] = useState([]); // [{ name, progress, error }]
  const [editingPath, setEditingPath] = useState(false);
  const [dragOver, setDragOver] = useState(false);
  const fileInput = useRef(null);
  const bodyRef = useRef(null);

  // Search → "show this file": open its folder (a folder: open it) and
  // filter the listing to its name. wantFilter is applied after the folder
  // change clears the filter (effect below); wantDir waits for start-up.
  const wantDir = useRef(null);
  const wantFilter = useRef('');
  useOpenRequest('files', (r) => {
    const dir = r.type === 'dir' ? r.path : r.path.slice(0, r.path.lastIndexOf('/')) || '/';
    wantFilter.current = r.type === 'dir' ? '' : r.path.slice(r.path.lastIndexOf('/') + 1);
    if (cwd) {
      if (dir === cwd) setFilter(wantFilter.current);
      else go(dir);
    } else wantDir.current = dir;
  });

  // ---- Start: mode + places, open Behemoth's folder --------------------------
  useEffect(() => {
    // `live`: a load that's been superseded (React runs effects twice in
    // development) must not overwrite the folder Search asked for.
    let live = true;
    Promise.all([api.get('/files/mode'), api.get('/files/places')])
      .then(([m, p]) => {
        if (!live) return;
        setMode(m);
        setPlaces(p.places);
        setCwd(wantDir.current || p.places.find((x) => x.icon === 'app')?.path || '/');
        wantDir.current = null;
      })
      .catch((e) => live && setError(e.message));
    return () => {
      live = false;
    };
  }, []);

  const load = useCallback(async (dir) => {
    if (!dir || dir === BIN) return;
    setError('');
    try {
      setListing(await api.get(`/files/list?path=${encodeURIComponent(dir)}`));
    } catch (err) {
      setError(err.message);
      setListing(null);
    }
  }, []);

  useEffect(() => {
    setSelected(null);
    setFilter(wantFilter.current); // '' unless Search asked for a name
    wantFilter.current = '';
    load(cwd);
  }, [cwd, load]);

  const go = (dir) => {
    if (!dir || dir === cwd) return;
    setHist((h) => ({ back: cwd ? [...h.back, cwd] : h.back, fwd: [] }));
    setOpened(null);
    setCwd(dir);
  };
  const back = () =>
    setHist((h) => {
      if (!h.back.length) return h;
      const prev = h.back[h.back.length - 1];
      setCwd(prev);
      return { back: h.back.slice(0, -1), fwd: [cwd, ...h.fwd] };
    });
  const forward = () =>
    setHist((h) => {
      if (!h.fwd.length) return h;
      setCwd(h.fwd[0]);
      return { back: [...h.back, cwd], fwd: h.fwd.slice(1) };
    });

  const setViewSaved = (v) => {
    setView(v);
    try {
      localStorage.setItem(VIEW_KEY, v);
    } catch {
      /* fine */
    }
  };

  // ---- Entries shown -------------------------------------------------------------
  const entries = useMemo(() => {
    if (!listing) return [];
    const q = filter.trim().toLowerCase();
    const list = q ? listing.entries.filter((e) => e.name.toLowerCase().includes(q)) : listing.entries;
    const dir = sort.desc ? -1 : 1;
    return [...list].sort((a, b) => {
      // Folders first, like every file manager.
      const fa = a.type === 'dir' || a.targetType === 'dir';
      const fb = b.type === 'dir' || b.targetType === 'dir';
      if (fa !== fb) return fa ? -1 : 1;
      const x = a[sort.key] ?? '';
      const y = b[sort.key] ?? '';
      return (typeof x === 'number' && typeof y === 'number' ? x - y : String(x).localeCompare(String(y), undefined, { numeric: true })) * dir;
    });
  }, [listing, filter, sort]);

  const open = (e) => {
    if (e.locked) return;
    if (e.type === 'dir' || e.targetType === 'dir') go(e.path);
    else setOpened(e);
  };

  // ---- Actions ---------------------------------------------------------------------
  const [busy, setBusy] = useState(false);
  const [dialogError, setDialogError] = useState('');
  const runDialog = async (fn) => {
    setBusy(true);
    setDialogError('');
    try {
      await fn();
      setDialog(null);
      await load(cwd);
    } catch (err) {
      if (!err.cancelled) setDialogError(err.message);
    } finally {
      setBusy(false);
    }
  };

  const startUploads = async (fileList) => {
    if (!fileList?.length || !cwd || cwd === BIN) return;
    const items = [...fileList].map((f) => ({ file: f, name: f.name, progress: 0, error: '' }));
    setUploads(items.map(({ name, progress, error: e }) => ({ name, progress, error: e })));
    for (let i = 0; i < items.length; i += 1) {
      const f = items[i].file;
      const exists = listing?.entries.some((e) => e.name === f.name);
      // eslint-disable-next-line no-alert
      if (exists && !window.confirm(`"${f.name}" already exists here. Replace it?`)) {
        setUploads((u) => u.map((x, j) => (j === i ? { ...x, error: 'skipped' } : x)));
        continue;
      }
      try {
        await uploadFile(cwd, f, exists, (p) => setUploads((u) => u.map((x, j) => (j === i ? { ...x, progress: p } : x))));
        setUploads((u) => u.map((x, j) => (j === i ? { ...x, progress: 1 } : x)));
      } catch (err) {
        setUploads((u) => u.map((x, j) => (j === i ? { ...x, error: err.message } : x)));
      }
    }
    await load(cwd);
    setTimeout(() => setUploads((u) => (u.every((x) => x.progress === 1) ? [] : u)), 2500);
  };

  // ---- Keyboard ------------------------------------------------------------------------
  const onKeyDown = (e) => {
    if (dialog || opened || editingPath || e.target.tagName === 'INPUT') return;
    const entry = entries.find((x) => x.path === selected);
    if (e.key === 'Backspace' && listing?.parent) go(listing.parent);
    else if (!entry) return;
    else if (e.key === 'Enter') open(entry);
    else if (e.key === 'F2' && !entry.readOnly) setDialog({ kind: 'rename', entry });
    else if (e.key === 'Delete' && !entry.readOnly) setDialog({ kind: 'delete', entry });
    else return;
    e.preventDefault();
  };

  useEffect(() => {
    if (!menu) return undefined;
    const close = () => setMenu(null);
    window.addEventListener('pointerdown', close);
    window.addEventListener('keydown', close);
    return () => {
      window.removeEventListener('pointerdown', close);
      window.removeEventListener('keydown', close);
    };
  }, [menu]);

  const openMenu = (e, entry) => {
    e.preventDefault();
    e.stopPropagation();
    setSelected(entry.path);
    const box = bodyRef.current.getBoundingClientRect();
    setMenu({ x: Math.min(e.clientX - box.left, box.width - 200), y: Math.min(e.clientY - box.top, box.height - 260), entry });
  };

  if (!mode) return <p className={error ? `error-text ${styles.pad}` : styles.pad}>{error || 'Loading…'}</p>;

  const sidebarItems = [...places.map((p) => ({ id: p.path, label: p.name, icon: PLACE_ICONS[p.icon] || 'folder' })), { id: BIN, label: 'Recycle Bin', icon: 'trash' }];
  const activePlace = cwd === BIN ? BIN : [...places].sort((a, b) => b.path.length - a.path.length).find((p) => cwd && (cwd === p.path || cwd.startsWith(p.path === '/' ? '/' : `${p.path}/`)))?.path;
  const crumbs = cwd && cwd !== BIN ? cwd.split('/').filter(Boolean).map((part, i, all) => ({ name: part, path: `/${all.slice(0, i + 1).join('/')}` })) : [];
  const writable = listing && !listing.dir.readOnly;

  return (
    <div className={styles.wrap} onKeyDown={onKeyDown} tabIndex={-1}>
      <nav className={styles.sidebar} aria-label="Places">
        <GlassSelect className={styles.placeSelect} value={activePlace || ''} onChange={(e) => go(e.target.value)} aria-label="Place">
          {!activePlace && <option value="">{cwd}</option>}
          {sidebarItems.map((s) => (
            <option key={s.id} value={s.id}>
              {s.label}
            </option>
          ))}
        </GlassSelect>
        <GlassSidebar className={styles.placeList} value={Math.max(0, sidebarItems.findIndex((s) => s.id === activePlace))} onChange={(i) => go(sidebarItems[i].id)} aria-label="Places">
          {sidebarItems.map((s) => (
            <button key={s.id} type="button" data-gp-item className={`${styles.placeBtn} ${s.id === activePlace ? styles.placeActive : ''}`}>
              <Icon name={s.icon} size={15} /> {s.label}
            </button>
          ))}
        </GlassSidebar>
        {mode.mode !== 'helper' && (
          <p className={styles.modeNote}>
            <Icon name="warning" size={13} /> {mode.note}
          </p>
        )}
      </nav>

      <div className={styles.main} ref={bodyRef}>
        {cwd === BIN ? (
          <RecycleBin onRestored={(dir) => dir && go(dir)} />
        ) : opened ? (
          <FileViewer entry={opened} onClose={() => setOpened(null)} onSaved={() => load(cwd)} />
        ) : (
          <>
            <div className={styles.toolbar}>
              <div className={styles.nav}>
                <GlassButton variant="icon" onClick={back} disabled={!hist.back.length} aria-label="Back" title="Back">
                  <Icon name="arrowLeft" />
                </GlassButton>
                <GlassButton variant="icon" onClick={forward} disabled={!hist.fwd.length} aria-label="Forward" title="Forward">
                  <Icon name="arrowRight" />
                </GlassButton>
                <GlassButton variant="icon" onClick={() => go(listing?.parent)} disabled={!listing?.parent} aria-label="Up one folder" title="Up one folder (Backspace)">
                  <Icon name="arrowUp" />
                </GlassButton>
              </div>

              {editingPath ? (
                <form
                  className={styles.pathForm}
                  onSubmit={(e) => {
                    e.preventDefault();
                    const v = new FormData(e.currentTarget).get('p');
                    setEditingPath(false);
                    if (v) go(String(v).trim());
                  }}
                >
                  <GlassTextField name="p" className={`glass-field ${styles.mono}`} defaultValue={cwd} autoFocus onBlur={() => setEditingPath(false)} aria-label="Go to path" />
                </form>
              ) : (
                <div className={styles.crumbs} onClick={(e) => e.target === e.currentTarget && setEditingPath(true)} title="Click an empty spot to type a path">
                  <button type="button" className={styles.crumb} onClick={() => go('/')}>
                    /
                  </button>
                  {crumbs.map((c) => (
                    <span key={c.path} className={styles.crumbPart}>
                      <button type="button" className={styles.crumb} onClick={() => go(c.path)}>
                        {c.name}
                      </button>
                      <span className={styles.sep}>/</span>
                    </span>
                  ))}
                </div>
              )}

              <GlassTextField className={`glass-field ${styles.filter}`} icon={<Icon name="search" />} clearable type="search" placeholder="Filter" value={filter} onChange={(e) => setFilter(e.target.value)} aria-label="Filter this folder" />
              <GlassButton variant="icon" onClick={() => setDialog({ kind: 'mkdir' })} disabled={!writable} aria-label="New folder" title="New folder">
                <Icon name="folderPlus" />
              </GlassButton>
              <GlassButton variant="icon" onClick={() => fileInput.current.click()} disabled={!writable} aria-label="Upload files" title={`Upload files (max ${mode.uploadMaxMb} MB each)`}>
                <Icon name="upload" />
              </GlassButton>
              <input ref={fileInput} type="file" multiple hidden onChange={(e) => (startUploads(e.target.files), (e.target.value = ''))} />
              <GlassButton variant="icon" onClick={() => setViewSaved(view === 'list' ? 'grid' : 'list')} aria-label={view === 'list' ? 'Show icons' : 'Show list'} title={view === 'list' ? 'Show icons' : 'Show list'}>
                <Icon name={view === 'list' ? 'grid' : 'list'} />
              </GlassButton>
            </div>

            <div
              className={`${styles.folder} ${dragOver ? styles.dragOver : ''}`}
              onDragOver={(e) => {
                if (!writable || !e.dataTransfer.types.includes('Files')) return;
                e.preventDefault();
                setDragOver(true);
              }}
              onDragLeave={() => setDragOver(false)}
              onDrop={(e) => {
                e.preventDefault();
                setDragOver(false);
                if (writable) startUploads(e.dataTransfer.files);
              }}
              onClick={() => setSelected(null)}
            >
              {error && <p className={`error-text ${styles.pad}`}>{error}</p>}
              {listing && (
                <>
                  {listing.dir.readOnly && (
                    <p className={styles.readOnlyNote}>
                      <Icon name="lock" size={14} /> This folder is read-only in the console.
                    </p>
                  )}
                  {listing.truncated && <p className={styles.readOnlyNote}>Showing the first 5,000 of {listing.total} items — use Filter to find one.</p>}
                  {entries.length === 0 && <p className={styles.empty}>{filter ? 'Nothing matches.' : 'This folder is empty.'}</p>}

                  {view === 'list' ? (
                    <table className={styles.table}>
                      <thead>
                        <tr>
                          {[
                            ['name', 'Name'],
                            ['size', 'Size'],
                            ['mtime', 'Modified'],
                            ['mode', 'Permissions'],
                            ['owner', 'Owner'],
                          ].map(([k, label]) => (
                            <th key={k} className={k === 'size' ? styles.num : ''}>
                              <button type="button" className={styles.sortBtn} onClick={(e) => (e.stopPropagation(), setSort((s) => ({ key: k, desc: s.key === k ? !s.desc : k !== 'name' })))}>
                                {label}
                                {sort.key === k && <Icon name={sort.desc ? 'chevronDown' : 'chevronUp'} size={12} />}
                              </button>
                            </th>
                          ))}
                          <th aria-label="Actions" />
                        </tr>
                      </thead>
                      <tbody>
                        {entries.map((e) => (
                          <tr
                            key={e.path}
                            className={`${selected === e.path ? styles.sel : ''} ${e.locked ? styles.locked : ''}`}
                            onClick={(ev) => (ev.stopPropagation(), setSelected(e.path))}
                            onDoubleClick={() => open(e)}
                            onContextMenu={(ev) => openMenu(ev, e)}
                          >
                            <td>
                              {/* A div inside the cell: a flex <td> would leave the table layout. */}
                              <div className={styles.nameCell}>
                                <Icon name={e.locked ? 'key' : iconFor(e)} size={16} className={styles[`ic_${e.type}`]} />
                                <span className={styles.name}>{e.name}</span>
                                {e.type === 'link' && (
                                  <span className={styles.linkTarget} title={e.target}>
                                    <Icon name="arrowRight" size={11} /> {e.target}
                                  </span>
                                )}
                                {e.readOnly && !e.locked && <Icon name="lock" size={12} className={styles.muted} />}
                              </div>
                            </td>
                            <td className={`${styles.num} ${styles.muted}`}>{e.type === 'file' ? bytes(e.size) : ''}</td>
                            <td className={styles.muted}>{when(e.mtime)}</td>
                            <td className={`${styles.mono} ${styles.muted}`}>{e.mode}</td>
                            <td className={styles.muted}>
                              {e.owner}:{e.group}
                            </td>
                            <td className={styles.rowMenu}>
                              <GlassButton variant="small" aria-label={`Actions for ${e.name}`} onClick={(ev) => openMenu(ev, e)}>
                                <Icon name="more" size={14} />
                              </GlassButton>
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  ) : (
                    <div className={styles.grid}>
                      {entries.map((e) => (
                        <button
                          key={e.path}
                          type="button"
                          className={`${styles.tile} ${selected === e.path ? styles.sel : ''} ${e.locked ? styles.locked : ''}`}
                          onClick={(ev) => (ev.stopPropagation(), setSelected(e.path))}
                          onDoubleClick={() => open(e)}
                          onContextMenu={(ev) => openMenu(ev, e)}
                          title={e.path}
                        >
                          {isImage(e.name) && !e.locked && e.size < 4 * 1024 * 1024 ? (
                            <img className={styles.thumb} src={rawUrl(e.path)} alt="" loading="lazy" />
                          ) : (
                            <Icon name={e.locked ? 'key' : iconFor(e)} size={34} strokeWidth={1.5} className={styles[`ic_${e.type}`]} />
                          )}
                          <span className={styles.tileName}>{e.name}</span>
                        </button>
                      ))}
                    </div>
                  )}
                </>
              )}
            </div>

            {uploads.length > 0 && (
              <div className={styles.uploads}>
                {uploads.map((u) => (
                  <div key={u.name} className={styles.upload}>
                    <span className={styles.uploadName}>{u.name}</span>
                    {u.error ? <span className="error-text">{u.error}</span> : <GlassProgress value={u.progress} className={styles.uploadBar} aria-label={`Uploading ${u.name}`} />}
                  </div>
                ))}
              </div>
            )}
          </>
        )}

        {menu && (
          <div className={styles.menu} style={{ left: menu.x, top: menu.y }} onPointerDown={(e) => e.stopPropagation()} role="menu">
            {[
              { label: menu.entry.type === 'dir' ? 'Open' : 'Open / Edit', icon: 'folder', on: () => open(menu.entry), off: menu.entry.locked },
              { label: 'Download', icon: 'download', on: () => window.open(rawUrl(menu.entry.path, true), '_blank', 'noopener'), off: menu.entry.locked || menu.entry.type !== 'file' },
              { label: 'Rename', icon: 'edit', on: () => setDialog({ kind: 'rename', entry: menu.entry }), off: menu.entry.readOnly },
              { label: 'Permissions', icon: 'key', on: () => setDialog({ kind: 'chmod', entry: menu.entry }), off: menu.entry.readOnly || menu.entry.type === 'link' },
              { label: 'Copy path', icon: 'copy', on: () => navigator.clipboard?.writeText(menu.entry.path) },
              { label: 'Delete', icon: 'trash', on: () => setDialog({ kind: 'delete', entry: menu.entry }), off: menu.entry.readOnly, danger: true },
            ].map((it) => (
              <button
                key={it.label}
                type="button"
                role="menuitem"
                className={`${styles.menuItem} ${it.danger ? styles.menuDanger : ''}`}
                disabled={it.off}
                onClick={() => {
                  setMenu(null);
                  setDialogError('');
                  it.on();
                }}
              >
                <Icon name={it.icon} size={14} /> {it.label}
              </button>
            ))}
          </div>
        )}

        {dialog && (
          <Dialog
            dialog={dialog}
            cwd={cwd}
            busy={busy}
            error={dialogError}
            onCancel={() => (setDialog(null), setDialogError(''))}
            onRun={runDialog}
          />
        )}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------------
// The small dialogs: new folder, rename, permissions, delete
// ---------------------------------------------------------------------------------
const BITS = [
  ['Owner', 6],
  ['Group', 3],
  ['Everyone', 0],
];

function Dialog({ dialog, cwd, busy, error, onCancel, onRun }) {
  const { kind, entry } = dialog;
  const [name, setName] = useState(kind === 'rename' ? entry.name : '');
  const [mode, setMode] = useState(kind === 'chmod' ? parseInt(entry.mode, 8) : 0);
  const [confirm, setConfirm] = useState('');

  let title;
  let body;
  let action;
  let danger = false;
  if (kind === 'mkdir') {
    title = 'New folder';
    body = <GlassTextField className="glass-field" autoFocus placeholder="Folder name" value={name} onChange={(e) => setName(e.target.value)} aria-label="Folder name" />;
    action = { label: 'Create', disabled: !name.trim(), run: () => api.post('/files/mkdir', { dir: cwd, name: name.trim() }) };
  } else if (kind === 'rename') {
    title = `Rename ${entry.name}`;
    body = <GlassTextField className="glass-field" autoFocus value={name} onChange={(e) => setName(e.target.value)} aria-label="New name" />;
    action = { label: 'Rename', disabled: !name.trim() || name === entry.name, run: () => api.post('/files/rename', { path: entry.path, newName: name.trim() }) };
  } else if (kind === 'chmod') {
    title = `Permissions — ${entry.name}`;
    const octal = (mode & 0o7777).toString(8).padStart(4, '0');
    body = (
      <div className={styles.chmod}>
        <table>
          <thead>
            <tr>
              <th />
              <th>Read</th>
              <th>Write</th>
              <th>{entry.type === 'dir' ? 'Open' : 'Run'}</th>
            </tr>
          </thead>
          <tbody>
            {BITS.map(([who, shift]) => (
              <tr key={who}>
                <th>{who}</th>
                {[4, 2, 1].map((bit) => (
                  <td key={bit}>
                    <GlassCheckbox checked={Boolean(mode & (bit << shift))} onChange={(on) => setMode((m) => (on ? m | (bit << shift) : m & ~(bit << shift)))} aria-label={`${who} ${bit === 4 ? 'read' : bit === 2 ? 'write' : 'run'}`} />
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
        <p className={styles.panelText}>
          <code>{octal}</code> · owner {entry.owner}, group {entry.group}
        </p>
      </div>
    );
    action = { label: 'Apply', disabled: octal === entry.mode, run: () => api.post('/files/chmod', { path: entry.path, mode: octal }) };
  } else {
    title = `Delete ${entry.name}?`;
    danger = true;
    body = (
      <>
        <p className={styles.panelText}>
          It goes to the Recycle Bin and is kept for 7 days. {entry.type === 'dir' && 'Everything inside the folder goes with it.'} Type <strong>{entry.name}</strong> to confirm.
        </p>
        <GlassTextField className="glass-field" autoFocus value={confirm} onChange={(e) => setConfirm(e.target.value)} aria-label="Type the name to confirm" />
      </>
    );
    action = { label: 'Delete', disabled: confirm !== entry.name, run: () => api.post('/files/delete', { path: entry.path }) };
  }

  return (
    <div className={styles.overlay}>
      <form
        className={styles.panel}
        role="dialog"
        aria-modal="true"
        aria-label={title}
        onSubmit={(e) => {
          e.preventDefault();
          if (!action.disabled && !busy) onRun(action.run);
        }}
      >
        <h3 className={styles.panelTitle}>{title}</h3>
        {body}
        {error && <p className="error-text">{error}</p>}
        <div className={styles.panelActions}>
          <GlassButton variant="ghost" onClick={onCancel} disabled={busy}>
            Cancel
          </GlassButton>
          <GlassButton type="submit" variant={danger ? 'danger' : 'primary'} disabled={action.disabled || busy}>
            {busy ? 'Working…' : action.label}
          </GlassButton>
        </div>
      </form>
    </div>
  );
}
