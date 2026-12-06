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

export function requireAuth(secret: string): RequestHandler {
  return (req, res, next) => {
    const [scheme, token] = (req.get('authorization') ?? '').split(' ');
    if (scheme !== 'Bearer' || !token) throw new HttpError(401, 'unauthorized');

    let payload: string | JwtPayload;
    try {
      // Pinning the algorithm stops a token that claims "none" or another algorithm.
      payload = verify(token, secret, { algorithms: ['HS256'] });
    } catch {
      throw new HttpError(401, 'unauthorized');
    }
    if (typeof payload === 'string' || !payload.sub || !HEX_ID.test(payload.sub)) throw new HttpError(401, 'unauthorized');

    res.locals.userId = new ObjectId(payload.sub);
    res.locals.emailVerified = payload.emailVerified === true;
    next();
  };
}

export function currentUser(res: Response): ObjectId {
  const userId = res.locals.userId;
  if (!userId) throw new HttpError(401, 'unauthorized');
  return userId;
}
