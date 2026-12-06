import { createHmac, randomInt, timingSafeEqual } from 'node:crypto';
import type { ObjectId } from 'mongodb';
import type { Logger } from 'pino';

// Policy choices, not measurements.
export const OTP_SECONDS = 600; // a code works for 10 minutes
export const OTP_TRIES = 5; // guesses allowed per code

// Sends a code to an email address. Only the demo sender exists: a real email
// provider is a new dependency and needs the owner's OK first (CLAUDE.md rule 7).
export interface OtpSender {
  readonly demo: boolean; // true: the code never leaves the server, so it proves nothing
  send(email: string, code: string): Promise<void>;
}

// Demo mode: the code goes to the server log instead of the inbox. Nobody
// proves they own the address, and anyone who reads the log can verify any
// account. The answer to the page says demo: true so the page can say so too.
export function demoSender(logger: Logger): OtpSender {
  return {
    demo: true,
    async send(email, code) {
      logger.warn({ email, code }, 'DEMO email code, printed here instead of sent: it verifies nothing');
    },
  };
}

// Six digits, each of the million codes equally likely.
export function newCode(): string {
  return randomInt(0, 1_000_000).toString().padStart(6, '0');
}

// What is stored instead of the code. Keyed with the server secret: a plain
// SHA-256 of a six-digit code is undone by hashing all million codes, so a
// copy of the database alone would give the codes away. bcrypt would also
// work but costs CPU on every try (PERFORMANCE rule 5) and is no harder to
// brute-force over a million codes without the key. The user id is in it, so
// the same code for two users gives two different hashes.
export function codeHash(secret: string, userId: ObjectId, code: string): string {
  return createHmac('sha256', secret).update(`otp:${userId.toHexString()}:${code}`).digest('hex');
}

// Constant-time compare, as for the payment signatures.
export function sameHash(a: string, b: string): boolean {
  const x = Buffer.from(a, 'hex');
  const y = Buffer.from(b, 'hex');
  return x.length === y.length && timingSafeEqual(x, y);
}
