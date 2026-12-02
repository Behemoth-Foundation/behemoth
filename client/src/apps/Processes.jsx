/**
 * =============================================================================
 * apps/Processes.jsx — Running processes, like a task manager
 * =============================================================================
 * GET /api/system/processes every 3 s (Pause stops it, e.g. while reading).
 *   - search: name, command, user or PID
 *   - "Only <deploy user>": hide root / system processes
 *   - sort: click a column header (again = reverse)
 *   - click a row: its full command line
 *   - End: ask the process to stop (TERM) or force it (KILL) — 2FA-confirmed
 *     by the server. Processes Behemoth can't touch are marked instead:
 *     Behemoth itself and the PM2 daemon (lock), and other users'
 *     processes (Behemoth runs as Behemoth's user; use Services for nginx
 *     and friends).
 * Only the first 300 matching rows are drawn — search to narrow it down.
 * =============================================================================
 */

import { useMemo, useState } from 'react';
import { useOpenRequest } from '../lib/openRequest.js';
import { GlassTextField, GlassCheckbox } from 'glassparency';
import usePoll from '../lib/usePoll.js';
import { api } from '../lib/api.js';
import { bytes, since } from '../lib/format.js';
import GlassButton from '../components/GlassButton.jsx';
import ConfirmPanel from '../components/ConfirmPanel.jsx';
import Icon from '../components/Icon.jsx';
import styles from './Processes.module.css';

const MAX_ROWS = 300;
const COLUMNS = [
  { key: 'pid', label: 'PID', num: true },
  { key: 'name', label: 'Name' },
  { key: 'user', label: 'User' },
  { key: 'cpu', label: 'CPU', num: true },
  { key: 'rss', label: 'Memory', num: true },
  { key: 'startedAt', label: 'Running for', num: true, reverse: true },
];

export default function Processes() {
  const [paused, setPaused] = useState(false);
  const { data, error, refresh } = usePoll('/system/processes', 3000, { paused });
  const [query, setQuery] = useState('');
  // Search → "show this process": filter the list to it.
  useOpenRequest('processes', (r) => setQuery(r.q || ''));
  const [mineOnly, setMineOnly] = useState(false);
  const [sort, setSort] = useState({ key: 'cpu', desc: true });
  const [open, setOpen] = useState(null); // pid whose command line is shown
  const [ending, setEnding] = useState(null); // process being ended
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState('');
  const [notice, setNotice] = useState('');

  const rows = useMemo(() => {
    if (!data) return [];
    const q = query.trim().toLowerCase();
    let list = data.processes;
    if (mineOnly) list = list.filter((p) => p.user === data.consoleUser);
    if (q) list = list.filter((p) => String(p.pid) === q || p.name.toLowerCase().includes(q) || p.command.toLowerCase().includes(q) || p.user.toLowerCase().includes(q));
    const col = COLUMNS.find((c) => c.key === sort.key);
    const dir = (sort.desc ? -1 : 1) * (col?.reverse ? -1 : 1);
    return [...list].sort((a, b) => {
      const x = a[sort.key] ?? -1;
      const y = b[sort.key] ?? -1;
      return (typeof x === 'string' ? x.localeCompare(y) : x - y) * dir;
    });
  }, [data, query, mineOnly, sort]);

  const toggleSort = (key) => setSort((s) => ({ key, desc: s.key === key ? !s.desc : key !== 'name' && key !== 'user' }));

  const send = async (signal) => {
    setBusy(true);
    setActionError('');
    try {
      await api.post(`/system/processes/${ending.pid}/signal`, { signal });
      setNotice(`${signal === 'KILL' ? 'Forced' : 'Asked'} ${ending.name} (PID ${ending.pid}) to stop.`);
      setEnding(null);
      refresh();
    } catch (err) {
      if (!err.cancelled) setActionError(err.message);
    } finally {
      setBusy(false);
    }
  };

  if (error && !data) return <p className={`error-text ${styles.pad}`}>{error}</p>;
  if (!data) return <p className={styles.pad}>Loading…</p>;

  return (
    <div className={styles.wrap}>
      <div className={styles.toolbar}>
        <GlassTextField
          className={`glass-field ${styles.search}`}
          icon={<Icon name="search" />}
          clearable
          type="search"
          placeholder="Search name, command, user or PID…"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          aria-label="Search processes"
        />
        <GlassCheckbox checked={mineOnly} onChange={setMineOnly}>
          Only {data.consoleUser}
        </GlassCheckbox>
        <GlassButton variant="neutral" onClick={() => setPaused((p) => !p)} aria-pressed={paused}>
          <Icon name={paused ? 'play' : 'pause'} /> {paused ? 'Resume' : 'Pause'}
        </GlassButton>
      </div>

      <p className={styles.status}>
        {rows.length} of {data.processes.length} processes
        {rows.length > MAX_ROWS && ` · showing the first ${MAX_ROWS} — search to narrow it down`}
        {paused ? ' · paused' : ' · refreshes every 3 s'}
        {notice && <span className={styles.notice}> · {notice}</span>}
      </p>

      <div className={styles.tableWrap}>
        <table className={styles.table}>
          <thead>
            <tr>
              {COLUMNS.map((c) => (
                <th key={c.key} className={c.num ? styles.num : ''} aria-sort={sort.key === c.key ? (sort.desc ? 'descending' : 'ascending') : undefined}>
                  <button type="button" className={styles.sortBtn} onClick={() => toggleSort(c.key)}>
                    {c.label}
                    {sort.key === c.key && <Icon name={sort.desc ? 'chevronDown' : 'chevronUp'} size={12} />}
                  </button>
                </th>
              ))}
              <th aria-label="Actions" />
            </tr>
          </thead>
          <tbody>
            {rows.slice(0, MAX_ROWS).map((p) => {
              const othersUser = p.user !== data.consoleUser;
              return [
                <tr key={p.pid} className={open === p.pid ? styles.rowOpen : ''} onClick={() => setOpen((o) => (o === p.pid ? null : p.pid))}>
                  <td className={`${styles.num} ${styles.mono}`}>{p.pid}</td>
                  <td className={styles.name} title={p.command}>
                    {p.name}
                  </td>
                  <td className={othersUser ? styles.muted : ''}>{p.user}</td>
                  <td className={`${styles.num} ${p.cpu >= 50 ? styles.hot : ''}`}>{p.cpu == null ? '…' : `${p.cpu.toFixed(1)}%`}</td>
                  <td className={styles.num}>
                    {bytes(p.rss)} <span className={styles.muted}>{p.mem.toFixed(1)}%</span>
                  </td>
                  <td className={`${styles.num} ${styles.muted}`}>{since(p.startedAt)}</td>
                  <td className={styles.actions} onClick={(e) => e.stopPropagation()}>
                    {p.protected ? (
                      <span className={styles.lock} title="Behemoth and the PM2 daemon can't be ended from here">
                        <Icon name="lock" size={14} />
                      </span>
                    ) : (
                      <GlassButton
                        variant="small"
                        onClick={() => (setEnding(p), setActionError(''))}
                        disabled={othersUser}
                        title={othersUser ? `Runs as ${p.user} — Behemoth can only end ${data.consoleUser}'s processes` : 'End this process'}
                      >
                        End
                      </GlassButton>
                    )}
                  </td>
                </tr>,
                open === p.pid && (
                  <tr key={`${p.pid}-cmd`} className={styles.cmdRow}>
                    <td colSpan={COLUMNS.length + 1}>
                      <code>{p.command}</code>
                      <span className={styles.muted}> · parent PID {p.ppid}</span>
                    </td>
                  </tr>
                ),
              ];
            })}
          </tbody>
        </table>
      </div>

      {ending && (
        <ConfirmPanel
          title={`End ${ending.name}?`}
          text={`PID ${ending.pid} · ${ending.user} · ${ending.command.slice(0, 200)}`}
          warning={/node|pm2|mongo|nginx/i.test(ending.command) ? "This looks like part of an app, Behemoth or the web server. If it's managed by PM2 it will usually be restarted; use the Services window to restart apps cleanly." : undefined}
          actions={[
            { label: 'Ask to stop', onClick: () => send('TERM') },
            { label: 'Force stop', variant: 'danger', onClick: () => send('KILL') },
          ]}
          busy={busy}
          error={actionError}
          onCancel={() => setEnding(null)}
        />
      )}
    </div>
  );
}
