/**
 * =============================================================================
 * apps/updates/Updates.jsx — The Updates app: what needs updating, one button
 * =============================================================================
 * This server   Ubuntu updates (security / everything) + "reboot needed",
 *               Node.js (installed vs the newest apt offers).
 *               Behemoth in Docker with a host agent (mode 'host', Phase 18b):
 *               the HOST's Ubuntu updates + reboot, through that agent (its
 *               code confirms); no Node.js line (it comes with the image).
 * Sites         each local site's npm audit: vulnerabilities, how many have a
 *               SAFE fix (no breaking / major upgrade — `npm audit fix` takes
 *               those), how many need a manual upgrade. Tick to fix: it runs
 *               as the site folder's owner, then the site is restarted and
 *               health-checked — rolled back if it isn't healthy.
 * Custom apps  (.bhm, Phase 19) those that publish updates: a newer version →
 *               "Review update" → the normal install preview (same key).
 * Docker images (Vessels on) a newer image in the registry for the tag a
 *               container uses — Pull it (recreate the container to use it).
 * Behemoth      newer signed releases of Behemoth itself.
 * Security      the Vuln Scan's open findings, by category (what the scan
 *               found — the updates above fix most of them; a scan runs again
 *               by itself after every update).
 * Options       announce it as maintenance (the picked sites are told, outage
 *               alerts muted, ended when done) and reboot afterwards (only if
 *               needed, or always).
 * Update now    on a real server: the SERVER CODE (the root ops helper runs
 *               it); in development / Docker only site npm fixes run.
 * Server: /api/updates (routes/updates.js → src/updates/)
 * =============================================================================
 */

import { useState } from 'react';
import usePoll from '../../lib/usePoll.js';
import { api } from '../../lib/api.js';
import GlassButton from '../../components/GlassButton.jsx';
import ServerCodeDialog from '../../components/ServerCodeDialog.jsx';
import Icon from '../../components/Icon.jsx';
import InstallPreview from '../custom/InstallPreview.jsx';
import { useApp } from '../../App.jsx';
import s from '../soc/soc.module.css';
import st from './Updates.module.css';

const when = (d) => (d ? new Date(d).toLocaleString() : '—');
const CAT = { npm: 'npm packages', os: 'Ubuntu packages', node: 'Node.js', ports: 'Open ports', config: 'Server settings', web: 'Websites' };
const MODE_NOTE = {
  helper: 'Updates run as root through the ops helper — the server code confirms each one.',
  direct: 'No root ops helper here (development): only site npm fixes can run. Ubuntu, Node.js and reboots need a real server.',
  container: 'Behemoth runs in Docker: the system and Node.js come with the image (docker compose build). Sites inside the container can still be fixed. A host agent (Agents app → “Behemoth’s host”) brings back Ubuntu updates and reboots for the server.',
  host: 'Behemoth runs in Docker: Ubuntu updates and reboots run on the HOST through its agent — that agent’s code confirms them. Node.js comes with the image. npm fixes run separately.',
};

function RunView({ id, onClose }) {
  const { data: r } = usePoll(`/updates/runs/${id}`, 2000);
  const res = r?.result;
  return (
    <div className={s.dialogWrap} onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className={`${s.dialog} ${st.wide}`} role="dialog" aria-modal="true" aria-labelledby="ur-title">
        <h3 id="ur-title">
          Update {r && <span className={`${s.pill} ${r.status === 'success' ? s.pillOk : r.status === 'failed' ? s.pillBad : ''}`}>{r.status}</span>}
        </h3>
        {r?.error && <p className={s.warnBox}>{r.error}</p>}
        {res && (
          <ul className={st.steps}>
            {res.apt && <li>{res.apt.ok ? '✓' : '✗'} Ubuntu updates{res.apt.error ? ` — ${res.apt.error}` : ''}</li>}
            {res.node && <li>{res.node.ok ? '✓' : '✗'} Node.js {res.node.from && res.node.to ? (res.node.from === res.node.to ? `already ${res.node.to}` : `${res.node.from} → ${res.node.to}`) : ''}{res.node.error ? ` — ${res.node.error}` : ''}</li>}
            {(res.npm || []).map((n) => (
              <li key={n.site}>
                {n.ok ? '✓' : '✗'} {n.site}: {n.skipped ? n.skipped : n.ok ? `${n.before ?? '?'} → ${n.after ?? '?'} vulnerabilities` : `${n.error}${n.rolledBack ? ' — rolled back' : ''}`}
              </li>
            ))}
            {res.reboot && <li>{res.reboot.rebooting ? `↻ Rebooting in ${res.reboot.inMinutes} min` : 'No reboot needed'}</li>}
          </ul>
        )}
        <pre className={st.log}>{(r?.log || []).join('\n') || 'Starting…'}</pre>
        <div className={s.row}>
          <span className={s.spacer} />
          <GlassButton variant="primary" onClick={onClose}>
            Close
          </GlassButton>
        </div>
      </div>
    </div>
  );
}

/**
 * Docker images: the registry has a newer image for the tag a container
 * uses. "Pull" fetches it; the container keeps running the OLD image until
 * it's recreated — a site's compose stack: Vessels → Stacks → Up; other
 * containers: recreate them in Vessels.
 */
/**
 * Custom apps (.bhm) that publish updates (bhm.json "updates"): a newer
 * version → "Review update" downloads it on the server (SHA-256 checked, the
 * same developer key, no downgrade) and shows the normal install preview.
 */
function CustomAppUpdates({ rows, onChanged }) {
  const { setCaps } = useApp();
  const [busy, setBusy] = useState('');
  const [err, setErr] = useState('');
  const [preview, setPreview] = useState(null);
  if (!Array.isArray(rows) || !rows.length) return null;
  const review = async (id) => {
    setBusy(id);
    setErr('');
    try {
      setPreview(await api.post(`/updates/apps/${encodeURIComponent(id)}/fetch`));
    } catch (e) {
      if (!e.cancelled) setErr(e.message);
    } finally {
      setBusy('');
    }
  };
  const recheck = async () => {
    setBusy('recheck');
    try {
      await api.get('/updates/apps?refresh=1');
      onChanged();
    } finally {
      setBusy('');
    }
  };
  return (
    <section className={st.card}>
      <div className={st.line}>
        <h3 className={st.h}>Custom apps</h3>
        <GlassButton variant="small" onClick={recheck} disabled={Boolean(busy)}>
          <Icon name="refresh" size={13} /> Check again
        </GlassButton>
      </div>
      {err && <p className={s.warnBox}>{err}</p>}
      {rows.map((r) => (
        <div key={r.id} className={st.line}>
          <span>
            <strong>{r.name}</strong> {r.version}
            {r.error ? <span className={st.meta}> · not checked — {r.error}</span> : r.newer ? <span className={`${s.pill} ${s.pillBad}`}> {r.latest} available</span> : <span className={st.meta}> · up to date</span>}
          </span>
          {r.newer && (
            <GlassButton variant="small" onClick={() => review(r.id)} disabled={Boolean(busy)}>
              {busy === r.id ? 'Downloading…' : 'Review update'}
            </GlassButton>
          )}
        </div>
      ))}
      {preview && (
        <InstallPreview
          p={preview}
          onCancel={() => setPreview(null)}
          onDone={async () => {
            setPreview(null);
            onChanged();
            try {
              setCaps((await api.get('/auth/me')).capabilities || {});
            } catch {
              /* the next sign-in picks it up */
            }
          }}
        />
      )}
    </section>
  );
}

function DockerImages({ images, onChanged }) {
  const [busy, setBusy] = useState('');
  const [err, setErr] = useState('');
  const [pulled, setPulled] = useState([]);
  const go = async (key, fn) => {
    setBusy(key);
    setErr('');
    try {
      await fn();
      onChanged();
    } catch (e) {
      if (!e.cancelled) setErr(e.message);
    } finally {
      setBusy('');
    }
  };
  const rows = images.images || [];
  const newer = rows.filter((r) => r.newer);
  return (
    <section className={st.card}>
      <div className={s.row}>
        <h3 className={st.h}>Docker images</h3>
        <span className={s.spacer} />
        <span className={st.meta}>{images.checkedAt ? `checked ${when(images.checkedAt)}` : ''}</span>
        <GlassButton variant="small" disabled={busy === 'check'} onClick={() => go('check', () => api.get('/updates/images?refresh=1'))}>
          <Icon name="refresh" size={13} /> {busy === 'check' ? 'Asking the registries…' : 'Check again'}
        </GlassButton>
      </div>
      {images.error && <p className={st.meta}>{images.error}</p>}
      {err && <p className="error-text">{err}</p>}
      {!rows.length ? (
        <p className={st.meta}>No containers on this server.</p>
      ) : (
        <>
          <p className={st.meta}>
            {newer.length ? `${newer.length} image${newer.length === 1 ? ' has' : 's have'} a newer version for the same tag.` : 'Every image in use is the newest for its tag.'} A pulled image is used once its container is recreated: a site&apos;s stack → Vessels → Stacks → Up.
          </p>
          <table className={st.table}>
            <tbody>
              {rows.map((r) => (
                <tr key={r.image}>
                  <td>
                    <strong className={st.mono}>{r.image}</strong>
                    <div className={st.meta}>
                      {r.containers.join(', ')}
                      {r.projects?.length ? ` · stack ${r.projects.join(', ')}` : ''}
                    </div>
                  </td>
                  <td>
                    {r.skipped ? (
                      <span className={st.meta}>not checked — {r.skipped}</span>
                    ) : r.error ? (
                      <span className={st.meta}>{r.error}</span>
                    ) : r.newer ? (
                      pulled.includes(r.image) ? (
                        <span className={st.meta}>pulled — recreate {r.containers.length === 1 ? 'the container' : 'the containers'} to use it</span>
                      ) : (
                        <div className={st.line}>
                          <span className={s.pill}>newer image</span>
                          <GlassButton variant="small" disabled={busy === r.image} onClick={() => go(r.image, async () => (await api.post('/vessels/images/pull', { image: r.image }), setPulled((p) => [...p, r.image])))}>
                            {busy === r.image ? 'Pulling…' : 'Pull'}
                          </GlassButton>
                        </div>
                      )
                    ) : (
                      <span className={`${s.pill} ${s.pillOk}`}>up to date</span>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </>
      )}
    </section>
  );
}

export default function Updates() {
  const { data, error, refresh } = usePoll('/updates', 60_000);
  const [pick, setPick] = useState({ apt: null, node: false, npm: [] });
  const [announce, setAnnounce] = useState({ on: false, sites: [], minutes: 30 });
  const [reboot, setReboot] = useState({ on: false, minutes: 5, always: false });
  const [ask, setAsk] = useState(null); // 'run' | { self: version }
  const [runId, setRunId] = useState(null);
  const [busy, setBusy] = useState('');
  const [err, setErr] = useState('');

  if (!data) return <div className={st.wrap}>{error ? <p className="error-text">{error}</p> : <p className={st.meta}>Checking what needs updating…</p>}</div>;
  const helper = data.mode === 'helper';
  // Behemoth in Docker with a host agent (Phase 18b): Ubuntu + reboot on the host, the AGENT's code.
  const onHost = data.mode === 'host';
  const canSystem = helper || onHost;
  const apt = data.apt;
  const sec = (apt?.packages || []).filter((p) => p.security).length;
  const other = (apt?.packages || []).length - sec;
  const anything = pick.apt || pick.node || pick.npm.length;
  const body = (code) => ({
    apt: pick.apt,
    node: pick.node,
    npm: pick.npm,
    reboot: reboot.on ? { minutes: reboot.minutes, always: reboot.always } : null,
    announce: announce.on && announce.sites.length ? { sites: announce.sites, minutes: announce.minutes } : null,
    code,
  });
  const start = async (code) => {
    setBusy('run');
    setErr('');
    try {
      const r = await api.post('/updates/run', body(code));
      setRunId(r.run.id);
      setPick({ apt: null, node: false, npm: [] });
      refresh();
    } catch (e) {
      if (!e.cancelled) setErr(e.message);
      throw e;
    } finally {
      setBusy('');
    }
  };
  const recheck = async () => {
    setBusy('npm');
    try {
      await api.get('/updates/npm?refresh=1');
      refresh();
    } finally {
      setBusy('');
    }
  };
  const toggleNpm = (id) => setPick((p) => ({ ...p, npm: p.npm.includes(id) ? p.npm.filter((x) => x !== id) : [...p.npm, id] }));

  return (
    <div className={st.wrap}>
      <p className={st.meta}>{MODE_NOTE[data.mode]}</p>
      {err && <p className={s.warnBox}>{err}</p>}

      {/* ---- This server ---- */}
      <section className={st.card}>
        <h3 className={st.h}>{onHost ? `The host — ${apt?.host || 'its agent'}` : 'This server'}</h3>
        {data.mode === 'container' ? (
          <p className={st.meta}>Rebuild the image for system and Node.js updates.</p>
        ) : !apt ? (
          <p className={st.meta}>Ubuntu updates are checked on a Linux server.</p>
        ) : apt.error ? (
          <p className={st.meta}>{apt.error}</p>
        ) : (
          <>
            <div className={st.line}>
              <span>
                <strong>Ubuntu</strong> — {sec} security update{sec === 1 ? '' : 's'}, {other} other{apt.reboot?.required ? ' · ' : ''}
                {apt.reboot?.required && <span className={`${s.pill} ${s.pillBad}`}>reboot needed</span>}
              </span>
              <select className={s.input} style={{ maxWidth: 230 }} value={pick.apt || ''} onChange={(e) => setPick({ ...pick, apt: e.target.value || null })} disabled={!canSystem}>
                <option value="">Leave Ubuntu</option>
                <option value="security" disabled={!sec}>
                  Security updates ({sec})
                </option>
                <option value="all" disabled={!sec && !other}>
                  Everything ({sec + other})
                </option>
              </select>
            </div>
          </>
        )}
        {data.mode !== 'container' && !onHost && (
          <div className={st.line}>
            <span>
              <strong>Node.js</strong> — running {data.node.running}
              {data.node.installed && data.node.installed !== data.node.running ? `, installed ${data.node.installed} (restart needed)` : ''}
              {data.node.candidate ? ` · newest available ${data.node.candidate}` : ''}
              {data.node.newer && <span className={`${s.pill} ${s.pillBad}`}> update</span>}
            </span>
            <label className={s.checkLabel}>
              <input type="checkbox" className={s.check} checked={pick.node} disabled={!helper || !data.node.newer} onChange={(e) => setPick({ ...pick, node: e.target.checked })} />
              Update Node.js (restarts Node processes)
            </label>
          </div>
        )}
      </section>

      {/* ---- Sites ---- */}
      <section className={st.card}>
        <div className={s.row}>
          <h3 className={st.h}>Sites — npm packages</h3>
          <span className={s.spacer} />
          <span className={st.meta}>{data.npm.checking ? 'checking…' : data.npm.checkedAt ? `checked ${when(data.npm.checkedAt)}` : ''}</span>
          <GlassButton variant="small" onClick={recheck} disabled={busy === 'npm' || data.npm.checking}>
            <Icon name="refresh" size={13} /> {busy === 'npm' ? 'Checking…' : 'Check again'}
          </GlassButton>
        </div>
        {data.npm.sites.length === 0 ? (
          <p className={st.meta}>{data.npm.checking ? 'Running npm audit for each site…' : 'No Node.js sites on this server (a site with a package.json).'}</p>
        ) : (
          <table className={st.table}>
            <tbody>
              {data.npm.sites.map((n) => (
                <tr key={n.siteId}>
                  <td>
                    <label className={s.checkLabel}>
                      <input type="checkbox" className={s.check} checked={pick.npm.includes(n.siteId)} disabled={Boolean(n.error) || !n.safe || (!helper && !n.ownedByBehemoth)} onChange={() => toggleNpm(n.siteId)} />
                      <strong>{n.site}</strong>
                    </label>
                    <div className={st.meta}>{n.dir}</div>
                  </td>
                  <td>
                    {n.error ? (
                      <span className={st.meta}>{n.error}</span>
                    ) : n.total === 0 ? (
                      <span className={`${s.pill} ${s.pillOk}`}>no known vulnerabilities</span>
                    ) : (
                      <>
                        <strong>{n.total}</strong> vulnerabilit{n.total === 1 ? 'y' : 'ies'} — {n.safe} safe fix{n.safe === 1 ? '' : 'es'}
                        {n.needsForce ? `, ${n.needsForce} need a manual (major) upgrade` : ''}
                        <div className={st.meta}>{n.top.map((v) => `${v.name} (${v.severity}${v.fix === 'major' ? ', major' : v.fix === 'none' ? ', no fix yet' : ''})`).join(' · ')}</div>
                      </>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>

      {/* ---- Docker images (Vessels on, Docker helper here) ---- */}
      {data.images && <DockerImages images={data.images} onChanged={refresh} />}
      <CustomAppUpdates rows={data.customApps} onChanged={refresh} />

      {/* ---- Behemoth ---- */}
      <section className={st.card}>
        <h3 className={st.h}>Behemoth</h3>
        {data.self?.error ? (
          <p className={st.meta}>{data.self.error}</p>
        ) : !data.self?.configured ? (
          <p className={st.meta}>Running {data.self?.current}. Self-updates need BEHEMOTH_UPDATE_REPO (and a read-only token) in Behemoth&apos;s settings.</p>
        ) : data.self.newer?.length ? (
          <div className={st.line}>
            <span>
              Running {data.self.current} — <strong>{data.self.newer[0].version}</strong> is out{data.self.newer[0].name ? ` (${data.self.newer[0].name})` : ''}.
            </span>
            <GlassButton variant="small" disabled={!helper} onClick={() => setAsk({ self: data.self.newer[0].version })}>
              Update Behemoth
            </GlassButton>
          </div>
        ) : (
          <p className={st.meta}>Running {data.self.current} — the newest release.</p>
        )}
      </section>

      {/* ---- Security findings ---- */}
      <section className={st.card}>
        <h3 className={st.h}>What the Security scan found</h3>
        {Object.keys(data.findings.byCategory).length === 0 ? (
          <p className={st.meta}>No open findings.</p>
        ) : (
          <>
            <div className={st.chips}>
              {Object.entries(data.findings.byCategory).map(([k, n]) => (
                <span key={k} className={s.pill}>
                  {CAT[k] || k}: {n}
                </span>
              ))}
            </div>
            <ul className={st.findings}>
              {data.findings.list.slice(0, 12).map((f) => (
                <li key={f.id}>
                  <span className={`${s.pill} ${['critical', 'high'].includes(f.severity) ? s.pillBad : ''}`}>{f.severity}</span> {f.title}
                  {f.package ? <span className={st.meta}> — {f.package}{f.version ? `@${f.version}` : ''}{f.fixed ? ` → ${f.fixed}` : ''}{f.projects?.length ? ` · ${f.projects.join(', ')}` : ''}</span> : null}
                </li>
              ))}
            </ul>
          </>
        )}
      </section>

      {/* ---- Options + go ---- */}
      <section className={st.card}>
        <h3 className={st.h}>When updating</h3>
        {data.connected.length > 0 && (
          <>
            <label className={s.checkLabel}>
              <input type="checkbox" className={s.check} checked={announce.on} onChange={(e) => setAnnounce({ ...announce, on: e.target.checked })} />
              Announce it as maintenance (the sites are told, outage alerts muted until it&apos;s done)
            </label>
            {announce.on && (
              <div className={st.indent}>
                {data.connected.map((c) => (
                  <label key={c.id} className={s.checkLabel}>
                    <input type="checkbox" className={s.check} checked={announce.sites.includes(c.id)} onChange={() => setAnnounce((a) => ({ ...a, sites: a.sites.includes(c.id) ? a.sites.filter((x) => x !== c.id) : [...a.sites, c.id] }))} />
                    {c.name}
                  </label>
                ))}
                <label className={s.label} style={{ maxWidth: 220 }}>
                  For about (minutes)
                  <input className={s.input} type="number" min={5} max={240} value={announce.minutes} onChange={(e) => setAnnounce({ ...announce, minutes: Number(e.target.value) })} />
                </label>
              </div>
            )}
          </>
        )}
        {canSystem && (
          <>
            <label className={s.checkLabel}>
              <input type="checkbox" className={s.check} checked={reboot.on} onChange={(e) => setReboot({ ...reboot, on: e.target.checked })} />
              Reboot afterwards
            </label>
            {reboot.on && (
              <div className={st.indent}>
                <label className={s.label} style={{ maxWidth: 220 }}>
                  In (minutes)
                  <input className={s.input} type="number" min={1} max={1440} value={reboot.minutes} onChange={(e) => setReboot({ ...reboot, minutes: Number(e.target.value) })} />
                </label>
                <label className={s.checkLabel}>
                  <input type="checkbox" className={s.check} checked={reboot.always} onChange={(e) => setReboot({ ...reboot, always: e.target.checked })} />
                  Even if no update asks for one
                </label>
              </div>
            )}
          </>
        )}
        <div className={s.row}>
          <span className={s.spacer} />
          <GlassButton variant="primary" disabled={!anything || busy === 'run'} onClick={() => (helper || (onHost && pick.apt) ? setAsk('run') : start().catch(() => {}))}>
            {busy === 'run' ? 'Starting…' : 'Update now'}
          </GlassButton>
        </div>
      </section>

      {/* ---- History ---- */}
      {data.runs.length > 0 && (
        <section className={st.card}>
          <h3 className={st.h}>Recent updates</h3>
          <table className={st.table}>
            <tbody>
              {data.runs.map((r) => (
                <tr key={r.id} className={s.clickRow} onClick={() => setRunId(r.id)}>
                  <td className={st.meta} style={{ whiteSpace: 'nowrap' }}>
                    {when(r.startedAt)}
                  </td>
                  <td>
                    {[r.plan?.apt && `Ubuntu (${r.plan.apt})`, r.plan?.node && 'Node.js', ...(r.plan?.npm || []), r.plan?.reboot && 'reboot'].filter(Boolean).join(', ') || 'Update'}
                    <div className={st.meta}>by {r.by}</div>
                  </td>
                  <td>
                    <span className={`${s.pill} ${r.status === 'success' ? s.pillOk : r.status === 'failed' ? s.pillBad : ''}`}>{r.status}</span>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </section>
      )}

      {ask === 'run' && (
        <ServerCodeDialog
          title="Install these updates?"
          text={[pick.apt && `Ubuntu: ${pick.apt === 'all' ? 'everything' : 'security updates'}`, pick.node && 'Node.js (restarts Node processes)', pick.npm.length && `npm fixes for ${pick.npm.length} site(s)`, reboot.on && `reboot in ${reboot.minutes} min${reboot.always ? '' : ' if needed'}`].filter(Boolean).join(' · ')}
          confirmLabel="Update"
          agent={onHost ? apt?.host || 'the host' : null}
          onSubmit={(code) => start(code)}
          onDone={() => setAsk(null)}
          onCancel={() => setAsk(null)}
        />
      )}
      {ask?.self && (
        <ServerCodeDialog
          title={`Update Behemoth to ${ask.self}?`}
          text="The signed release is downloaded, its signature checked against the key fixed at install, then deployed — rolled back by itself if it isn't healthy."
          confirmLabel="Update"
          onSubmit={(code) => api.post('/updates/self', { code, version: ask.self })}
          onDone={() => (setAsk(null), refresh())}
          onCancel={() => setAsk(null)}
        />
      )}
      {runId && <RunView id={runId} onClose={() => (setRunId(null), refresh())} />}
    </div>
  );
}
