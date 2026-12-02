/**
 * =============================================================================
 * apps/ai/Agents.jsx — The AI agents Behemoth runs (Phase 20)
 * =============================================================================
 * OpenClaw (slice 3, OpenClaw.jsx) and Hermes Agent (20d, Hermes.jsx): each
 * one locked-down container on this server, set up with the server code,
 * opened on its own address through Behemoth's sign-in (admins only), and
 * a target in AI Chat.
 * =============================================================================
 */

import OpenClaw from './OpenClaw.jsx';
import Hermes from './Hermes.jsx';
import a from './AI.module.css';

export default function Agents({ isAdmin }) {
  return (
    <div className={a.col}>
      <OpenClaw isAdmin={isAdmin} />
      <Hermes isAdmin={isAdmin} />
    </div>
  );
}
