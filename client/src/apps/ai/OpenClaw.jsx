/**
 * =============================================================================
 * apps/ai/OpenClaw.jsx — OpenClaw, the AI agent (Phase 20, slice 3)
 * =============================================================================
 * Set up (admins, always the SERVER code: an agent that runs tools), open,
 * start / stop, re-create, remove. OpenClaw runs as one Vessels container on
 * this server (its gateway on 127.0.0.1 only, its own volume) and is opened
 * on its OWN address — this server, port <publicPort> — where Behemoth checks
 * the sign-in (admins only) and passes it through. Its UI is OpenClaw's own,
 * in a new browser tab.
 *
 * Its model: pick a local engine on this server at set-up (written once into
 * OpenClaw's settings), or set one up in OpenClaw itself (incl. cloud keys).
 * Server: /api/ai/openclaw (routes/ai.js → ai/openclaw.js).
 * =============================================================================
 */

import { useState } from 'react';
import usePoll from '../../lib/usePoll.js';
import { api } from '../../lib/api.js';
import GlassButton from '../../components/GlassButton.jsx';
import ConfirmPanel from '../../components/ConfirmPanel.jsx';
import ServerCodeDialog from '../../components/ServerCodeDialog.jsx';
import Icon from '../../components/Icon.jsx';
import s from '../soc/soc.module.css';
import a from './AI.module.css';

const RISKY = 'runs OpenClaw, an AI agent that runs tools';

/** OpenClaw's address: this page's host on OpenClaw's public port. */
const openUrl = (port) => `${window.location.protocol}//${window.location.hostname}:${port}/`;

function SetUp({ onDone, onCancel }) {
  const { data: eng } = usePoll('/ai/engines', 60_000);
  const { data: tg } = usePoll('/ai/targets', 60_000);
  const [port, setPort] = useState('');
  const [pick, setPick] = useState('');
  const [step, setStep] = useState('form');
  // Local engines on the AI network, with the models they serve.
  const usable = (eng?.engines || []).filter((e) => !e.on && e.network === 'bhm-ai');
  const older = (eng?.engines || []).filter((e) => !e.on && e.network !== 'bhm-ai');
  const choices = (tg?.targets || []).filter((t) => t.type === 'engine' && usable.some((e) => e.id === t.engineId));
  const chosen = choices.find((t) => `${t.engineId} ${t.model}` === pick);
  const body = (code) => ({ port: Number(port) || 18789, ...(chosen ? { engineId: chosen.engineId, model: chosen.model } : {}), code });
  if (step === 'code')
    return (
      <ServerCodeDialog
        title="Set up OpenClaw?"
        text={`OpenClaw ${RISKY.replace('runs OpenClaw, ', 'is ')}: it can run commands and use the internet inside its container. The image (≈ 3 GB) downloads first.`}
        confirmLabel="Set up"
        onSubmit={(code) => api.post('/ai/openclaw', body(code))}
        onDone={onDone}
        onCancel={() => setStep('form')}
      />
    );
  return (
    <div className={s.dialogWrap} onMouseDown={(e) => e.target === e.currentTarget && onCancel()}>
      <form className={s.dialog} onSubmit={(e) => (e.preventDefault(), setStep('code'))} role="dialog" aria-modal="true" aria-labelledby="oc-setup">
        <h3 id="oc-setup">Set up OpenClaw</h3>
        <p className={a.meta}>One container on this server, from the pinned image. Its own storage; no access to the server&apos;s files or Docker. Reached only through Behemoth.</p>
        <label className={s.label}>
          Its model
          <select className={s.input} value={pick} onChange={(e) => setPick(e.target.value)}>
            <option value="">Set it up in OpenClaw itself (a local server or a cloud key)</option>
            {choices.map((t) => (
              <option key={`${t.engineId} ${t.model}`} value={`${t.engineId} ${t.model}`}>
                {t.label}
              </option>
            ))}
          </select>
        </label>
        {older.length > 0 && <p className={a.meta}>{older.map((e) => e.label).join(', ')}: made before OpenClaw&apos;s network existed — remove and add it again (its models stay) to use it here.</p>}
        {/* Learnt in the browser check (2026-12-01): Gemma 3's chat template refuses OpenClaw's requests;
            Qwen3 1.7B on a CPU answered, after ≈ 3½ minutes (OpenClaw's prompt is long). */}
        {chosen && <p className={a.meta}>OpenClaw needs a model whose chat template handles tools — Qwen3 or Llama 3.1 and newer (Gemma 3&apos;s refuses). Its prompt is long: on a CPU a small model takes minutes per answer. You can change the model in OpenClaw later.</p>}
        <label className={s.label}>
          Gateway port (on 127.0.0.1 — never the internet)
          <input className={`${s.input} ${s.mono}`} value={port} onChange={(e) => setPort(e.target.value.replace(/\D/g, ''))} placeholder="18789" />
        </label>
        <div className={s.row}>
          <span className={s.spacer} />
          <GlassButton variant="ghost" onClick={onCancel}>
            Cancel
          </GlassButton>
          <GlassButton variant="primary" type="submit">
            Next
          </GlassButton>
        </div>
      </form>
    </div>
  );
}

export default function OpenClaw({ isAdmin }) {
  const { data, error, refresh } = usePoll('/ai/openclaw', 10_000);
  const [dialog, setDialog] = useState(null); // 'setup' | 'recreate' | 'remove'
  const [busy, setBusy] = useState('');
  const [err, setErr] = useState('');
  const oc = data?.openclaw;
  const go = async (key, fn) => {
    setBusy(key);
    setErr('');
    try {
      await fn();
      refresh();
    } catch (e) {
      if (!e.cancelled) setErr(e.message);
    } finally {
      setBusy('');
    }
  };
  const done = () => (setDialog(null), refresh());
  return (
    <div className={a.col}>
      <p className={a.meta}>
        OpenClaw is an AI agent: it chats, runs commands and tools, and can answer on Telegram, Slack and more. Behemoth runs it in a locked-down container and is the only way in — it opens on its own address, for Behemoth admins only.
      </p>
      {(error || err) && <p className={s.warnBox}>{err || error}</p>}
      {oc?.unavailable && <p className={s.warnBox}>{oc.unavailable}</p>}
      {oc && !oc.set && (
        <section className={a.card}>
          <div className={s.row}>
            <strong>OpenClaw</strong>
            <span className={s.pill}>not set up</span>
            <span className={`${a.meta} ${s.mono}`}>{oc.image}</span>
            <span className={s.spacer} />
            {isAdmin && (
              <GlassButton variant="primary" disabled={Boolean(oc.unavailable)} onClick={() => setDialog('setup')}>
                <Icon name="plus" /> Set up
              </GlassButton>
            )}
          </div>
          <p className={a.meta}>Needs the server code. Uses a local engine on this server, or a model you set up in OpenClaw (a cloud key there sends your conversations to that company).</p>
        </section>
      )}
      {oc?.set && (
        <section className={a.card}>
          <div className={s.row}>
            <strong>OpenClaw</strong>
            <span className={`${s.pill} ${oc.answers ? s.pillOk : oc.state === 'running' ? '' : s.pillBad}`}>{oc.answers ? 'ready' : oc.state === 'running' ? 'starting' : oc.state}</span>
            <span className={a.meta}>
              127.0.0.1:{oc.port} · opens on port {oc.publicPort}
              {oc.seed?.model ? ` · first model ${oc.seed.model}` : ''}
            </span>
            <span className={s.spacer} />
            {isAdmin && (
              <a className={a.linkBtn} href={openUrl(oc.publicPort)} target="_blank" rel="noopener noreferrer" aria-disabled={!oc.answers}>
                <Icon name="link" size={13} /> Open OpenClaw
              </a>
            )}
          </div>
          {oc.originsChanged && <p className={s.warnBox}>Behemoth&apos;s address changed since OpenClaw was set up — re-create it so its UI accepts the new one.</p>}
          {oc.state === 'missing' && <p className={s.warnBox}>Its container is gone (its storage is kept) — re-create it.</p>}
          {isAdmin && (
            <div className={s.row}>
              {oc.state === 'running' ? (
                <GlassButton variant="small" disabled={Boolean(busy)} onClick={() => go('stop', () => api.post('/ai/openclaw/stop'))}>
                  <Icon name="stop" size={12} /> Stop
                </GlassButton>
              ) : (
                <GlassButton variant="small" disabled={Boolean(busy) || oc.state === 'missing'} onClick={() => go('start', () => api.post('/ai/openclaw/start'))}>
                  <Icon name="play" size={12} /> Start
                </GlassButton>
              )}
              <GlassButton variant="small" disabled={Boolean(busy)} onClick={() => setDialog('recreate')}>
                Re-create
              </GlassButton>
              <GlassButton variant="small" disabled={Boolean(busy)} onClick={() => setDialog('remove')} aria-label="Remove OpenClaw">
                <Icon name="trash" size={13} />
              </GlassButton>
            </div>
          )}
          <p className={a.meta}>Signed in to Behemoth in this browser = signed in to OpenClaw. Every opening is in the audit log. AI Chat can talk to it too (admins).</p>
        </section>
      )}
      {dialog === 'setup' && <SetUp onCancel={() => setDialog(null)} onDone={done} />}
      {dialog === 'recreate' && (
        <ServerCodeDialog
          title="Re-create OpenClaw?"
          text="A new container with fresh sign-in settings and Behemoth's current address. Its storage — OpenClaw's own settings, agents and conversations — is kept."
          confirmLabel="Re-create"
          onSubmit={(code) => api.post('/ai/openclaw/recreate', { code })}
          onDone={done}
          onCancel={() => setDialog(null)}
        />
      )}
      {dialog === 'remove' && (
        <ConfirmPanel
          title="Remove OpenClaw?"
          text="Its container goes. Its storage stays in the volume bhm-openclaw (set it up again to use it)."
          busy={busy === 'rm'}
          error={err}
          onCancel={() => (setDialog(null), setErr(''))}
          actions={[{ label: 'Remove', variant: 'danger', onClick: () => go('rm', () => api.del('/ai/openclaw')).then(() => setDialog(null)) }]}
        />
      )}
    </div>
  );
}
