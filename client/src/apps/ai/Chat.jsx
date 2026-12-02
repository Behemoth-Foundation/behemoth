/**
 * =============================================================================
 * apps/ai/Chat.jsx — AI Chat (Phase 20, slice 2)
 * =============================================================================
 * Your conversations (left) and one open conversation (right). A new
 * conversation picks WHAT to talk to: a model of a running local engine, or a
 * cloud model (Anthropic / OpenAI — when an admin added a key). A cloud
 * conversation is marked: what you type there leaves your servers. Admins
 * can also talk to OpenClaw (slice 3) and Hermes Agent (20d) — marked as
 * agents that run tools.
 *
 * Sending: POST /api/ai/chats/:id/messages, read as Server-Sent Events
 * (delta / notice / done / error) with fetch — the answer appears as it's
 * written; Stop aborts the request (the server stops the model and keeps what
 * arrived). Conversations are saved in Behemoth, yours only; delete any.
 * Answers are shown as text with ``` code blocks — no HTML is ever rendered.
 * =============================================================================
 */

import { useEffect, useRef, useState } from 'react';
import usePoll from '../../lib/usePoll.js';
import { api } from '../../lib/api.js';
import GlassButton from '../../components/GlassButton.jsx';
import Icon from '../../components/Icon.jsx';
import s from '../soc/soc.module.css';
import a from './AI.module.css';

/** Text with ``` fenced code blocks — as React text nodes only (never HTML). */
function Rich({ text }) {
  const parts = String(text || '').split(/```/);
  return parts.map((p, i) =>
    i % 2 ? (
      <pre key={i} className={a.code}>
        {p.replace(/^[\w+-]*\n/, '')}
      </pre>
    ) : (
      <span key={i} className={a.prose}>
        {p}
      </span>
    ),
  );
}

function NewChat({ onCancel, onMade }) {
  const { data, error } = usePoll('/ai/targets', 60_000);
  const [pick, setPick] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const list = data?.targets || [];
  const key = (t) => JSON.stringify([t.type, t.engineId || t.provider, t.model]);
  const chosen = list.find((t) => key(t) === pick) || list.find((t) => t.recommended) || list[0];
  const go = async () => {
    setBusy(true);
    setErr('');
    try {
      const { type, engineId, provider, model } = chosen;
      onMade((await api.post('/ai/chats', { target: { type, engineId, provider, model } })).chat);
    } catch (e) {
      if (!e.cancelled) setErr(e.message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className={s.dialogWrap} onMouseDown={(e) => e.target === e.currentTarget && !busy && onCancel()}>
      <div className={s.dialog} role="dialog" aria-modal="true" aria-labelledby="ai-new">
        <h3 id="ai-new">New conversation</h3>
        {(error || err) && <p className={s.warnBox}>{err || error}</p>}
        {!data && <p className={a.meta}>Asking the engines and providers…</p>}
        {data && !list.length && <p className={a.meta}>Nothing to talk to yet: add an engine (Engines tab) and give it a model, or a cloud key (Cloud tab, admins).</p>}
        {list.length > 0 && (
          <label className={s.label}>
            Talk to
            <select className={s.input} value={chosen ? key(chosen) : ''} onChange={(e) => setPick(e.target.value)}>
              <optgroup label="On your servers">
                {list
                  .filter((t) => !t.cloud && !t.agent)
                  .map((t) => (
                    <option key={key(t)} value={key(t)}>
                      {t.label}
                      {t.streams ? '' : ' (answers in one piece)'}
                    </option>
                  ))}
              </optgroup>
              {list.some((t) => t.agent) && (
                <optgroup label="Agent — runs tools (admins)">
                  {list
                    .filter((t) => t.agent)
                    .map((t) => (
                      <option key={key(t)} value={key(t)}>
                        {t.label}
                      </option>
                    ))}
                </optgroup>
              )}
              <optgroup label="Cloud — leaves your servers">
                {list
                  .filter((t) => t.cloud)
                  .map((t) => (
                    <option key={key(t)} value={key(t)}>
                      {t.label}
                    </option>
                  ))}
              </optgroup>
            </select>
          </label>
        )}
        {chosen?.agent && <p className={s.warnBox}>{chosen.type === 'hermes' ? 'Hermes Agent' : 'OpenClaw'} is an agent: it can run commands and use the internet inside its container, and it uses the model set up in it — which may be a cloud model.</p>}
        {chosen?.cloud && <p className={s.warnBox}>What you type in this conversation is sent to {chosen.provider === 'anthropic' ? 'Anthropic' : 'OpenAI'} — it leaves your servers.</p>}
        <div className={s.row}>
          <span className={s.spacer} />
          <GlassButton variant="ghost" onClick={onCancel} disabled={busy}>
            Cancel
          </GlassButton>
          <GlassButton variant="primary" onClick={go} disabled={busy || !chosen}>
            Start
          </GlassButton>
        </div>
      </div>
    </div>
  );
}

/** Read the answer's Server-Sent Events from a fetch response. */
async function readEvents(res, on) {
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let i;
    while ((i = buf.indexOf('\n\n')) >= 0) {
      const block = buf.slice(0, i);
      buf = buf.slice(i + 2);
      const ev = /^event: (.+)$/m.exec(block)?.[1];
      const data = /^data: (.+)$/m.exec(block)?.[1];
      if (ev && data) on(ev, JSON.parse(data));
    }
  }
}

function Conversation({ id, onChanged }) {
  const [c, setC] = useState(null);
  const [err, setErr] = useState('');
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const abort = useRef(null);
  const bottom = useRef(null);
  useEffect(() => {
    setC(null);
    api
      .get(`/ai/chats/${id}`)
      .then(setC)
      .catch((e) => setErr(e.message));
  }, [id]);
  // (a block body: newer browsers make scrollIntoView return a Promise — never hand that to React)
  useEffect(() => {
    bottom.current?.scrollIntoView({ block: 'end' });
  }, [c]);

  const send = async (e) => {
    e?.preventDefault();
    const content = text.trim();
    if (!content || busy) return;
    setBusy(true);
    setErr('');
    setText('');
    const answer = { role: 'assistant', content: '', streaming: true };
    setC((x) => ({ ...x, messages: [...x.messages, { role: 'user', content }, answer] }));
    const update = (fn) => setC((x) => ({ ...x, messages: x.messages.map((m, i) => (i === x.messages.length - 1 ? fn(m) : m)) }));
    const ac = new AbortController();
    abort.current = ac;
    try {
      const res = await fetch(`/api/ai/chats/${id}/messages`, { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ content }), signal: ac.signal });
      if (!res.ok) {
        const j = await res.json().catch(() => ({}));
        throw new Error(j.error || `Failed (${res.status})`);
      }
      await readEvents(res, (ev, d) => {
        if (ev === 'delta') update((m) => ({ ...m, content: m.content + d.text }));
        if (ev === 'notice') update((m) => ({ ...m, notice: d.text }));
        if (ev === 'error') update((m) => ({ ...m, error: d.message, streaming: false }));
        if (ev === 'done') update((m) => ({ ...m, stop: d.stop, streaming: false }));
      });
    } catch (e2) {
      if (e2.name === 'AbortError') update((m) => ({ ...m, stop: 'stopped', streaming: false }));
      else update((m) => ({ ...m, error: e2.message, streaming: false }));
    } finally {
      abort.current = null;
      setBusy(false);
      onChanged();
    }
  };

  if (err && !c) return <p className={s.warnBox}>{err}</p>;
  if (!c) return <p className={a.meta}>Loading…</p>;
  const t = c.target;
  return (
    <div className={a.convo}>
      <div className={a.convoHead}>
        <strong>{c.title}</strong>
        <span className={a.meta}>{t.model}</span>
        {(t.type === 'openclaw' || t.type === 'hermes') && <span className={`${s.pill} ${s.pillBad}`}>{t.type === 'hermes' ? 'Hermes Agent' : 'OpenClaw'} — an agent that runs tools</span>}
        {c.cloud && <span className={`${s.pill} ${s.pillBad}`}>cloud — {t.provider === 'anthropic' ? 'Anthropic' : 'OpenAI'}, leaves your servers</span>}
      </div>
      <div className={a.messages}>
        {c.messages.length === 0 && <p className={a.meta}>Ask anything.</p>}
        {c.messages.map((m, i) => (
          <div key={i} className={`${a.msg} ${m.role === 'user' ? a.mine : ''}`}>
            <Rich text={m.content} />
            {m.streaming && !m.content && <span className={a.meta}>Thinking…</span>}
            {m.notice && <p className={a.notice}>{m.notice}</p>}
            {m.error && <p className={s.warnBox}>{m.error}</p>}
            {m.stop === 'stopped' && <span className={a.meta}> (stopped)</span>}
            {m.stop === 'length' || m.stop === 'max_tokens' ? <span className={a.meta}> (cut off — the length limit)</span> : null}
          </div>
        ))}
        <div ref={bottom} />
      </div>
      {err && <p className={s.warnBox}>{err}</p>}
      <form className={a.composer} onSubmit={send}>
        <textarea
          className={`${s.input} ${a.box}`}
          rows={3}
          value={text}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => e.key === 'Enter' && !e.shiftKey && (e.preventDefault(), send())}
          placeholder={c.cloud ? 'Message (sent to the cloud)…' : t.type === 'openclaw' ? 'Message to OpenClaw…' : t.type === 'hermes' ? 'Message to Hermes…' : 'Message (stays on your servers)…'}
          aria-label="Message"
        />
        {busy ? (
          <GlassButton variant="danger" onClick={() => abort.current?.abort()}>
            <Icon name="stop" size={12} /> Stop
          </GlassButton>
        ) : (
          <GlassButton variant="primary" type="submit" disabled={!text.trim()}>
            Send
          </GlassButton>
        )}
      </form>
    </div>
  );
}

export default function Chat() {
  const { data, refresh } = usePoll('/ai/chats', 60_000);
  const [open, setOpen] = useState(null);
  const [making, setMaking] = useState(false);
  const chats = data?.chats || [];
  const current = open || chats[0]?.id || null;
  const del = async (id) => {
    await api.del(`/ai/chats/${id}`).catch(() => {});
    if (current === id) setOpen(null);
    refresh();
  };
  return (
    <div className={a.chat}>
      <aside className={a.side}>
        <GlassButton variant="primary" onClick={() => setMaking(true)}>
          <Icon name="plus" /> New conversation
        </GlassButton>
        {chats.map((c) => (
          <div key={c.id} className={`${a.item} ${c.id === current ? a.itemOn : ''}`}>
            <button type="button" className={a.itemBtn} onClick={() => setOpen(c.id)}>
              <span className={a.itemTitle}>{c.title}</span>
              <span className={a.meta}>
                {c.cloud ? '☁ ' : ''}
                {c.target.model}
              </span>
            </button>
            <button type="button" className={a.itemDel} onClick={() => del(c.id)} aria-label={`Delete ${c.title}`}>
              <Icon name="trash" size={12} />
            </button>
          </div>
        ))}
      </aside>
      <section className={a.main}>{current ? <Conversation key={current} id={current} onChanged={refresh} /> : <p className={a.empty}>Start a conversation — with a model on your servers, or in the cloud.</p>}</section>
      {making && <NewChat onCancel={() => setMaking(false)} onMade={(c) => (setMaking(false), setOpen(c.id), refresh())} />}
    </div>
  );
}
