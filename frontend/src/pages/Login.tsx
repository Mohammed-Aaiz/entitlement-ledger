import { useState } from 'react';
import { Navigate, useLocation, useNavigate } from 'react-router-dom';
import { GoArrowRight, GoEye, GoEyeClosed } from 'react-icons/go';
import { useAuth } from '../auth/AuthContext';
import { BrandMark } from '../components/WorkspaceUI';
import waveArtwork from '../assets/ledger-waves.webp';

export default function Login() {
  const { user, login, register } = useAuth();
  const location = useLocation();
  const navigate = useNavigate();
  const [mode, setMode] = useState<'login' | 'register'>('login');
  const [showPassword, setShowPassword] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const from = typeof location.state?.from === 'string' && /^\/(?![/\\])/.test(location.state.from) ? location.state.from : '/';
  const signingIn = mode === 'login';
  if (user) return <Navigate to={from} replace />;

  const submit = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    const email = String(fields.get('email') ?? '').trim();
    const password = String(fields.get('password') ?? '');
    setError(null);
    setSubmitting(true);
    try {
      if (signingIn) await login(email, password);
      else await register(email, password, String(fields.get('displayName') ?? '').trim() || email.split('@')[0], String(fields.get('tenantName') ?? '').trim() || 'default');
      navigate(from, { replace: true });
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Authentication failed');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <main className="workspace-auth">
      <div className="auth-panel">
        <div className="workspace-brand"><BrandMark /> EntitlementLedger</div>
        <div className="auth-content">
          <h1>{signingIn ? 'Sign in' : 'Create a workspace'}</h1>
          <p>{signingIn ? 'Access your settlement workspace.' : 'Register an account for your organization.'}</p>
          <form key={mode} className="auth-form" onSubmit={submit}>
            {error && <p role="alert" className="auth-error">{error}</p>}
            {!signingIn && <label>Your name<input name="displayName" autoComplete="name" /></label>}
            {!signingIn && <label>Organization<input name="tenantName" autoComplete="organization" /></label>}
            <label>Email<input name="email" type="email" autoComplete="email" required /></label>
            <div className="auth-password">
              <label>Password<input name="password" type={showPassword ? 'text' : 'password'} required minLength={signingIn ? undefined : 8}
                autoComplete={signingIn ? 'current-password' : 'new-password'} /></label>
              <button type="button" aria-label={showPassword ? 'Hide password' : 'Show password'} onClick={() => setShowPassword(value => !value)}>
                {showPassword ? <GoEyeClosed /> : <GoEye />}
              </button>
            </div>
            <button type="submit" className="action-primary" disabled={submitting}>
              {submitting ? (signingIn ? 'Signing in…' : 'Creating workspace…') : (signingIn ? 'Sign in' : 'Create workspace')}
              <GoArrowRight aria-hidden="true" />
            </button>
            {signingIn && <button type="button" className="action-secondary" disabled={submitting} onClick={event => {
              const form = event.currentTarget.form;
              const email = form?.elements.namedItem('email');
              const password = form?.elements.namedItem('password');
              if (email instanceof HTMLInputElement && password instanceof HTMLInputElement) {
                email.value = 'admin@demo.ledger';
                password.value = 'demo1234';
                form?.requestSubmit();
              }
            }}>Open demo workspace</button>}
          </form>
          <p className="auth-switch">{signingIn ? 'New to EntitlementLedger?' : 'Already have an account?'}{' '}
            <button type="button" className="workspace-link" disabled={submitting} onClick={() => {
              setMode(signingIn ? 'register' : 'login'); setError(null); setShowPassword(false);
            }}>{signingIn ? 'Register' : 'Sign in'}</button>
          </p>
        </div>
      </div>
      <picture className="auth-art" aria-hidden="true">
        <source media="(min-width: 48rem)" srcSet={waveArtwork} />
        <img alt="" decoding="async" />
      </picture>
    </main>
  );
}
