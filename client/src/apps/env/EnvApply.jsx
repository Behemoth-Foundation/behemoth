/**
 * =============================================================================
 * apps/env/EnvApply.jsx — Review the changes, apply, watch it happen
 * =============================================================================
 * Two stages inside one panel:
 *   1. REVIEW   every change as "old → new" (secrets stay hidden: "changed"),
 *               dangerous ones with their warning. Apply asks for a 2FA code.
 *   2. PROGRESS the job's steps live (backup, save, restart, health check,
 *               roll-back if needed), polled every second, then the result.
 *
 * Props:
 *   target   which .env ("behemoth" | "site:<id>")
 *   label    its name for the texts (e.g. the site's name)
 *   self     true = Behemoth's own .env (applying restarts Behemoth)
 *   changes  [{ key, field, from, to }]   (to === null → remove)
 *   job      the running / finished job (null in review)
 *   error    message from the apply request
 *   onApply, onClose, onDone
 * =============================================================================
 */

import { GlassProgress } from 'glassparency';
import styles from './EnvManager.module.css';
import GlassButton from '../../components/GlassButton.jsx';
import Icon from '../../components/Icon.jsx';
import { TARGET_NAME, SELF_TARGETS } from './envTypes.js';

/** Result headline per job status; `who` = the app's name (e.g. "Behemoth"). */
const RESULT = {
  applied: { icon: 'checkCircle', title: (who) => `Applied — ${who} is running with the new settings` },
  saved: { icon: 'save', title: (who) => `Saved — restart ${who} to use them` },
  rolled_back: { icon: 'rollback', title: (who) => `Rolled back — ${who} did not come back with the new settings` },
  failed: { icon: 'xCircle', title: () => 'Failed — see the steps below' },
  // Console .env only: the window lost track while Behemoth restarted.
  unknown: { icon: 'warning', title: () => "Behemoth hasn't come back yet — check the History (or pm2 logs behemoth)" },
};

function show(field, v) {
  if (v === null) return <em>removed</em>;
  if (v === undefined) return <em>not set</em>;
  if (field.type === 'secret') return <em>hidden</em>;
  return v === '' ? <em>empty</em> : <code>{v}</code>;
}

export default function EnvApply({ target, label, self, changes, job, error, busy, onApply, onClose, onDone }) {
  // Behemoth's own .env: applying restarts Behemoth itself.
  const isSelf = self ?? SELF_TARGETS.has(target);
  const who = label || TARGET_NAME[target] || target;
  // "restarting" = Behemoth's own restart is still in progress (not finished).
  const finished = job && job.status !== 'running' && job.status !== 'restarting';
  const result = finished ? RESULT[job.status] : null;
  const redeploy = changes.filter((c) => c.field.redeploy).map((c) => c.key);

  return (
    <div className={styles.overlay}>
      <div className={styles.panel} role="dialog" aria-modal="true" aria-labelledby="env-apply-title">
        {!job ? (
          <>
            <h3 id="env-apply-title" className={styles.panelTitle}>
              Review {changes.length} change{changes.length === 1 ? '' : 's'}
            </h3>
            <p className={styles.panelText}>
              {isSelf
                ? "Behemoth's .env is checked first (would Behemoth start with it?), then backed up. After saving, Behemoth restarts — this window reconnects by itself. If Behemoth doesn't come back, the previous settings are put back automatically."
                : `${who}'s .env is backed up first (History → Restore), then saved. ${who} is NOT restarted — restart it yourself to use the new settings (automatic restarts come with the Behemoth agent).`}
            </p>
            {redeploy.length > 0 && (
              <p className={styles.danger}>
                <Icon name="warning" size={14} /> {redeploy.join(', ')} {redeploy.length === 1 ? 'is' : 'are'} also used by deploy.sh (Nginx / firewall / sudo rules). After applying, run a deploy from the Deploy center to finish.
              </p>
            )}
            <ul className={styles.changeList}>
              {changes.map((c) => (
                <li key={c.key}>
                  <code className={styles.key}>{c.key}</code>
                  <span className={styles.changeValues}>
                    {show(c.field, c.from)} <Icon name="arrowRight" size={14} className={styles.arrow} /> {c.field.type === 'secret' && c.to !== null ? <em>new value</em> : show(c.field, c.to)}
                  </span>
                  {c.field.danger && (
                    <p className={styles.danger}>
                      <Icon name="warning" size={14} /> {c.field.danger}
                    </p>
                  )}
                </li>
              ))}
            </ul>
            {error && <p className="error-text">{error}</p>}
            <div className={styles.panelActions}>
              <GlassButton variant="ghost" onClick={onClose} disabled={busy}>
                Back
              </GlassButton>
              <GlassButton onClick={onApply} disabled={busy}>
                {busy ? 'Starting…' : 'Apply changes'}
              </GlassButton>
            </div>
          </>
        ) : (
          <>
            <h3 id="env-apply-title" className={styles.panelTitle}>
              {result ? (
                <>
                  <Icon name={result.icon} size={20} className={styles[`result_${job.status}`]} /> {result.title(who)}
                </>
              ) : job.status === 'restarting' ? (
                <>Waiting for Behemoth to restart…</>
              ) : (
                <>{job.kind === 'restore' ? 'Restoring…' : 'Applying…'}</>
              )}
            </h3>
            {/* Busy: Glassparency's liquid drop slides back and forth. */}
            {!finished && <GlassProgress value={null} className={styles.progress} aria-label="Working" />}
            <ol className={styles.steps} aria-live="polite">
              {job.steps.map((s, i) => (
                <li key={i} className={styles[`step_${s.level}`] || ''}>
                  <time>{new Date(s.at).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit', second: '2-digit' })}</time>
                  <span>{s.text}</span>
                </li>
              ))}
            </ol>
            {job.status === 'rolled_back' && job.result?.recovered === false && (
              <p className={styles.danger}>
                <Icon name="warning" size={14} /> {who} is still down. {isSelf ? 'Over SSH, check its logs (pm2 logs behemoth, or journalctl -u behemoth).' : 'Open the Logs app.'}
              </p>
            )}
            {finished && job.status !== 'failed' && job.status !== 'rolled_back' && job.needsRedeploy?.length > 0 && (
              <p className={styles.danger}>
                <Icon name="warning" size={14} /> Not finished yet: {job.needsRedeploy.join(', ')} {job.needsRedeploy.length === 1 ? 'needs' : 'need'} a deploy (Deploy center) to take full effect.
              </p>
            )}
            {finished && (
              <div className={styles.panelActions}>
                <GlassButton onClick={onDone}>Done</GlassButton>
              </div>
            )}
          </>
        )}
      </div>
    </div>
  );
}
