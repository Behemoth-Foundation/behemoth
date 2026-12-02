/**
 * =============================================================================
 * App.jsx — Signed out → Login screen; signed in → the Desktop
 * =============================================================================
 * Also:
 *   - the signed-in person's preferences (theme + wallpaper, Settings →
 *     Appearance), loaded with /auth/me and shared with the Settings app
 *     through AppContext so a change shows at once
 *   - the step-up 2FA pop-up: when the API answers STEP_UP_REQUIRED,
 *     lib/api.js calls requestStepUp(), which opens StepUpDialog and resolves
 *     true (code accepted → the request is repeated) or false (cancelled)
 * =============================================================================
 */

import { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react';
import { api, setApiHandlers } from './lib/api.js';
import { setThemePref } from './lib/theme.js';
import Login from './login/Login.jsx';
import Setup from './setup/Setup.jsx';
import Desktop from './desktop/Desktop.jsx';
import Wallpaper from './desktop/Wallpaper.jsx';
import StepUpDialog from './components/StepUpDialog.jsx';

/** { user, prefs, setPrefs } for any window (the Settings app). */
const AppContext = createContext(null);
export const useApp = () => useContext(AppContext);

export default function App() {
  // undefined = still checking, null = signed out, object = signed in
  const [user, setUser] = useState(undefined);
  const [prefs, setPrefsState] = useState(null);
  // What this server can do (from /auth/me) — e.g. { container: true } hides
  // the host-only apps (desktop/apps.jsx appsFor()).
  const [caps, setCaps] = useState({});
  // The setup wizard's server (install.sh --gui) answers /api/setup/info with
  // { mode: 'setup' } → show the wizard instead of the sign-in page.
  // undefined = still asking, null = normal Behemoth.
  const [setupInfo, setSetupInfo] = useState(undefined);
  const [signedOutReason, setSignedOutReason] = useState('');
  const [stepUpOpen, setStepUpOpen] = useState(false);
  const stepUpResolve = useRef(null);

  /** New preferences (from /auth/me or the Settings app): apply them. */
  const setPrefs = useCallback((p) => {
    setPrefsState(p);
    if (p?.theme) setThemePref(p.theme);
  }, []);

  const handleSignedOut = useCallback((reason) => {
    setUser(null);
    setPrefsState(null);
    setSignedOutReason(reason && reason !== 'Please sign in.' ? reason : '');
  }, []);

  const loadMe = useCallback(
    () =>
      api
        .get('/auth/me', { quiet401: true })
        .then((data) => {
          setUser(data.user);
          setPrefs(data.prefs);
          setCaps(data.capabilities || {});
        })
        .catch(() => setUser(null)),
    [setPrefs],
  );

  useEffect(() => {
    setApiHandlers({
      onSignedOut: handleSignedOut,
      requestStepUp: () =>
        new Promise((resolve) => {
          stepUpResolve.current = resolve;
          setStepUpOpen(true);
        }),
    });
    fetch('/api/setup/info')
      .then((r) => (r.ok ? r.json() : null))
      .catch(() => null)
      .then((info) => {
        if (info?.mode === 'setup') return setSetupInfo(info);
        setSetupInfo(null);
        return loadMe();
      });
  }, [handleSignedOut, loadMe]);

  const finishStepUp = (ok) => {
    setStepUpOpen(false);
    stepUpResolve.current?.(ok);
    stepUpResolve.current = null;
  };

  const signOut = async () => {
    try {
      await api.post('/auth/logout');
    } finally {
      setUser(null);
      setPrefsState(null);
      setSignedOutReason('');
    }
  };

  if (setupInfo === undefined) return null; // a moment: setup or normal?
  if (setupInfo) {
    return (
      <>
        <Wallpaper background={null} />
        <Setup info={setupInfo} />
      </>
    );
  }

  return (
    <AppContext.Provider value={{ user, prefs, setPrefs, caps, setCaps }}>
      <Wallpaper background={user ? prefs?.background : null} />
      {user === undefined ? null : user ? (
        <Desktop user={user} caps={caps} onSignOut={signOut} />
      ) : (
        // Signed in → load their preferences (and the role) with /auth/me.
        <Login notice={signedOutReason} onSignedIn={() => loadMe()} />
      )}
      {stepUpOpen && <StepUpDialog onDone={finishStepUp} />}
    </AppContext.Provider>
  );
}
