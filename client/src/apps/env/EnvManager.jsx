/**
 * =============================================================================
 * apps/env/EnvManager.jsx — The Environment Manager window
 * =============================================================================
 * Edits one .env file, picked with the site picker at the left of the
 * toolbar: Behemoth's own .env, or a site's (Sites app). A site's .env is
 * editable only when its .env.example is in Behemoth env syntax
 * (docs/env-syntax.md) — otherwise the window explains how to convert it.
 * A site's change is saved but the site is NOT restarted (that comes with
 * the Behemoth agent) — the result says so.
 *
 * Layout (like a settings app):
 *   toolbar   .env picker · search · History · "Review N changes"
 *   sidebar   the .env's sections (Server, Database, Security…), each with
 *             a dot when it has unsaved changes
 *   main      the section's settings (apps/env/EnvField.jsx), or every match
 *             when searching (name or description)
 *
 * Changes stay in this window until Review → Apply (apps/env/EnvApply.jsx),
 * which runs the server's backup → save → restart → health check →
 * roll-back job and shows its progress. Closing the window with unsaved
 * changes simply drops them — nothing is written until Apply.
 *
 * Behemoth's own .env: applying it RESTARTS Behemoth, so the job (kept
 * in Behemoth's memory) disappears mid-way. The window then reconnects:
 * it asks the History every few seconds until the backup made for this
 * change says how it went (applied by the new process, or rolled back by
 * the watchdog — server/src/services/envWatchdog.js).
 * =============================================================================
 */

import ServerCodeDialog from '../../components/ServerCodeDialog.jsx';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api } from '../../lib/api.js';
import { GlassSidebar, GlassTextField } from 'glassparency';
import EnvField from './EnvField.jsx';
import EnvApply from './EnvApply.jsx';
import EnvHistory from './EnvHistory.jsx';
import EnvAddSetting from './EnvAddSetting.jsx';
import { isSecretName, TARGET_NAME, SELF_TARGETS, DEFAULT_TARGET } from './envTypes.js';
import styles from './EnvManager.module.css';
import GlassButton from '../../components/GlassButton.jsx';
import Icon from '../../components/Icon.jsx';
import SitePicker from '../../components/SitePicker.jsx';
import GlassSelect from '../../components/GlassSelect.jsx';

const NEW_SECTION = 'New settings';
// Give up waiting for Behemoth to come back after this long (the
// watchdog rolls back after BEHEMOTH_RESTART_TIMEOUT_SEC, 60 s by default,
// and needs a moment more to restart it on the old settings).
const RECONNECT_GIVE_UP_MS = 180_000;
const TARGET_KEY = 'behemoth.env.target';

/** Last picked .env (per browser; storage may be blocked → Behemoth's own). */
function savedTarget() {
  try {
    const t = localStorage.getItem(TARGET_KEY);
    return t && /^(behemoth|site:[0-9a-f]{24})$/.test(t) ? t : DEFAULT_TARGET;
  } catch {
    return DEFAULT_TARGET;
  }
}

export default function EnvManager() {
  const [target, setTarget] = useState(savedTarget); // a server TARGETS id
  const [data, setData] = useState(null);
  const [loadError, setLoadError] = useState(''); // { message, code }
  const [section, setSection] = useState('');
  const [query, setQuery] = useState('');
  const [edits, setEdits] = useState({}); // key → new value | null (remove)
  // Brand-new settings added with "Add setting" (not in the .env yet). They
  // show in a "New settings" section and are written on Apply like any change.
  const [added, setAdded] = useState([]);
  const [panel, setPanel] = useState(null); // null | 'review' | 'history' | 'add'
  const [job, setJob] = useState(null);
  const [applyError, setApplyError] = useState('');
  const [starting, setStarting] = useState(false);
  const pollRef = useRef(null);

  const load = useCallback(async () => {
    try {
      const d = await api.get(`/env?target=${target}`);
      setData(d);
      setLoadError('');
      setSection((s) => (d.sections.some((x) => x.name === s) || s === NEW_SECTION ? s : d.sections[0]?.name || ''));
    } catch (err) {
      setLoadError({ message: err.message, code: err.code });
    }
  }, [target]);

  useEffect(() => {
    load();
    return () => clearTimeout(pollRef.current);
  }, [load]);

  /** The drop-down: switch .env (unsaved changes to the other one are dropped). */
  const switchTarget = (next) => {
    if (next === target) return;
    const pending = Object.keys(edits).length;
    // eslint-disable-next-line no-alert
    if (pending && !window.confirm(`Drop your ${pending} unsaved change${pending === 1 ? '' : 's'} to ${data?.label || TARGET_NAME[target] || 'this'}'s .env?`)) return;
    setEdits({});
    setAdded([]);
    setQuery('');
    setSection('');
    setPanel(null);
    setData(null);
    setLoadError('');
    setTarget(next);
    try {
      localStorage.setItem(TARGET_KEY, next);
    } catch {
      /* storage blocked — just not remembered */
    }
  };

  // The sections shown: "New settings" (if any were added) first, then the .env's.
  const sections = useMemo(() => {
    if (!data) return [];
    return added.length ? [{ name: NEW_SECTION, fields: added }, ...data.sections] : data.sections;
  }, [data, added]);

  // key → field (for the review list)
  const fieldsByKey = useMemo(() => {
    const m = {};
    sections.forEach((s) => s.fields.forEach((f) => (m[f.key] = f)));
    return m;
  }, [sections]);

  const changes = Object.entries(edits).map(([key, to]) => {
    const field = fieldsByKey[key];
    return { key, field, to, from: field.type === 'secret' ? (field.inFile ? 'secret' : undefined) : field.inFile ? field.value : undefined };
  });

  const setEdit = (key, value) => {
    setEdits((e) => {
      const next = { ...e };
      if (value === undefined) delete next[key];
      else next[key] = value;
      return next;
    });
    // Undo on a NEW setting = forget it altogether.
    if (value === undefined) setAdded((a) => a.filter((f) => f.key !== key));
  };

  /** "Add setting" → a pending new setting (written on Apply). */
  const addSetting = ({ key, value }) => {
    const field = {
      key,
      section: NEW_SECTION,
      description: "New — not in the .env yet. It's written at the end of the file when you Review → Apply.",
      note: '',
      example: '',
      type: isSecretName(key) ? 'secret' : 'text',
      options: null,
      danger: null,
      inFile: false,
      isNew: true,
      value: '',
      secretLength: 0,
    };
    setAdded((a) => [...a, field]);
    setEdits((e) => ({ ...e, [key]: value }));
    setSection(NEW_SECTION);
    setQuery('');
    setPanel(null);
  };

  /**
   * Behemoth is restarting for its own .env: wait for it, then read how
   * it went from the History (the backup made for this change).
   */
  const reconnect = useCallback((j) => {
    setJob({ ...j, status: 'restarting' });
    const since = Date.now();
    const tick = async () => {
      try {
        const { items } = await api.get(`/env/history?target=${DEFAULT_TARGET}`, { background: true });
        const h = items.find((x) => x.id === j.backupId);
        if (h?.outcome && h.outcome !== 'restarting') {
          const extra = (h.watchdog || []).map((line) => ({ at: Date.parse(line.slice(0, 24)) || Date.now(), text: `Watchdog: ${line.slice(25)}`, level: 'warn' }));
          const ok = h.outcome === 'applied';
          setJob((cur) => ({
            ...cur,
            status: h.outcome,
            result: { recovered: h.recovered },
            finishedAt: Date.now(),
            steps: [...cur.steps, ...extra, ...(ok ? [{ at: Date.now(), text: 'Behemoth is back and running with the new settings', level: 'success' }] : [])],
          }));
          return;
        }
      } catch {
        /* still restarting (no answer / 502) — keep waiting */
      }
      if (Date.now() - since > RECONNECT_GIVE_UP_MS) {
        setJob((cur) => ({ ...cur, status: 'unknown', finishedAt: Date.now() }));
        return;
      }
      pollRef.current = setTimeout(tick, 2000);
    };
    pollRef.current = setTimeout(tick, 2500);
  }, []);

  // Poll a running job every second (background: doesn't count as activity).
  const poll = useCallback(
    (first) => {
      let last = first;
      const tick = async () => {
        try {
          const j = await api.get(`/env/jobs/${first.id}`, { background: true });
          last = j;
          setJob(j);
          if (j.status === 'running') pollRef.current = setTimeout(tick, 1000);
          else if (j.status === 'restarting') reconnect(j);
        } catch (err) {
          // Behemoth went away mid-job → it's restarting for its own .env.
          if (SELF_TARGETS.has(last.target) && last.backupId) reconnect(last);
          else if (SELF_TARGETS.has(last.target)) pollRef.current = setTimeout(tick, 1000);
          else setApplyError(err.message);
        }
      };
      tick();
    },
    [reconnect],
  );

  // A site on another server: saving needs its AGENT's code first.
  const [agentAsk, setAgentAsk] = useState(null); // { path, body }
  const jobStarted = (j) => {
    setJob(j);
    setPanel('review');
    poll(j);
  };

  const startJob = async (path, body) => {
    if (data?.agent && !body.agentCode) {
      setAgentAsk({ path, body });
      return;
    }
    setStarting(true);
    setApplyError('');
    try {
      jobStarted(await api.post(path, { ...body, target, version: data.version }));
    } catch (err) {
      if (!err.cancelled) {
        setApplyError(err.message);
        if (err.code === 'STALE') load();
      }
    } finally {
      setStarting(false);
    }
  };

  const apply = () => startJob('/env/apply', { changes: edits });

  const restore = (h) => {
    // eslint-disable-next-line no-alert
    const name = data?.label || TARGET_NAME[target] || 'this';
    if (!window.confirm(`Put back ${name}'s .env from ${new Date(h.at).toLocaleString()}?\n${data?.self === false ? `${name} isn't restarted — restart it yourself afterwards.` : `${name} will restart.`}`)) return;
    // The progress panel opens once the job has started (startJob); errors
    // show in the History panel.
    startJob('/env/restore', { id: h.id });
  };

  const done = async () => {
    const ok = job?.status === 'applied' || job?.status === 'saved';
    setPanel(null);
    setJob(null);
    setApplyError('');
    if (ok) {
      setEdits({});
      setAdded([]);
      setSection((s) => (s === NEW_SECTION ? '' : s));
    }
    await load();
  };

  const reveal = async (key) => (await api.post('/env/reveal', { target, key })).value;

  // The .env picker — also shown while loading / on an error, so you can
  // always switch to another one. '' = Behemoth itself; else a site id.
  const picker = (
    <SitePicker
      className={styles.targetSelect}
      self="Behemoth itself"
      value={target === DEFAULT_TARGET ? '' : target.replace(/^site:/, '')}
      onChange={(id) => switchTarget(id ? `site:${id}` : DEFAULT_TARGET)}
      disabled={Boolean(job)}
    />
  );

  if (loadError || !data) {
    return (
      <div className={styles.wrap}>
        <div className={styles.toolbar}>{picker}</div>
        {loadError?.code === 'NOT_SUPPORTED' ? (
          <NotSupported message={loadError.message} />
        ) : loadError ? (
          <p className={`error-text ${styles.pad}`}>{loadError.message}</p>
        ) : (
          <p className={styles.pad}>Loading settings…</p>
        )}
      </div>
    );
  }
  const who = data.label || TARGET_NAME[target] || 'the app';

  const q = query.trim().toLowerCase();
  const visible = q
    ? sections.flatMap((s) => s.fields.filter((f) => f.key.toLowerCase().includes(q) || f.description.toLowerCase().includes(q)))
    : sections.find((s) => s.name === section)?.fields || [];
  const dirtySections = new Set(Object.keys(edits).map((k) => fieldsByKey[k]?.section));

  return (
    <div className={styles.wrap}>
      <div className={styles.toolbar}>
        {picker}
        <GlassTextField
          className={`glass-field ${styles.search}`}
          icon={<Icon name="search" />}
          clearable
          type="search"
          placeholder="Search settings…"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          aria-label="Search settings"
        />
        <GlassButton variant="neutral" onClick={() => setPanel('add')}>
          <Icon name="plus" /> Add setting
        </GlassButton>
        <GlassButton variant="neutral" onClick={() => setPanel('history')}>
          <Icon name="history" /> History
        </GlassButton>
        <GlassButton disabled={!changes.length || data.busy} onClick={() => setPanel('review')}>
          {changes.length ? `Review ${changes.length} change${changes.length === 1 ? '' : 's'}` : 'No changes'}
        </GlassButton>
      </div>

      <div className={styles.body}>
        <nav className={styles.sidebar} aria-label="Sections">
          <GlassSelect className={styles.sectionSelect} value={section} onChange={(e) => (setSection(e.target.value), setQuery(''))} aria-label="Section">
            {sections.map((s) => (
              <option key={s.name} value={s.name}>
                {s.name}
              </option>
            ))}
          </GlassSelect>
          {/* Glassparency sidebar: a glass lens slides to the picked section
              (click a row, or press and drag along the list). */}
          <GlassSidebar
            className={styles.sectionList}
            value={Math.max(0, sections.findIndex((s) => s.name === section))}
            onChange={(i) => (setSection(sections[i].name), setQuery(''))}
            aria-label="Sections"
          >
            {sections.map((s) => (
              <button
                key={s.name}
                type="button"
                data-gp-item
                aria-current={!q && s.name === section ? 'page' : undefined}
                className={`${styles.sectionBtn} ${!q && s.name === section ? styles.sectionActive : ''} ${s.name === 'Not in .env.example' ? styles.sectionWarn : ''}`}
              >
                <span>{s.name}</span>
                {dirtySections.has(s.name) && <span className={styles.dot} aria-label="has changes" />}
              </button>
            ))}
          </GlassSidebar>
        </nav>

        <div className={styles.main}>
          <h3 className={styles.mainTitle}>{q ? `${visible.length} match${visible.length === 1 ? '' : 'es'} for "${query.trim()}"` : section}</h3>
          {data.problems?.length > 0 && (
            <div className={styles.notice}>
              <strong>{data.example}</strong> has {data.problems.length} line{data.problems.length === 1 ? '' : 's'} Behemoth doesn't understand (the other settings work as usual):
              <ul className={styles.problems}>
                {data.problems.slice(0, 8).map((p) => (
                  <li key={`${p.line}-${p.message}`}>
                    line {p.line}: {p.message}
                  </li>
                ))}
                {data.problems.length > 8 && <li>…and {data.problems.length - 8} more</li>}
              </ul>
            </div>
          )}
          {!q && section === 'Not in .env.example' && (
            <p className={styles.notice}>These settings are in the live .env but not in .env.example. {who} may not use them any more, or the example needs updating.</p>
          )}
          {visible.map((f) => (
            <EnvField key={f.key} field={f} edit={edits[f.key]} onEdit={(v) => setEdit(f.key, v)} onReveal={() => reveal(f.key)} />
          ))}
          <p className={styles.fileInfo}>
            {data.file} ·{' '}
            {data.restartMode === 'agent'
              ? `on ${data.agent?.name}: saving needs its agent code, then the agent restarts ${who}`
              : data.agent
                ? `on ${data.agent.name}: saving needs its agent code — restart ${who} yourself afterwards (no process is set for it in the Sites app)`
                : data.restartMode === 'docker'
                  ? `then ${who}'s container is restarted through Vessels (its compose stack runs "up", so changed settings are picked up)`
                : data.restartMode === 'site'
              ? `saved only — restart ${who} yourself afterwards (no automatic restart for sites on this server)`
              : data.restartMode === 'pm2'
                ? 'applies with pm2 reload'
                : data.restartMode === 'systemd'
                  ? 'applies with a restart (systemd)'
                  : data.restartMode === 'watch'
                    ? `${who} restarts by itself (nodemon)`
                    : `save only — restart ${who} yourself`}
            {data.drift.notInFile.length > 0 && ` · ${data.drift.notInFile.length} documented settings aren't in the file (${who} uses their defaults)`}
          </p>
        </div>
      </div>

      {agentAsk && (
        <ServerCodeDialog
          agent={data.agent?.name}
          title={`Save ${who}'s .env on ${data.agent?.name}?`}
          text={data.restartMode === 'agent' ? `The agent writes the file (keeping a backup there) and then restarts ${who}.` : `The agent writes the file (keeping a backup there). Restart ${who} yourself afterwards.`}
          confirmLabel="Save"
          onSubmit={(code) => api.post(agentAsk.path, { ...agentAsk.body, agentCode: code, target, version: data.version })}
          onDone={(j) => {
            setAgentAsk(null);
            jobStarted(j);
          }}
          onCancel={() => setAgentAsk(null)}
        />
      )}
      {panel === 'review' && (
        <EnvApply
          target={target}
          label={who}
          self={data.self !== false}
          changes={changes}
          job={job}
          error={applyError}
          busy={starting}
          onApply={apply}
          onClose={() => (setPanel(null), setApplyError(''))}
          onDone={done}
        />
      )}
      {panel === 'add' && (
        <EnvAddSetting
          exists={(k) => Boolean(fieldsByKey[k])}
          onAdd={addSetting}
          onGoTo={(k) => (setPanel(null), setQuery(k))}
          onClose={() => setPanel(null)}
        />
      )}
      {panel === 'history' && <EnvHistory target={target} label={who} self={data.self !== false} error={applyError} onRestore={restore} onClose={() => (setPanel(null), setApplyError(''))} />}
    </div>
  );
}

/**
 * The site's .env.example isn't in Behemoth env syntax (or there is none):
 * what that means and how to convert it (docs/env-syntax.md has the rest).
 */
function NotSupported({ message }) {
  return (
    <div className={`${styles.pad} ${styles.unsupported}`}>
      <p>
        <Icon name="warning" size={16} /> {message}
      </p>
      <p>
        To make it editable here, start the site's <code>.env.example</code> with <code># @behemoth-env 1</code> and describe each setting with decorators in the comments above it. The file stays a normal .env file — the app reads it as before:
      </p>
      <pre className={styles.sample}>{`# @behemoth-env 1

# --- Database ---
# Where the app keeps its data.
# @type=url @required @sensitive
# @danger="A wrong value stops the app from starting."
MONGODB_URI=mongodb://127.0.0.1:27017/shop

# @type=port
PORT=3000
# @type=enum(development,production)
NODE_ENV=production`}</pre>
      <p>
        Types: <code>string</code> <code>number</code> <code>boolean</code> <code>port</code> <code>url</code> <code>email</code> <code>enum(a,b,c)</code> · flags: <code>@sensitive</code> <code>@required</code> <code>@danger="…"</code> <code>@example=…</code> <code>@docs=https://…</code>. The full reference is docs/env-syntax.md in Behemoth's repository.
      </p>
    </div>
  );
}
