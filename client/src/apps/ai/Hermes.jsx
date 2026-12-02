/**
 * =============================================================================
 * apps/ai/Hermes.jsx — Hermes Agent (Phase 20d)
 * =============================================================================
 * Set up (admins, always the SERVER code: an agent that runs tools), open,
 * start / stop, re-create, remove, and point it at a local engine. Hermes
 * runs as one Vessels container on this server (its dashboard + API on
 * 127.0.0.1 only, its own volume) and is opened on its OWN address — this
 * server, port <publicPort> — where Behemoth checks the sign-in (admins only)
 * and signs Hermes in with its sealed token. Its UI opens in a new tab.
 *
 * Its model: a local engine with a context window of 64K+ (Hermes refuses a
 * smaller one), set through Hermes's own API — or any provider set up in
 * Hermes's UI. Server: /api/ai/hermes (routes/ai.js → ai/hermes.js).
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

const openUrl = (port) => `${window.location.protocol}//${window.location.hostname}:${port}/`;

/** Local engines Hermes can use (this server, the AI network, ≥ 64K) with their models. */
function useEngineChoices(minCtx) {
  const { data: eng } = usePoll('/ai/engines', 60_000);
  const { data: tg } = usePoll('/ai/targets', 60_000);
  const local = (eng?.engines || []).filter((e) => !e.on);
  const ok = local.filter((e) => e.network === 'bhm-ai' && e.ctx >= minCtx);
  const short = local.filter((e) => !(e.network === 'bhm-ai' && e.ctx >= minCtx));
  const choices = (tg?.targets || []).filter((t) => t.type === 'engine' && ok.some((e) => e.id === t.engineId));
  return { choices, short };
}

function EnginePicker({ minCtx, pick, setPick, emptyLabel }) {
  const { choices, short } = useEngineChoices(minCtx);
  return (
    <>
      <label className={s.label}>
        Its model
        <select className={s.input} value={pick} onChange={(e) => setPick(e.target.value)}>
          <option value="">{emptyLabel}</option>
          {choices.map((t) => (
            <option key={`${t.engineId} ${t.model}`} value={`${t.engineId} ${t.model}`}>
              {t.label}
            </option>
          ))}
        </select>
      </label>
      {short.length > 0 && <p className={a.meta}>{short.map((e) => e.label).join(', ')}: Hermes needs a context window of 64K tokens or more — add the engine again with a context size of 65536 (Engines tab) to use it here.</p>}
      <p className={a.meta}>Pick a model whose chat template handles tools (Qwen3, Llama 3.1+). On a CPU a small model takes minutes per answer — Hermes&apos;s prompt is long.</p>
    </>
  );
}

const split = (pick) => (pick ? { engineId: pick.split(' ')[0], model: pick.slice(pick.indexOf(' ') + 1) } : {});

function SetUp({ minCtx, onDone, onCancel }) {
  const [port, setPort] = useState('');
  const [apiPort, setApiPort] = useState('');
  const [pick, setPick] = useState('');
  const [step, setStep] = useState('form');
  const body = (code) => ({ port: Number(port) || 9119, apiPort: Number(apiPort) || 8642, ...split(pick), code });
  if (step === 'code')
    return (
      <ServerCodeDialog
        title="Set up Hermes Agent?"
        text="Hermes is an AI agent that runs tools: it can run commands and use the internet inside its container. The image (≈ 4.4 GB) downloads first."
        confirmLabel="Set up"
        onSubmit={(code) => api.post('/ai/hermes', body(code))}
        onDone={onDone}
        onCancel={() => setStep('form')}
      />
    );
  return (
    <div className={s.dialogWrap} onMouseDown={(e) => e.target === e.currentTarget && onCancel()}>
      <form className={s.dialog} onSubmit={(e) => (e.preventDefault(), setStep('code'))} role="dialog" aria-modal="true" aria-labelledby="hm-setup">
        <h3 id="hm-setup">Set up Hermes Agent</h3>
        <p className={a.meta}>One container on this server, from the pinned official image. Its own storage; no access to the server&apos;s files or Docker. Reached only through Behemoth, which signs it in.</p>
        <EnginePicker minCtx={minCtx} pick={pick} setPick={setPick} emptyLabel="Set it up in Hermes itself (a cloud key, or a server it can reach)" />
        <div className={s.row}>
          <label className={s.label} style={{ flex: 1 }}>
            Dashboard port (127.0.0.1)
            <input className={`${s.input} ${s.mono}`} value={port} onChange={(e) => setPort(e.target.value.replace(/\D/g, ''))} placeholder="9119" />
          </label>
          <label className={s.label} style={{ flex: 1 }}>
            API port (127.0.0.1)
            <input className={`${s.input} ${s.mono}`} value={apiPort} onChange={(e) => setApiPort(e.target.value.replace(/\D/g, ''))} placeholder="8642" />
          </label>
        </div>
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

function ModelDialog({ minCtx, onDone, onCancel }) {
  const [pick, setPick] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const save = async (e) => {
    e.preventDefault();
    setBusy(true);
    setErr('');
    try {
      await api.post('/ai/hermes/model', split(pick));
      onDone();
    } catch (e2) {
      if (!e2.cancelled) setErr(e2.message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className={s.dialogWrap} onMouseDown={(e) => e.target === e.currentTarget && !busy && onCancel()}>
      <form className={s.dialog} onSubmit={save} role="dialog" aria-modal="true" aria-labelledby="hm-model">
        <h3 id="hm-model">Hermes&apos;s model</h3>
        <EnginePicker minCtx={minCtx} pick={pick} setPick={setPick} emptyLabel="Pick a local engine…" />
        {err && <p className={s.warnBox}>{err}</p>}
        <div className={s.row}>
          <span className={s.spacer} />
          <GlassButton variant="ghost" onClick={onCancel} disabled={busy}>
            Cancel
          </GlassButton>
          <GlassButton variant="primary" type="submit" disabled={busy || !pick}>
            {busy ? 'Setting…' : 'Use it'}
          </GlassButton>
        </div>
      </form>
    </div>
  );
}

export default function Hermes({ isAdmin }) {
  const { data, error, refresh } = usePoll('/ai/hermes', 10_000);
  const [dialog, setDialog] = useState(null); // 'setup' | 'model' | 'recreate' | 'remove'
  const [busy, setBusy] = useState('');
  const [err, setErr] = useState('');
  const hm = data?.hermes;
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
  const m = hm?.model;
  return (
    <section className={a.card}>
      <div className={s.row}>
        <strong>Hermes Agent</strong>
        {hm && !hm.set && <span className={s.pill}>not set up</span>}
        {hm?.set && <span className={`${s.pill} ${hm.answers ? s.pillOk : hm.state === 'running' ? '' : s.pillBad}`}>{hm.answers ? 'ready' : hm.state === 'running' ? 'starting' : hm.state}</span>}
        <span className={a.meta}>{hm?.set ? `127.0.0.1:${hm.port} · API ${hm.apiPort} · opens on port ${hm.publicPort}` : <span className={s.mono}>{hm?.image}</span>}</span>
        <span className={s.spacer} />
        {isAdmin && hm && !hm.set && (
          <GlassButton variant="primary" disabled={Boolean(hm.unavailable)} onClick={() => setDialog('setup')}>
            <Icon name="plus" /> Set up
          </GlassButton>
        )}
        {isAdmin && hm?.set && (
          <a className={a.linkBtn} href={openUrl(hm.publicPort)} target="_blank" rel="noopener noreferrer" aria-disabled={!hm.answers}>
            <Icon name="link" size={13} /> Open Hermes
          </a>
        )}
      </div>
      <p className={a.meta}>Nous Research&apos;s open-source agent: memories, skills, scheduled tasks, messaging platforms — with its own dashboard.</p>
      {(error || err) && <p className={s.warnBox}>{err || error}</p>}
      {hm?.set && (
        <p className={a.meta}>
          Model:{' '}
          {m ? (
            <>
              <span className={s.mono}>{m.model}</span> {m.state === 'pending' ? '(being set — Hermes is starting)' : ''}
            </>
          ) : (
            'set up in Hermes itself, or pick a local engine'
          )}
        </p>
      )}
      {m?.state === 'failed' && <p className={s.warnBox}>Setting its model failed: {m.error}</p>}
      {hm?.originsChanged && <p className={s.warnBox}>Behemoth&apos;s address changed since Hermes was set up — re-create it.</p>}
      {hm?.state === 'missing' && <p className={s.warnBox}>Its container is gone (its storage is kept) — re-create it.</p>}
      {isAdmin && hm?.set && (
        <div className={s.row}>
          {hm.state === 'running' ? (
            <GlassButton variant="small" disabled={Boolean(busy)} onClick={() => go('stop', () => api.post('/ai/hermes/stop'))}>
              <Icon name="stop" size={12} /> Stop
            </GlassButton>
          ) : (
            <GlassButton variant="small" disabled={Boolean(busy) || hm.state === 'missing'} onClick={() => go('start', () => api.post('/ai/hermes/start'))}>
              <Icon name="play" size={12} /> Start
            </GlassButton>
          )}
          <GlassButton variant="small" disabled={Boolean(busy) || !hm.answers} onClick={() => setDialog('model')}>
            Use a local engine
          </GlassButton>
          <GlassButton variant="small" disabled={Boolean(busy)} onClick={() => setDialog('recreate')}>
            Re-create
          </GlassButton>
          <GlassButton variant="small" disabled={Boolean(busy)} onClick={() => setDialog('remove')} aria-label="Remove Hermes Agent">
            <Icon name="trash" size={13} />
          </GlassButton>
        </div>
      )}
      {dialog === 'setup' && <SetUp minCtx={hm.minCtx} onCancel={() => setDialog(null)} onDone={done} />}
      {dialog === 'model' && <ModelDialog minCtx={hm.minCtx} onCancel={() => setDialog(null)} onDone={done} />}
      {dialog === 'recreate' && (
        <ServerCodeDialog
          title="Re-create Hermes Agent?"
          text="A new container with new secrets and Behemoth's current address. Its storage — Hermes's settings, memories, skills and sessions — is kept."
          confirmLabel="Re-create"
          onSubmit={(code) => api.post('/ai/hermes/recreate', { code })}
          onDone={done}
          onCancel={() => setDialog(null)}
        />
      )}
      {dialog === 'remove' && (
        <ConfirmPanel
          title="Remove Hermes Agent?"
          text="Its container goes. Its storage stays in the volume bhm-hermes (set it up again to use it)."
          busy={busy === 'rm'}
          error={err}
          onCancel={() => (setDialog(null), setErr(''))}
          actions={[{ label: 'Remove', variant: 'danger', onClick: () => go('rm', () => api.del('/ai/hermes')).then(() => setDialog(null)) }]}
        />
      )}
    </section>
  );
}
