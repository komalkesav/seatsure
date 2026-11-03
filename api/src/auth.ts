import type { RequestHandler, Response } from 'express';
import { sign, verify, type JwtPayload } from 'jsonwebtoken';
import { ObjectId } from 'mongodb';
import { HttpError } from './http';

const TOKEN_TTL = '1h';
const HEX_ID = /^[0-9a-f]{24}$/i;

export function signToken(userId: ObjectId, secret: string): string {
  return sign({}, secret, { algorithm: 'HS256', subject: userId.toHexString(), expiresIn: TOKEN_TTL });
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
    next();
  };
}

export function currentUser(res: Response): ObjectId {
  const userId = res.locals.userId;
  if (!userId) throw new HttpError(401, 'unauthorized');
  return userId;
}
