/**
 * =============================================================================
 * desktop/Taskbar.jsx — The glass bar along the bottom of the desktop
 * =============================================================================
 * Left: Behemoth logo + name. Middle: a button per open window (the focused
 * one is highlighted; click = bring to front, or minimize if it's already in
 * front). Right: the Search button (magnifying glass — desktop/SearchBar.jsx,
 * also ⌘K / Ctrl+K), clock and the account menu (who's signed in, Sign out).
 *
 * Deliberately NO background polling: Behemoth signs people out after
 * BEHEMOTH_IDLE_MINUTES without activity, and a timer calling the API would
 * keep the session alive forever on an unattended screen.
 * =============================================================================
 */

import { useEffect, useRef, useState } from 'react';
import { APP_BY_ID, AppIcon } from './apps.jsx';
import { Glass } from 'glassparency';
import logo from '../img/logo-256.png';
import GlassButton from '../components/GlassButton.jsx';
import Icon from '../components/Icon.jsx';
import styles from './Taskbar.module.css';

function Clock() {
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    const t = setInterval(() => setNow(new Date()), 15_000);
    return () => clearInterval(t);
  }, []);
  return (
    <time className={styles.clock} dateTime={now.toISOString()}>
      <span>{now.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}</span>
      <span className={styles.date}>{now.toLocaleDateString([], { month: 'short', day: 'numeric' })}</span>
    </time>
  );
}

export default function Taskbar({ user, wins, activeId, badges = {}, onWindowClick, onSignOut, onSearch }) {
  const [menuOpen, setMenuOpen] = useState(false);
  const menuRef = useRef(null);
  const name = user.displayName || user.username;

  useEffect(() => {
    if (!menuOpen) return undefined;
    const close = (e) => !menuRef.current?.contains(e.target) && setMenuOpen(false);
    const esc = (e) => e.key === 'Escape' && setMenuOpen(false);
    document.addEventListener('pointerdown', close);
    document.addEventListener('keydown', esc);
    return () => {
      document.removeEventListener('pointerdown', close);
      document.removeEventListener('keydown', esc);
    };
  }, [menuOpen]);

  return (
    <footer className={styles.bar}>
      <div className={styles.brand}>
        <img src={logo} alt="" width="30" height="30" />
        <span className={styles.brandText}>Behemoth</span>
      </div>

      <div className={styles.windows}>
        {wins.map((w) => {
          const app = APP_BY_ID[w.app];
          return (
            // Glassparency button: tinted glass for the window in front.
            <Glass
              as="button"
              group={w.id === activeId ? 'buttonTintOn' : 'buttonGhost'}
              key={w.id}
              data-taskbar-win={w.id}
              type="button"
              className={`${styles.winBtn} ${w.id === activeId ? styles.winActive : ''} ${w.min ? styles.winMin : ''}`}
              onClick={() => onWindowClick(w.id)}
              title={app.name}
            >
              <AppIcon id={app.id} className={styles.winIcon} glyphSize={14}>
                {badges[app.id] > 0 && <span className={styles.badge}>{badges[app.id] > 99 ? '99+' : badges[app.id]}</span>}
              </AppIcon>
              <span className={styles.winName}>{app.name}</span>
            </Glass>
          );
        })}
      </div>

      {/* Search Behemoth (also ⌘K / Ctrl+K). */}
      <Glass as="button" group="buttonGhost" type="button" className={styles.searchBtn} onClick={onSearch} aria-label="Search Behemoth" title={`Search (${/Mac|iPhone|iPad/.test(navigator.platform) ? '⌘' : 'Ctrl+'}K)`}>
        <Icon name="search" size={17} />
      </Glass>

      <Clock />

      <div className={styles.account} ref={menuRef}>
        <Glass as="button" group="buttonPrimary" type="button" className={styles.avatar} onClick={() => setMenuOpen((o) => !o)} aria-haspopup="menu" aria-expanded={menuOpen} title={name}>
          {name.slice(0, 1).toUpperCase()}
        </Glass>
        {menuOpen && (
          <div className={styles.menu} role="menu">
            <div className={styles.menuHead}>
              <strong>{name}</strong>
              {user.email && <span>{user.email}</span>}
              <span>
                {user.role === 'admin' ? 'Admin' : user.role === 'operator' ? 'Operator' : 'Viewer (read-only)'}
              </span>
            </div>
            <GlassButton variant="ghost" role="menuitem" className={styles.menuItem} onClick={onSignOut}>
              <Icon name="signOut" /> Sign out
            </GlassButton>
          </div>
        )}
      </div>
    </footer>
  );
}
