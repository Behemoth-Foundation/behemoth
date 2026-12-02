/**
 * =============================================================================
 * apps/soc/Security.jsx — The Security window = Behemoth's SOC
 * =============================================================================
 * Tabs:
 *   Dashboard   what's happening: alerts, incidents, attackers, charts
 *   Alerts      what the detection rules raised — acknowledge, close,
 *               put into an incident
 *   Incidents   cases: status, owner, notes, timeline, blocks
 *   Events      every collected event, searchable
 *   Honeypot    attacker intel from the decoy traps: who poked the fake
 *               /.env etc., from where, which bait, and any canary triggers
 *               (apps/soc/Honeypot.jsx)
 *   Blocks      what's blocked (app block list + server firewall)
 *   Vuln Scan   known vulnerabilities in our packages, open ports, weak
 *               settings, website TLS / headers (VulnScan.jsx)
 *   Playbooks   what to do, written by admins in Markdown; their checklists
 *               go onto incidents (Playbooks.jsx)
 *   Automations when something happens → steps run by themselves
 *               (Automations.jsx + WorkflowBuilder.jsx)
 *   Rules       the detection rules: on / off, thresholds (admins)
 *   Posture     the server's security settings (firewall, updates, SSH,
 *               console protection — apps/soc/Posture.jsx)
 * Any address anywhere opens the IP panel (IpPanel.jsx) on top. Desktop
 * toasts can jump straight to an incident (lib/socNotify.js).
 * Server: routes/soc.js (+ routes/security.js for Posture).
 * =============================================================================
 */

import { useCallback, useMemo, useState } from 'react';
import usePoll from '../../lib/usePoll.js';
import { GlassTabBar } from 'glassparency';
import { TAB_BAR_GLASS } from '../../glass.config.js';
import { useApp } from '../../App.jsx';
import { useFocusRequest } from '../../lib/socNotify.js';
import { SocContext } from './common.jsx';
import Dashboard from './Dashboard.jsx';
import Alerts from './Alerts.jsx';
import Incidents from './Incidents.jsx';
import Events from './Events.jsx';
import Blocks from './Blocks.jsx';
import Honeypot from './Honeypot.jsx';
import LogSources from './LogSources.jsx';
import VulnScan from './VulnScan.jsx';
import Playbooks from './Playbooks.jsx';
import Automations from './Automations.jsx';
import Rules from './Rules.jsx';
import Posture from './Posture.jsx';
import IpPanel from './IpPanel.jsx';
import styles from './Security.module.css';

const TABS = ['Dashboard', 'Alerts', 'Incidents', 'Events', 'Blocks', 'Honeypot', 'Log sources', 'Vuln Scan', 'Playbooks', 'Automations', 'Rules', 'Posture'];

export default function Security() {
  const { user } = useApp();
  // The Honeypot tab appears once an app reports honeypot events
  // (@behemoth/agent-node honeypot()); until then it would only be empty.
  const honeypotSeen = usePoll('/soc/honeypot/seen', 300_000).data?.seen;
  const tabs = useMemo(() => TABS.filter((t) => t !== 'Honeypot' || honeypotSeen), [honeypotSeen]);
  const [tabName, setTabName] = useState(TABS[0]);
  const tab = Math.max(0, tabs.indexOf(tabName));
  const setTab = useCallback((i) => setTabName(tabs[i] || TABS[0]), [tabs]);
  const [ip, setIp] = useState(null);
  const [incidentId, setIncidentId] = useState(null);
  const [filters, setFilters] = useState({}); // passed to the tab we jump to (e.g. Events for one IP)

  const go = useCallback((name, f = {}) => {
    if (TABS.includes(name)) setTabName(name);
    setFilters(f);
    setIp(null);
  }, []);

  const ctx = useMemo(
    () => ({
      user,
      canWrite: user?.role !== 'viewer',
      isAdmin: user?.role === 'admin',
      openIp: setIp,
      openIncident: (id) => {
        setIncidentId(id);
        setTabName('Incidents');
        setIp(null);
      },
      go,
    }),
    [user, go],
  );

  useFocusRequest((f) => {
    if (f.incidentId) ctx.openIncident(f.incidentId);
    else if (f.tab) go(f.tab, f.filters); // Search → Events with the text filled in
  });

  const name = tabs[tab];

  return (
    <SocContext.Provider value={ctx}>
      <div className={styles.wrap} style={{ position: 'relative' }}>
        <div className={styles.toolbar}>
          <GlassTabBar glassProps={TAB_BAR_GLASS} className={styles.tabs} value={tab} onChange={(i) => (setTab(i), setFilters({}))} role="tablist" aria-label="Security sections">
            {tabs.map((t, i) => (
              <button key={t} type="button" role="tab" data-gp-item aria-selected={i === tab} className={styles.tab}>
                {t}
              </button>
            ))}
          </GlassTabBar>
        </div>

        {name === 'Posture' ? (
          <div style={{ flex: 1, minHeight: 0 }}>
            <Posture />
          </div>
        ) : (
          <div className={styles.body}>
            {name === 'Dashboard' && <Dashboard />}
            {name === 'Alerts' && <Alerts filters={filters} />}
            {name === 'Incidents' && <Incidents openId={incidentId} onOpen={setIncidentId} />}
            {name === 'Events' && <Events key={JSON.stringify(filters)} filters={filters} />}
            {name === 'Blocks' && <Blocks />}
            {name === 'Honeypot' && <Honeypot />}
            {name === 'Log sources' && <LogSources />}
            {name === 'Vuln Scan' && <VulnScan />}
            {name === 'Playbooks' && <Playbooks filters={filters} />}
            {name === 'Automations' && <Automations />}
            {name === 'Rules' && <Rules />}
          </div>
        )}

        {ip && <IpPanel ip={ip} onClose={() => setIp(null)} />}
      </div>
    </SocContext.Provider>
  );
}
