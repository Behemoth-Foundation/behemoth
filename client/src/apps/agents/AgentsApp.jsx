/**
 * =============================================================================
 * apps/agents/AgentsApp.jsx — The Agents app: your other servers
 * =============================================================================
 * Servers       every Behemoth agent: online / offline, version, OS, host
 *               stats, firewall, what's approved on it; add (install
 *               command), rename, remove. (The same list as Sites → Servers.)
 * Test console  send an action the agent already supports and see the raw
 *               request + response with timings: status, inspect paths,
 *               service status, firewall list, and a firewall test (block +
 *               unblock a documentation address, 192.0.2.123, that reaches
 *               nobody). The console never widens what an agent will do —
 *               changes still need their own screen and the agent's code.
 * Server: /api/agents (routes/agents.js), POST /api/agents/:id/console
 * Updates       the signed agent release this Behemoth carries, which agents
 *               run an older version, and a ROLLING update (one agent at a
 *               time; the first failure stops the roll). Each agent checks
 *               the release signature itself and rolls back on its own if
 *               the new version can't reach Behemoth within 60 s.
 *               POST /api/agents/update, GET /api/agents/release
 * Behemoth's host (Servers tab, only when Behemoth runs in Docker — Phase
 *               18b): pick the Go agent running on the Docker host → its
 *               code approves a "host" entry on it → Services, Ubuntu
 *               updates + reboot and the host firewall work through it.
 *               GET /api/agents/host, PUT /api/agents/:id/host, POST
 *               /api/agents/host/clear (agents/host.js)
 * =============================================================================
 */

import { useState } from 'react';
import { GlassTabBar } from 'glassparency';
import { TAB_BAR_GLASS } from '../../glass.config.js';
import usePoll from '../../lib/usePoll.js';
import { api } from '../../lib/api.js';
import { useApp } from '../../App.jsx';
import GlassButton from '../../components/GlassButton.jsx';
import ServerCodeDialog from '../../components/ServerCodeDialog.jsx';
import { AgentsPanel } from '../sites/Agents.jsx';
import s from '../soc/soc.module.css';
import st from './AgentsApp.module.css';

const ACTIONS = [
  ['status', 'status — version, host stats, allow-list'],
  ['inspect', 'inspect — does a path exist (first line only of *.example files)'],
  ['service.status', 'service.status — is an approved site running'],
  ['service.restart', "service.restart — restart an approved site's process"],
  ['log.tail', "log.tail — the last lines of an approved site's log"],
  ['firewall.list', 'firewall.list — what is blocked'],
  ['firewall.test', 'firewall.test — block + unblock 192.0.2.123 (reaches nobody)'],
];

function Console({ isAdmin }) {
  const { data } = usePoll('/agents', 15_000);
  const agents = data?.agents || [];
  const [agentId, setAgentId] = useState('');
  const [action, setAction] = useState('status');
  const [param, setParam] = useState('/etc/os-release');
  const [busy, setBusy] = useState(false);
  const [history, setHistory] = useState([]);
  const id = agentId || agents.find((a) => a.online)?.id || agents[0]?.id || '';
  // The sites approved on that agent (its allow-list, reported with every poll).
  const sitesHere = (agents.find((a) => a.id === id)?.allow || []).filter((e) => e.kind === 'site');
  const [pickedSite, setSiteId] = useState('');
  const siteId = sitesHere.some((e) => e.id === pickedSite) ? pickedSite : sitesHere[0]?.id || '';
  const send = async () => {
    setBusy(true);
    const SITE = ['service.status', 'service.restart', 'log.tail'];
    const params = action === 'inspect' ? { paths: [{ path: param, firstLine: true }] } : SITE.includes(action) ? { siteId, lines: 50 } : {};
    try {
      const r = await api.post(`/agents/${id}/console`, { action, params });
      setHistory((h) => [{ at: new Date(), agent: agents.find((a) => a.id === id)?.name, ...r }, ...h].slice(0, 20));
    } catch (e) {
      if (!e.cancelled) setHistory((h) => [{ at: new Date(), agent: agents.find((a) => a.id === id)?.name, action, ok: false, error: e.message }, ...h].slice(0, 20));
    } finally {
      setBusy(false);
    }
  };
  if (!agents.length) return <p className={st.meta}>No agents yet — add a server in the Servers tab.</p>;
  return (
    <div className={st.col}>
      <div className={s.row}>
        <label className={s.label}>
          Agent
          <select className={s.input} value={id} onChange={(e) => setAgentId(e.target.value)}>
            {agents.map((a) => (
              <option key={a.id} value={a.id}>
                {a.name} {a.online ? '(online)' : '(offline)'}
              </option>
            ))}
          </select>
        </label>
        <label className={s.label}>
          Action
          <select className={s.input} value={action} onChange={(e) => setAction(e.target.value)}>
            {ACTIONS.map(([k, l]) => (
              <option key={k} value={k}>
                {l}
              </option>
            ))}
          </select>
        </label>
        {action === 'inspect' && (
          <label className={s.label}>
            Path
            <input className={`${s.input} ${s.mono}`} value={param} onChange={(e) => setParam(e.target.value)} />
          </label>
        )}
        {['service.status', 'service.restart', 'log.tail'].includes(action) && (
          <label className={s.label}>
            Approved site
            <select className={s.input} value={siteId} onChange={(e) => setSiteId(e.target.value)}>
              {sitesHere.length ? (
                sitesHere.map((e) => (
                  <option key={e.id} value={e.id}>
                    {e.name || e.id}
                  </option>
                ))
              ) : (
                <option value="">(no site approved on this agent)</option>
              )}
            </select>
          </label>
        )}
        <GlassButton variant="primary" onClick={send} disabled={busy || !id || !isAdmin}>
          {busy ? 'Sending…' : 'Send'}
        </GlassButton>
      </div>
      {history.map((h, i) => (
        <div key={`${h.at.getTime()}-${i}`} className={st.entry}>
          <div className={s.row}>
            <span className={`${s.pill} ${h.ok ? s.pillOk : s.pillBad}`}>{h.ok ? 'ok' : 'failed'}</span>
            <strong>{h.action}</strong>
            <span className={st.meta}>
              → {h.agent} · {h.at.toLocaleTimeString()}
              {h.ms != null ? ` · ${h.ms} ms` : ''}
              {h.steps ? ` · ${h.steps.map((x) => `${x.action} ${x.ms} ms`).join(', ')}` : ''}
            </span>
          </div>
          <pre className={st.pre}>{JSON.stringify(h.steps || { request: h.request, response: h.response, error: h.error }, null, 2)}</pre>
        </div>
      ))}
    </div>
  );
}

/** "0.10.2" vs "0.9.9" → 1 / 0 / -1 (as agent/lib/release.js compares). */
function cmpVersion(a, b) {
  const pa = String(a || '').split(/[-+]/)[0].split('.').map((x) => Number(x) || 0);
  const pb = String(b || '').split(/[-+]/)[0].split('.').map((x) => Number(x) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i += 1) {
    const d = (pa[i] || 0) - (pb[i] || 0);
    if (d) return d > 0 ? 1 : -1;
  }
  return 0;
}

const STEP_PILL = { updated: 'pillOk', skipped: 'pillOk', failed: 'pillBad', 'rolled-back': 'pillBad' };

function Updates({ isAdmin }) {
  const { data: list, refresh: refreshList } = usePoll('/agents', 5_000);
  const { data: rel, refresh } = usePoll('/agents/release', 2_000);
  const agents = list?.agents || [];
  const offered = rel?.offered;
  const roll = rel?.roll;
  const rolling = roll?.status === 'running';
  // The release for one agent: the Node agent's, or the Go agent's for its platform.
  // (= agents/rollout.js offeredFor: a Node agent that reports its platform
  // is switched to the Go agent when a Go build for it is here.)
  const releaseFor = (a) => {
    if (a.flavor === 'go') return offered?.go?.[a.platform] ? { ...offered.go[a.platform], toGo: false } : null;
    if (a.platform && offered?.go?.[a.platform]) return { ...offered.go[a.platform], toGo: true };
    return offered?.node || null;
  };
  const needs = (a) => {
    const r = releaseFor(a);
    return Boolean(r) && (r.toGo ? cmpVersion(r.version, a.version) >= 0 : cmpVersion(r.version, a.version) > 0);
  };
  const behind = agents.filter(needs);
  const anyRelease = Boolean(offered?.node || Object.keys(offered?.go || {}).length);
  const [picked, setPicked] = useState(null); // null = every agent that's behind
  const chosen = picked ?? behind.filter((a) => a.online).map((a) => a.id);
  const [error, setError] = useState('');
  const start = async () => {
    setError('');
    try {
      await api.post('/agents/update', { ids: chosen });
      setPicked(null);
      refresh();
      refreshList();
    } catch (e) {
      if (!e.cancelled) setError(e.message);
    }
  };
  if (!anyRelease) {
    return (
      <p className={st.meta}>
        This Behemoth carries no signed agent release yet (made with scripts/sign-agent.js / scripts/build-agent-go.sh when a release is cut). Agents can
        still be upgraded by running the install command again.
      </p>
    );
  }
  return (
    <div className={st.col}>
      <p className={st.meta}>
        {offered.node && (
          <>
            Node agent <strong>{offered.node.version}</strong>
            {Object.keys(offered.go || {}).length ? ' · ' : ''}
          </>
        )}
        {Object.entries(offered.go || {}).map(([t, r], i) => (
          <span key={t}>
            {i ? ', ' : 'Go agent '}
            <strong>{r.version}</strong> {t}
          </span>
        ))}
        . Agents install a release only if its signature checks out against the release key built into them, never a downgrade, and roll back by themselves
        if the new version can&apos;t reach Behemoth within 60 s.
      </p>
      {agents.map((a) => {
        const r = releaseFor(a);
        const old = needs(a);
        return (
          <label key={a.id} className={`${st.entry} ${s.row}`}>
            <input type="checkbox" disabled={!old || !a.online || rolling || !isAdmin} checked={chosen.includes(a.id)} onChange={(e) => setPicked(e.target.checked ? [...chosen, a.id] : chosen.filter((x) => x !== a.id))} />
            <strong>{a.name}</strong>
            <span className={st.meta}>
              {a.flavor === 'go' ? `Go · ${a.platform || '?'}` : 'Node'} · {a.version || '?'}
            </span>
            {r ? (
              <span className={`${s.pill} ${old ? s.pillBad : s.pillOk}`}>{old ? (r.toGo ? `switch to the Go agent ${r.version}` : `update to ${r.version}`) : 'up to date'}</span>
            ) : (
              <span className={st.meta}>
                {a.flavor !== 'go' && Object.keys(offered.go || {}).length
                  ? 'Node agent — to switch to the Go agent, run the Go install command on that server without --token (it keeps its key, code and approvals)'
                  : 'no release for it here'}
              </span>
            )}
            {!a.online && <span className={st.meta}>offline</span>}
            {a.lastUpdate && (
              <span className={st.meta}>
                last update: {a.lastUpdate.status} {a.lastUpdate.from} → {a.lastUpdate.to}
                {a.lastUpdate.reason ? ` (${a.lastUpdate.reason})` : ''}
              </span>
            )}
          </label>
        );
      })}
      <div className={s.row}>
        <GlassButton variant="primary" onClick={start} disabled={!isAdmin || rolling || !chosen.length}>
          {rolling ? 'Updating…' : `Update ${chosen.length} agent${chosen.length === 1 ? '' : 's'} (one at a time)`}
        </GlassButton>
        {!behind.length && <span className={st.meta}>Every agent is up to date.</span>}
      </div>
      {error && <p className={`${st.meta} ${st.error}`}>{error}</p>}
      {roll && (
        <div className={st.entry}>
          <div className={s.row}>
            <span className={`${s.pill} ${roll.status === 'success' ? s.pillOk : roll.status === 'running' ? '' : s.pillBad}`}>{roll.status}</span>
            <strong>Rolling update to {roll.version}</strong>
            <span className={st.meta}>
              by {roll.by} · {new Date(roll.startedAt).toLocaleTimeString()}
            </span>
          </div>
          {roll.steps.map((x) => (
            <div key={x.id} className={s.row}>
              <span className={`${s.pill} ${STEP_PILL[x.status] ? s[STEP_PILL[x.status]] : ''}`}>{x.status}</span>
              <span>{x.name}</span>
              <span className={st.meta}>
                {x.from} → {x.to}
                {x.error ? ` — ${x.error}` : ''}
              </span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

/**
 * Behemoth in Docker: which agent runs on the server Behemoth itself runs on.
 * Shown only in a container. Making / unmaking it needs THAT agent's code.
 */
function HostPanel({ isAdmin }) {
  const { data, refresh } = usePoll('/agents/host', 15_000);
  const { data: all } = usePoll('/agents', 15_000);
  const { setCaps } = useApp();
  const [pick, setPick] = useState('');
  const [ask, setAsk] = useState(null); // 'set' | 'clear'
  const [note, setNote] = useState('');
  if (!data?.container) return null;
  const h = data.host;
  const fit = (all?.agents || []).filter((a) => a.flavor === 'go' && String(a.platform || '').startsWith('linux-'));
  const chosen = fit.find((a) => a.id === pick) || fit[0];
  // The desktop shows Services again once the host is approved: refresh what it may show.
  const done = async (msg) => {
    setAsk(null);
    setNote(msg);
    refresh();
    try {
      const me = await api.get('/auth/me');
      setCaps(me.capabilities || {});
    } catch {
      /* the next sign-in picks it up */
    }
  };
  return (
    <div className={st.entry}>
      <div className={s.row}>
        <strong>Behemoth&apos;s host</strong>
        {h ? (
          <>
            <span>{h.name || 'a removed agent'}</span>
            <span className={`${s.pill} ${h.approved && h.online ? s.pillOk : s.pillBad}`}>{!h.approved ? 'not approved on it' : h.online ? 'in use' : 'offline'}</span>
          </>
        ) : (
          <span className={st.meta}>none</span>
        )}
      </div>
      <p className={st.meta}>
        Behemoth runs in Docker, so it can&apos;t reach the server it runs on by itself — on purpose. Install the Go agent on that server and make it Behemoth&apos;s host:
        Services, Ubuntu updates + reboot and the server&apos;s firewall then work through it, each change confirmed with that agent&apos;s code.
      </p>
      {isAdmin && (
        <div className={s.row}>
          {!h?.approved && fit.length > 0 && (
            <>
              <select className={s.input} style={{ maxWidth: 260 }} value={chosen?.id || ''} onChange={(e) => setPick(e.target.value)} aria-label="The agent on Behemoth's host">
                {fit.map((a) => (
                  <option key={a.id} value={a.id}>
                    {a.name}
                    {a.online ? '' : ' (offline)'}
                  </option>
                ))}
              </select>
              <GlassButton variant="primary" disabled={!chosen?.online} onClick={() => setAsk('set')}>
                Make it Behemoth&apos;s host
              </GlassButton>
            </>
          )}
          {!h?.approved && !fit.length && <span className={st.meta}>No Go agent on Linux yet — add one (below) on the Docker host first.</span>}
          {h && (
            <GlassButton variant="small" onClick={() => setAsk('clear')}>
              Stop using it
            </GlassButton>
          )}
        </div>
      )}
      {note && <p className={st.meta}>{note}</p>}
      {ask === 'set' && chosen && (
        <ServerCodeDialog
          title={`Make “${chosen.name}” Behemoth's host?`}
          text="Behemoth will see and restart that server's services, install its Ubuntu updates, reboot it and block addresses on its firewall — every change still needs this agent's code."
          agent={chosen.name}
          confirmLabel="Make it the host"
          onSubmit={(code) => api.put(`/agents/${chosen.id}/host`, { code })}
          onDone={() => done(`“${chosen.name}” is Behemoth's host — Services is back on the desktop.`)}
          onCancel={() => setAsk(null)}
        />
      )}
      {ask === 'clear' && h && (
        <ServerCodeDialog
          title={`Stop using “${h.name || 'that agent'}” as Behemoth's host?`}
          text="The host entry is taken off that agent: Services, Ubuntu updates and the host firewall are out of Behemoth's reach again."
          agent={h.name || 'the host'}
          confirmLabel="Stop using it"
          danger
          onSubmit={(code) => api.post('/agents/host/clear', { code })}
          onDone={() => done('No host agent any more.')}
          onCancel={() => setAsk(null)}
        />
      )}
    </div>
  );
}

export default function AgentsApp() {
  const { user } = useApp();
  const isAdmin = user?.role === 'admin';
  const [tab, setTab] = useState(0);
  return (
    <div className={st.wrap}>
      <GlassTabBar glassProps={TAB_BAR_GLASS} className={st.tabs} value={tab} onChange={setTab} role="tablist" aria-label="Agents">
        {['Servers', 'Updates', 'Test console'].map((t, i) => (
          <button key={t} type="button" role="tab" data-gp-item aria-selected={i === tab} className={st.tab}>
            {t}
          </button>
        ))}
      </GlassTabBar>
      {tab === 0 && (
        <>
          <HostPanel isAdmin={isAdmin} />
          <AgentsPanel isAdmin={isAdmin} inline onClose={() => {}} />
        </>
      )}
      {tab === 1 && <Updates isAdmin={isAdmin} />}
      {tab === 2 && <Console isAdmin={isAdmin} />}
    </div>
  );
}
