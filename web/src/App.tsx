import { useCallback, useState } from 'react';
import { setAuth } from './api';
import { PromotionBanner } from './components/PromotionBanner';
import { closeLive } from './live';
import { BookingPage } from './pages/BookingPage';
import { JourneyPage } from './pages/JourneyPage';
import { Journeys } from './pages/Journeys';
import { Login } from './pages/Login';
import { MyBookings } from './pages/MyBookings';
import { VerifyEmail } from './pages/VerifyEmail';
import { go, match, usePath } from './router';
import { loadSession, saveSession, sessionFromToken, type Session } from './session';

export function App() {
  const [session, setSession] = useState<Session | null>(loadSession);
  const path = usePath();

  const changeSession = useCallback((next: Session | null) => {
    saveSession(next);
    if (!next) closeLive();
    setSession(next);
  }, []);
  // Set while rendering, not in an effect: children's effects run before their
  // parent's, and their first request must already carry the token.
  setAuth(session?.token ?? null, () => changeSession(null));

  const journeyId = match('/journeys/:id', path)?.id;
  const bookingId = match('/bookings/:id', path)?.id;
  let screen;
  if (!session) {
    screen = (
      <Login
        onLoggedIn={(token, email, isNew) => {
          changeSession(sessionFromToken(token, email));
          if (isNew) go('/verify');
        }}
      />
    );
  } else if (match('/verify', path)) {
    const next = new URLSearchParams(path.split('?')[1]).get('next') ?? '/';
    screen = (
      <VerifyEmail
        email={session.email}
        onVerified={(token) => {
          changeSession(sessionFromToken(token, session.email));
          go(next);
        }}
      />
    );
  } else if (match('/', path)) {
    screen = <Journeys />;
  } else if (journeyId) {
    screen = <JourneyPage key={journeyId} id={journeyId} session={session} />;
  } else if (match('/bookings', path)) {
    screen = <MyBookings />;
  } else if (bookingId) {
    screen = <BookingPage key={bookingId} id={bookingId} email={session.email} />;
  } else {
    screen = (
      <p>
        Page not found. <a href="#/">Trains</a>
      </p>
    );
  }

  return (
    <>
      <header className="top">
        <a className="brand" href="#/">
          SeatSure
        </a>
        {session && (
          <nav>
            <a href="#/">Trains</a>
            <a href="#/bookings">My bookings</a>
            <span className="who">{session.email}</span>
            <button type="button" className="link" onClick={() => changeSession(null)}>
              Log out
            </button>
          </nav>
        )}
      </header>
      <p className="test-banner">Test mode: payments go through Razorpay's test mode, and no real money moves.</p>
      {session && !session.emailVerified && !path.startsWith('/verify') && (
        <p className="notice">
          Your email is not verified yet, so you cannot join a waiting queue. <a href="#/verify">Verify it</a>.
        </p>
      )}
      {session && <PromotionBanner token={session.token} path={path} />}
      <main>{screen}</main>
    </>
  );
}
