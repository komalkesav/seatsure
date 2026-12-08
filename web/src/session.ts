// Who is logged in. Kept in localStorage so a page reload in the middle of a
// rush does not log the user out. The trade-off: any script that runs on the
// page can read it, so the page loads no third-party script except Razorpay's.

export interface Session {
  token: string;
  email: string;
  emailVerified: boolean; // read from the token: what the queue will check
  expiresAt: number; // ms since 1970
}

const KEY = 'seatsure.session';

// The page reads the token's claims only to decide what to show. It does not
// check the signature: the API does that on every request.
export function sessionFromToken(token: string, email: string): Session {
  const part = token.split('.')[1] ?? '';
  const json = atob(part.replace(/-/g, '+').replace(/_/g, '/'));
  const claims = JSON.parse(json) as { exp?: number; emailVerified?: boolean };
  return { token, email, emailVerified: claims.emailVerified === true, expiresAt: (claims.exp ?? 0) * 1000 };
}

export function loadSession(): Session | null {
  try {
    const raw = localStorage.getItem(KEY);
    if (!raw) return null;
    const session = JSON.parse(raw) as Session;
    return session.expiresAt > Date.now() ? session : null;
  } catch {
    return null;
  }
}

export function saveSession(session: Session | null): void {
  try {
    if (session) localStorage.setItem(KEY, JSON.stringify(session));
    else localStorage.removeItem(KEY);
  } catch {
    // Private windows may refuse storage; the session then lasts until reload.
  }
}
