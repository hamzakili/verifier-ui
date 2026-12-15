import { createContext, useCallback, useContext, useEffect, useState } from 'react';
import { KeyRound, Loader2, ShieldCheck, WifiOff } from 'lucide-react';
import { api } from '../lib/api';
import { clearToken, normalizeTokenInput, onAuthRequired, setToken } from '../lib/auth';

const AuthContext = createContext({ session: null, signOut: () => {} });
export const useAuth = () => useContext(AuthContext);

const REASONS = {
  token_expired: 'Your access token has expired. Paste a new one to continue.',
  invalid_token: 'That access token is not valid (or was revoked).',
  unauthenticated: 'Sign in with your access token to continue.',
};

/**
 * Renders the app only once the API accepts the stored access token (GET /api/auth/session).
 * Without one, or after any 401, shows the sign-in form. With AUTH_MODE=off on the server the app
 * opens directly.
 */
export function AuthGate({ children }) {
  const [state, setState] = useState({ phase: 'checking', session: null, message: null });

  const check = useCallback(async (message = null) => {
    setState((s) => ({ ...s, phase: 'checking' }));
    try {
      const session = await api.session();
      setState({ phase: 'ready', session, message: null });
    } catch (err) {
      if (err.status === 401) setState({ phase: 'signin', session: null, message: message || REASONS[err.code] || REASONS.unauthenticated });
      else setState({ phase: 'offline', session: null, message: err.message });
    }
  }, []);

  useEffect(() => {
    check();
  }, [check]);

  // Any 401 later on (token revoked or expired while the app is open): back to the sign-in form.
  useEffect(
    () =>
      onAuthRequired((code) => {
        clearToken();
        setState({ phase: 'signin', session: null, message: REASONS[code] || REASONS.unauthenticated });
      }),
    [],
  );

  const signOut = useCallback(() => {
    clearToken();
    setState({ phase: 'signin', session: null, message: 'You are signed out.' });
  }, []);

  if (state.phase === 'ready') return <AuthContext.Provider value={{ session: state.session, signOut }}>{children}</AuthContext.Provider>;
  if (state.phase === 'checking') {
    return (
      <div className="flex min-h-screen items-center justify-center text-sm text-slate-500">
        <Loader2 className="mr-2 h-4 w-4 animate-spin" /> Connecting…
      </div>
    );
  }
  if (state.phase === 'offline') {
    return (
      <div className="flex min-h-screen items-center justify-center p-4">
        <div className="card max-w-md p-6 text-center">
          <WifiOff className="mx-auto h-6 w-6 text-red-500" />
          <p className="mt-2 text-sm text-slate-700">{state.message}</p>
          <button className="btn-secondary mt-4" onClick={() => check()}>Try again</button>
        </div>
      </div>
    );
  }
  return <SignIn message={state.message} onSignedIn={() => check()} />;
}

function SignIn({ message, onSignedIn }) {
  const [value, setValue] = useState('');
  const [remember, setRemember] = useState(false);
  const [error, setError] = useState(null);
  const [busy, setBusy] = useState(false);

  const submit = async (e) => {
    e.preventDefault();
    const { token, error: problem } = normalizeTokenInput(value);
    if (problem) {
      setError(problem);
      return;
    }
    setBusy(true);
    setError(null);
    setToken(token, { remember });
    try {
      await api.session();
      setValue('');
      onSignedIn();
    } catch (err) {
      clearToken();
      setError(err.status === 401 ? REASONS[err.code] || REASONS.invalid_token : err.message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="flex min-h-screen items-center justify-center bg-slate-50 p-4">
      <form onSubmit={submit} className="card w-full max-w-md space-y-4 p-6">
        <div className="flex items-center gap-2">
          <ShieldCheck className="h-6 w-6 text-indigo-600" />
          <h1 className="text-lg font-semibold text-slate-900">Email Verifier</h1>
        </div>
        {message && <p className="text-sm text-slate-600">{message}</p>}
        <div>
          <label htmlFor="access-token" className="label">Access token</label>
          <input
            id="access-token"
            type="password"
            className="input font-mono"
            placeholder="vk_…"
            autoComplete="current-password"
            value={value}
            onChange={(e) => {
              setValue(e.target.value);
              if (error) setError(null);
            }}
            aria-invalid={Boolean(error)}
            disabled={busy}
          />
          <p className="mt-1 text-xs text-slate-500">Your administrator creates access tokens on the server.</p>
        </div>
        <label className="flex items-center gap-2 text-sm text-slate-700">
          <input type="checkbox" checked={remember} onChange={(e) => setRemember(e.target.checked)} />
          Remember on this device
        </label>
        {error && <p className="rounded-lg bg-red-50 px-3 py-2 text-sm text-red-700" role="alert">{error}</p>}
        <button type="submit" className="btn-primary w-full justify-center" disabled={busy}>
          {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <KeyRound className="h-4 w-4" />} Sign in
        </button>
      </form>
    </div>
  );
}
