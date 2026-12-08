import { useState, type FormEvent } from 'react';
import { api, messageFor } from '../api';

interface Props {
  onLoggedIn: (token: string, email: string, isNew: boolean) => void;
}

export function Login({ onLoggedIn }: Props) {
  const [mode, setMode] = useState<'login' | 'register'>('login');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const { data } = await api<{ token: string; user: { email: string } }>('POST', `/auth/${mode}`, {
        body: { email, password },
      });
      onLoggedIn(data.token, data.user.email, mode === 'register');
    } catch (err) {
      setError(messageFor(err));
      setBusy(false);
    }
  }

  const registering = mode === 'register';
  return (
    <section className="narrow">
      <h1>{registering ? 'Create an account' : 'Log in'}</h1>
      <p className="hint">Log in before bookings open: logging in is slow on purpose (password hashing), booking is not.</p>
      <form onSubmit={submit} className="stack">
        <label>
          Email
          <input type="email" required autoComplete="email" value={email} onChange={(e) => setEmail(e.target.value)} />
        </label>
        <label>
          Password {registering && <span className="hint">(8 to 72 characters)</span>}
          <input
            type="password"
            required
            minLength={registering ? 8 : 1}
            maxLength={72}
            autoComplete={registering ? 'new-password' : 'current-password'}
            value={password}
            onChange={(e) => setPassword(e.target.value)}
          />
        </label>
        {error && <p className="error" role="alert">{error}</p>}
        <button type="submit" disabled={busy}>
          {busy ? 'Please wait…' : registering ? 'Create account' : 'Log in'}
        </button>
      </form>
      <p>
        {registering ? 'Already have an account? ' : 'New here? '}
        <button type="button" className="link" onClick={() => setMode(registering ? 'login' : 'register')}>
          {registering ? 'Log in' : 'Create an account'}
        </button>
      </p>
    </section>
  );
}
