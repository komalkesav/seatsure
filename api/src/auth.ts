import type { RequestHandler, Response } from 'express';
import { sign, verify, type JwtPayload } from 'jsonwebtoken';
import { ObjectId } from 'mongodb';
import { HttpError } from './http';

const TOKEN_TTL = '1h';
const HEX_ID = /^[0-9a-f]{24}$/i;

// emailVerified goes in the token so the queue can check it without a
// database read. A token made before verifying keeps saying false until the
// page swaps in the one the verify route returns (or the user logs in again).
export function signToken(userId: ObjectId, secret: string, emailVerified = false): string {
  return sign(emailVerified ? { emailVerified: true } : {}, secret, {
    algorithm: 'HS256',
    subject: userId.toHexString(),
    expiresIn: TOKEN_TTL,
  });
}

// The user a token names, or null if it is not a valid token of ours. Used by
// every HTTP route behind requireAuth and by the Socket.io handshake.
export function userFromToken(token: unknown, secret: string): { userId: ObjectId; emailVerified: boolean } | null {
  if (typeof token !== 'string' || !token) return null;
  let payload: string | JwtPayload;
  try {
    // Pinning the algorithm stops a token that claims "none" or another algorithm.
    payload = verify(token, secret, { algorithms: ['HS256'] });
  } catch {
    return null;
  }
  if (typeof payload === 'string' || !payload.sub || !HEX_ID.test(payload.sub)) return null;
  return { userId: new ObjectId(payload.sub), emailVerified: payload.emailVerified === true };
}

export function requireAuth(secret: string): RequestHandler {
  return (req, res, next) => {
    const [scheme, token] = (req.get('authorization') ?? '').split(' ');
    const user = scheme === 'Bearer' ? userFromToken(token, secret) : null;
    if (!user) throw new HttpError(401, 'unauthorized');
    res.locals.userId = user.userId;
    res.locals.emailVerified = user.emailVerified;
    next();
  };
}

export function currentUser(res: Response): ObjectId {
  const userId = res.locals.userId;
  if (!userId) throw new HttpError(401, 'unauthorized');
  return userId;
}
