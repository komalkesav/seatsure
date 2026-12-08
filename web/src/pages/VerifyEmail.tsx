import { useState, type FormEvent } from 'react';
import { api, ApiError, messageFor } from '../api';

interface Props {
  email: string;
  onVerified: (token: string) => void;
}

// Stage 5b: an email code before joining a queue. Demo mode only: the code is
// printed in the API's log, not emailed, so this step proves nothing about who
// the user is. The page says so.
export function VerifyEmail({ email, onVerified }: Props) {
  const [sent, setSent] = useState<{ demo: boolean } | null>(null);
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function send() {
    setBusy(true);
    setError(null);
    try {
      const { data } = await api<{ expiresInSeconds: number; demo: boolean }>('POST', '/auth/otp');
      setSent({ demo: data.demo });
      setCode('');
    } catch (err) {
      setError(
        err instanceof ApiError && err.code === 'already_verified'
          ? 'This account is already verified. Log out and log in again to continue.'
          : messageFor(err),
      );
    }
    setBusy(false);
  }

  async function verify(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError(null);
    try {
      // The answer is a new token that says "verified"; the old one never will.
      const { data } = await api<{ token: string }>('POST', '/auth/otp/verify', { body: { code } });
      onVerified(data.token);
      return;
    } catch (err) {
      if (err instanceof ApiError && err.code === 'wrong_code') {
        setError(`Wrong code. ${String(err.body.triesLeft)} tries left.`);
      } else if (err instanceof ApiError && err.code === 'no_valid_code') {
        setError('This code no longer works: it ran out, was used, or had too many wrong tries. Ask for a new one.');
      } else {
        setError(messageFor(err));
      }
    }
    setBusy(false);
  }

  return (
    <section className="narrow">
      <h1>Verify your email</h1>
      <p>
        Trains that open with a rush use a waiting queue, and only verified accounts can join it. We send a 6-digit code
        for <strong>{email}</strong>.
      </p>
      <p className="warning">
        Demo mode: no email is sent. The code is printed in the API server's log (the line that says "verifies
        nothing"). In this mode the step proves nothing about who you are.
      </p>
      <button type="button" onClick={send} disabled={busy}>
        {sent ? 'Send a new code' : 'Send the code'}
      </button>
      {sent?.demo && (
        <p className="notice">
          Code made. No email will come: look in the terminal running the API for the line "DEMO email code", and type
          the 6 digits after "code".
        </p>
      )}
      {sent && (
        <form onSubmit={verify} className="stack">
          <label>
            Code (valid for 10 minutes, 5 tries)
            <input
              inputMode="numeric"
              autoComplete="one-time-code"
              pattern="\d{6}"
              maxLength={6}
              required
              value={code}
              onChange={(e) => setCode(e.target.value.replace(/\D/g, ''))}
            />
          </label>
          <button type="submit" disabled={busy || code.length !== 6}>
            Verify
          </button>
        </form>
      )}
      {error && <p className="error" role="alert">{error}</p>}
    </section>
  );
}
