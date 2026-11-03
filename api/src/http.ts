import type { ErrorRequestHandler } from 'express';
import { MongoServerError, ObjectId } from 'mongodb';
import type { Logger } from 'pino';
import { z, ZodError } from 'zod';

export class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
  ) {
    super(code);
  }
}

export const isDuplicateKey = (err: unknown) => err instanceof MongoServerError && err.code === 11000;

export const ObjectIdString = z
  .string()
  .regex(/^[0-9a-f]{24}$/i, 'not an id')
  .transform((s) => new ObjectId(s));

// A malformed id cannot name anything, so it is a 404 like an unknown one.
export function parseId(raw: unknown): ObjectId {
  const parsed = ObjectIdString.safeParse(raw);
  if (!parsed.success) throw new HttpError(404, 'not_found');
  return parsed.data;
}

export function errorHandler(logger: Logger): ErrorRequestHandler {
  return (err, _req, res, _next) => {
    if (err instanceof ZodError) {
      res.status(400).json({
        error: 'invalid_request',
        issues: err.issues.map((i) => ({ path: i.path.map(String).join('.'), message: i.message })),
      });
      return;
    }
    if (err instanceof HttpError) {
      res.status(err.status).json({ error: err.code });
      return;
    }
    // express.json() reports bad bodies as errors with a 4xx status.
    const status: number = typeof err?.status === 'number' && err.status >= 400 && err.status < 500 ? err.status : 500;
    if (status === 500) logger.error({ err }, 'unhandled error');
    res.status(status).json({ error: status === 500 ? 'internal' : 'bad_request' });
  };
}
