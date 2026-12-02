/**
 * =============================================================================
 * apps/deploy/Deploy.jsx — Deploy center (admins only)
 * =============================================================================
 * Sites:    each site's deploy configs — YOUR script, approved once into
 *           the server's root allow-list, then run with a server code
 *           (SiteDeploys.jsx → SitesTab).
 * Behemoth: Updates from signed releases (SiteDeploys.jsx → UpdatesPanel);
 *           what Behemoth runs from its git checkout (commit, or "pinned"
 *           after a roll-back), commits waiting, "Deploy" (Behemoth's
 *           deploy.sh — pull, build, restart, health check) and "Roll back
 *           to this" (deploy.sh --ref). A server without a git checkout
 *           (installed from a release) shows only Updates.
 * System:   Ubuntu updates waiting (security / other), "Install security
 *           updates" / "Install all updates", reboot needed? → reboot in N
 *           minutes (or cancel a planned one); Node.js version; outdated
 *           npm packages per project (update those in the code, then deploy).
 * History:  every site deploy / Behemoth deploy / roll-back / update / reboot — who, when, result,
 *           and the full log (live while it runs; Behemoth itself restarts
 *           during a deploy, the log carries on).
 * Every action asks for the server code (components/ServerCodeDialog.jsx).
 * Server: /api/ops… (routes/ops.js → services/ops.js → root ops helper).
 * =============================================================================
 */

import { useEffect, useRef, useState } from 'react';
import { GlassTabBar } from 'glassparency';
import { TAB_BAR_GLASS } from '../../glass.config.js';
import usePoll from '../../lib/usePoll.js';
import { api } from '../../lib/api.js';
import { useApp } from '../../App.jsx';
import GlassButton from '../../components/GlassButton.jsx';
import GlassSelect from '../../components/GlassSelect.jsx';
import Icon from '../../components/Icon.jsx';
import ServerCodeDialog from '../../components/ServerCodeDialog.jsx';
import { ago, when, whenSec } from '../soc/common.jsx';
import sec from '../soc/Security.module.css';
import s from '../soc/soc.module.css';
import d from './Deploy.module.css';
import { SitesTab, UpdatesPanel } from './SiteDeploys.jsx';

const KIND = { deploy: 'Deploy', rollback: 'Roll back', 'apt-security': 'Security updates', 'apt-all': 'All updates', reboot: 'Reboot', 'reboot-cancel': 'Reboot cancelled', run: 'Run job now', 'site-deploy': 'Site deploy', 'self-update': 'Behemoth update' };
const STATUS_CLASS = { success: 'pillOk', failed: 'pillBad', running: '' };

/** The helper isn't there / not set up → say why, once, at the top. */
function HelperNote({ helper }) {
  if (!helper) return null;
  if (!helper.available) return <p className={s.warnBox}>{helper.reason}</p>;
  if (!helper.totpEnrolled) return <p className={s.warnBox}>Server actions aren't set up yet: run deploy.sh once over SSH and scan the “Behemoth server actions” QR code it shows.</p>;
  if (helper.locked) return <p className={s.warnBox}>Too many wrong server codes — server actions are locked for up to 15 minutes.</p>;
  return null;
}

function DeployTab({ data, onAction }) {
  const g = data?.git;
  if (!g) return <p>Loading…</p>;
  // Installed from a release (no git checkout): Updates above is the way.
  if (!g.available) return <p className={`${sec.muted} ${s.small}`}>Git deploys: {g.reason}</p>;
  const pinned = !g.onBranch;
  return (
    <>
      <section className={s.panel}>
        <div className={s.row}>
          <div>
            <div className={`${sec.muted} ${s.small}`}>Behemoth runs</div>
            <strong className={sec.mono}>{g.head.short}</strong> {g.head.subject}
            <div className={`${sec.muted} ${s.small}`}>
              {g.head.author} · {when(g.head.date)} · {pinned ? <span className={`${s.pill} ${s.pillBad}`}>pinned (rolled back) — not following {g.branch}</span> : `on ${g.onBranch}`}
              {g.localChanges ? ` · ${g.localChanges} file(s) changed on the server (git pull will refuse)` : ''}
            </div>
          </div>
          <span className={s.spacer} />
          <GlassButton variant="primary" onClick={() => onAction({ kind: 'deploy', count: g.behind })}>
            <Icon name="upload" /> {pinned ? `Deploy latest ${g.branch}` : g.behind ? `Deploy ${g.behind} new commit${g.behind === 1 ? '' : 's'}` : 'Deploy again'}
          </GlassButton>
        </div>
        <p className={sec.meta}>
          {g.behind === 0 ? `Up to date with origin/${g.branch}.` : `${g.behind} commit(s) on origin not deployed yet.`}
          {g.ahead ? ` ${g.ahead} commit(s) here that origin doesn't have.` : ''} Checked {ago(g.fetchedAt)}
          {g.fetchError ? ` — fetch failed: ${g.fetchError}` : ''}
        </p>
      </section>

      {g.waiting.length > 0 && (
        <section className={s.panel}>
          <h4 className={s.panelTitle}>Waiting to be deployed</h4>
          <table className={sec.table}>
            <tbody>
              {g.waiting.map((c) => (
                <tr key={c.sha}>
                  <td className={sec.mono}>{c.short}</td>
                  <td>{c.subject}</td>
                  <td className={sec.muted}>{c.author}</td>
                  <td className={sec.muted} style={{ whiteSpace: 'nowrap' }}>
                    {when(c.date)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </section>
      )}

      <section className={s.panel}>
        <h4 className={s.panelTitle}>Roll back</h4>
        <p className={`${sec.muted} ${s.small}`} style={{ margin: 0 }}>
          Deploys exactly that commit (code, dependencies, build). Database changes are NOT undone. The next normal deploy returns to {g.branch}.
        </p>
        <table className={sec.table}>
          <tbody>
            {g.recent.map((c) => (
              <tr key={c.sha}>
                <td className={sec.mono}>{c.short}</td>
                <td>
                  {c.subject}
                  {c.sha === g.head.sha && <span className={`${s.pill} ${s.pillOk}`}> running now</span>}
                </td>
                <td className={sec.muted} style={{ whiteSpace: 'nowrap' }}>
                  {when(c.date)}
                </td>
                <td>
                  {c.sha !== g.head.sha && (
                    <GlassButton variant="ghost" onClick={() => onAction({ kind: 'rollback', commit: c })}>
                      Roll back to this
                    </GlassButton>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </section>
    </>
  );
}

function SystemTab({ data, onAction }) {
  const npm = usePoll('/ops/npm', 600_000);
  const [checking, setChecking] = useState(false);
  const u = data?.updates;
  const reboot = data?.helper?.reboot;
  const recheck = async () => {
    setChecking(true);
    try {
      await api.get('/ops/npm?refresh=1');
      npm.refresh();
    } finally {
      setChecking(false);
    }
  };
  return (
    <>
      <section className={s.panel}>
        <h4 className={s.panelTitle}>Ubuntu</h4>
        {!u ? (
          <p>Loading…</p>
        ) : !u.available ? (
          <p className={s.empty}>{u.reason}</p>
        ) : (
          <>
            <p className={sec.meta}>
              {u.packages.length ? `${u.packages.length} update(s) waiting — ${u.security} security` : 'Everything is up to date.'}
              {u.listsUpdatedAt ? ` · package lists from ${when(u.listsUpdatedAt)}` : ''}
            </p>
            <div className={s.row}>
              <GlassButton variant="primary" disabled={!u.security} onClick={() => onAction({ kind: 'apt', mode: 'security' })}>
                Install security updates
              </GlassButton>
              <GlassButton variant="ghost" disabled={!u.packages.length} onClick={() => onAction({ kind: 'apt', mode: 'all' })}>
                Install all updates
              </GlassButton>
            </div>
            {u.packages.length > 0 && (
              <details>
                <summary className={`${sec.muted} ${s.small}`}>Show the {u.packages.length} package(s)</summary>
                <table className={sec.table}>
                  <tbody>
                    {u.packages.map((p) => (
                      <tr key={p.name}>
                        <td className={sec.mono}>{p.name}</td>
                        <td className={sec.muted}>
                          {p.from} → {p.to}
                        </td>
                        <td>{p.security && <span className={`${s.pill} ${s.pillBad}`}>security</span>}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </details>
            )}
          </>
        )}
      </section>

      <section className={s.panel}>
        <h4 className={s.panelTitle}>Reboot</h4>
        <p className={sec.meta}>
          {u?.reboot?.required ? `Ubuntu needs a reboot to finish updates${u.reboot.packages.length ? ` (${u.reboot.packages.slice(0, 6).join(', ')})` : ''}.` : 'No reboot needed.'}
          {reboot ? ` A reboot is planned for ${when(reboot.scheduledAt)}.` : ''}
        </p>
        <div className={s.row}>
          {reboot ? (
            <GlassButton variant="ghost" onClick={() => onAction({ kind: 'reboot-cancel' })}>
              Cancel the planned reboot
            </GlassButton>
          ) : (
            <GlassButton variant={u?.reboot?.required ? 'danger' : 'ghost'} onClick={() => onAction({ kind: 'reboot' })}>
              Reboot the server…
            </GlassButton>
          )}
        </div>
        <p className={`${sec.muted} ${s.small}`} style={{ margin: 0 }}>
          Tip: schedule a maintenance window (Changes app) first, so “site down” alerts are muted while it restarts.
        </p>
      </section>

      <section className={s.panel}>
        <div className={s.row}>
          <h4 className={s.panelTitle} style={{ margin: 0 }}>
            Node.js + npm packages
          </h4>
          <span className={s.spacer} />
          <GlassButton variant="ghost" onClick={recheck} disabled={checking || npm.data?.checking}>
            {checking || npm.data?.checking ? 'Checking…' : 'Check again'}
          </GlassButton>
        </div>
        <p className={sec.meta}>
          Node.js {data?.node} (security releases: Security → Vuln Scan). Outdated packages are updated in the code (npm update, test, commit), then deployed — never directly on the server.
          {npm.data?.checkedAt ? ` Checked ${ago(npm.data.checkedAt)}.` : ''}
        </p>
        {(npm.data?.projects || []).map((p) => (
          <details key={p.project}>
            <summary>
              <span className={sec.mono}>{p.project}</span> — {p.error ? p.error : p.packages.length ? `${p.packages.length} outdated (${p.packages.filter((x) => x.major).length} major)` : 'all current'}
            </summary>
            {p.packages.length > 0 && (
              <table className={sec.table}>
                <tbody>
                  {p.packages.map((x) => (
                    <tr key={x.name}>
                      <td className={sec.mono}>{x.name}</td>
                      <td className={sec.muted}>{x.current || 'not installed'}</td>
                      <td>→ {x.wanted}</td>
                      <td className={x.major ? d.major : sec.muted}>latest {x.latest}</td>
                      <td className={sec.muted}>{x.type === 'devDependencies' ? 'dev' : ''}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </details>
        ))}
        {npm.data && !npm.data.projects.length && <p className={s.empty}>{npm.data.checking ? 'Checking every project (takes a minute)…' : 'Not checked yet.'}</p>}
      </section>
    </>
  );
}

/** One run's log: polls every 2 s while running. */
function RunLog({ id }) {
  const [run, setRun] = useState(null);
  const box = useRef(null);
  useEffect(() => {
    let stop = false;
    let t;
    const load = async () => {
      try {
        const r = await api.get(`/ops/runs/${id}`, { background: true });
        if (stop) return;
        setRun(r);
        if (r.status === 'running') t = setTimeout(load, 2000);
      } catch {
        if (!stop) t = setTimeout(load, 4000); // Behemoth restarts during a deploy
      }
    };
    load();
    return () => {
      stop = true;
      clearTimeout(t);
    };
  }, [id]);
  useEffect(() => {
    if (box.current) box.current.scrollTop = box.current.scrollHeight;
  }, [run?.lines?.length]);
  if (!run) return <p>Loading…</p>;
  return (
    <div className={d.logWrap}>
      <p className={sec.meta}>
        {KIND[run.kind] || run.kind}
        {run.ref ? ` → ${run.ref.slice(0, 7)}` : ''} by {run.by} · {whenSec(run.startedAt)}
        {run.unit ? ` · journalctl -u ${run.unit}` : ''}
        {run.note ? ` · ${run.note}` : ''}
      </p>
      {run.unit ? (
        <pre ref={box} className={d.log}>
          {(run.lines || []).join('\n') || 'Starting…'}
        </pre>
      ) : (
        <p className={s.empty}>{run.kind === 'reboot' ? `Reboot planned for ${when(run.scheduledAt)} (${run.minutes} min after it was asked).` : 'Done — nothing to log.'}</p>
      )}
    </div>
  );
}

function HistoryTab({ openId, onOpen }) {
  const { data, error } = usePoll('/ops/runs', 10_000);
  const list = data?.runs || [];
  return (
    <>
      {error && <p className="error-text">{error}</p>}
      {list.length === 0 ? (
        <p className={s.empty}>{data ? 'Nothing done from Behemoth yet.' : 'Loading…'}</p>
      ) : (
        <table className={sec.table}>
          <tbody>
            {list.map((r) => (
              <tr key={r._id} className={`${s.clickRow} ${openId === r._id ? s.selected : ''}`} onClick={() => onOpen(openId === r._id ? null : r._id)}>
                <td className={sec.muted} style={{ whiteSpace: 'nowrap' }}>
                  {whenSec(r.startedAt)}
                </td>
                <td>
                  {KIND[r.kind] || r.kind}
                  {r.ref && r.kind !== 'self-update' ? ` → ${r.ref.slice(0, 7)}` : ''}
                  {r.job ? ` — ${r.job}` : ''}
                </td>
                <td>{r.by}</td>
                <td>
                  <span className={`${s.pill} ${s[STATUS_CLASS[r.status]] || ''}`}>{r.status}</span>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {openId && <RunLog key={openId} id={openId} />}
    </>
  );
}

export default function Deploy() {
  const { user } = useApp();
  if (user?.role !== 'admin') {
    return (
      <div className={d.shell}>
        <div className={d.wrap}>
          <p className={s.empty}>The Deploy center is for Behemoth admins only.</p>
        </div>
      </div>
    );
  }
  return <DeployCenter />;
}

function DeployCenter() {
  const { data, error, refresh } = usePoll('/ops', 30_000);
  const [tab, setTab] = useState(0);
  const [action, setAction] = useState(null); // what the code dialog is for
  const [minutes, setMinutes] = useState(5);
  const [openRun, setOpenRun] = useState(null);

  const HISTORY = 3; // tab index
  const openRunTab = (id) => {
    setOpenRun(id);
    setTab(HISTORY);
  };
  const done = (r) => {
    setAction(null);
    refresh();
    if (r?._id) openRunTab(r._id);
  };

  const dialog = () => {
    if (!action) return null;
    const g = data?.git;
    const common = { onCancel: () => setAction(null), onDone: done };
    switch (action.kind) {
      case 'deploy':
        return <ServerCodeDialog {...common} title={`Deploy ${g?.branch}?`} text={`Runs Behemoth's deploy.sh: pull ${action.count ? `${action.count} new commit(s)` : 'the latest code'}, install, build, restart Behemoth (a few seconds), then a health check. Takes a few minutes. Your sites are not touched.`} confirmLabel="Deploy" onSubmit={(code) => api.post('/ops/deploy', { code })} />;
      case 'rollback':
        return <ServerCodeDialog {...common} danger title={`Roll back to ${action.commit.short}?`} text={`“${action.commit.subject}” (${when(action.commit.date)}). The server is pinned to it until the next normal deploy. Database changes made since are NOT undone.`} confirmLabel="Roll back" onSubmit={(code) => api.post('/ops/deploy', { code, ref: action.commit.sha })} />;
      case 'apt':
        return <ServerCodeDialog {...common} title={action.mode === 'all' ? 'Install ALL Ubuntu updates?' : 'Install Ubuntu security updates?'} text={action.mode === 'all' ? 'apt-get upgrade (keeps your config files). Services may restart for a moment; a reboot may be needed afterwards.' : 'Security updates only (unattended-upgrade). A reboot may be needed afterwards.'} confirmLabel="Install" onSubmit={(code) => api.post('/ops/apt', { code, mode: action.mode })} />;
      case 'reboot':
        return (
          <ServerCodeDialog {...common} danger title="Reboot the server?" text="Everything on this server goes offline for a minute or two (your sites and Behemoth). Logged-in users get the shutdown warning." confirmLabel="Schedule reboot" onSubmit={(code) => api.post('/ops/reboot', { code, minutes })}>
            <label className={s.label}>
              In
              <GlassSelect className={s.select} value={minutes} onChange={(e) => setMinutes(Number(e.target.value))}>
                {[1, 5, 15, 30, 60, 120].map((m) => (
                  <option key={m} value={m}>
                    {m} minute{m === 1 ? '' : 's'}
                  </option>
                ))}
              </GlassSelect>
            </label>
          </ServerCodeDialog>
        );
      case 'reboot-cancel':
        return <ServerCodeDialog {...common} title="Cancel the planned reboot?" confirmLabel="Cancel reboot" onSubmit={(code) => api.post('/ops/reboot/cancel', { code })} />;
      default:
        return null;
    }
  };

  return (
    <div className={d.shell}>
      <div className={d.wrap}>
        <div className={s.row}>
          <GlassTabBar glassProps={TAB_BAR_GLASS} className={d.tabs} value={tab} onChange={setTab} role="tablist" aria-label="Deploy center">
            {['Sites', 'Behemoth', 'System', 'History'].map((t, i) => (
              <button key={t} type="button" role="tab" data-gp-item aria-selected={i === tab} className={d.tab}>
                {t}
              </button>
            ))}
          </GlassTabBar>
          <span className={s.spacer} />
          <GlassButton variant="icon" onClick={refresh} aria-label="Refresh" title="Refresh">
            <Icon name="refresh" />
          </GlassButton>
        </div>
        {error && <p className="error-text">{error}</p>}
        <HelperNote helper={data?.helper} />
        {tab === 0 && <SitesTab onDone={done} onOpenRun={openRunTab} />}
        {tab === 1 && (
          <>
            <UpdatesPanel helperUp={Boolean(data?.helper?.available)} onDone={done} />
            <DeployTab data={data} onAction={setAction} />
          </>
        )}
        {tab === 2 && <SystemTab data={data} onAction={setAction} />}
        {tab === HISTORY && <HistoryTab openId={openRun} onOpen={setOpenRun} />}
      </div>
      {dialog()}
    </div>
  );
}
