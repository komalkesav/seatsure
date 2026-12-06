import { Router, type Response } from 'express';
import type { Logger } from 'pino';
import { currentUser } from '../auth';
import { HttpError, parseId } from '../http';
import { joinQueue, orUnavailable, queueStatus, type QueueDeps } from '../queue';
import { rateLimit, type Limits } from '../ratelimit';

// Mounted at /api/journeys/:id/queue behind requireAuth.
export function queueRoutes(q: QueueDeps, limits: Limits, logger: Logger): Router {
  const router = Router({ mergeParams: true });
  const byUser = (_req: unknown, res: Response) => currentUser(res).toHexString();

  // Only a journey with the rush flag on has a queue.
  async function rushJourney(raw: unknown): Promise<{ id: string; opensAt: number }> {
    const journeyId = parseId(raw);
    const journey = await q.journey(journeyId);
    if (journey === null) throw new HttpError(404, 'no_such_journey');
    if (!journey.rush) throw new HttpError(409, 'no_queue');
    return { id: journeyId.toHexString(), opensAt: journey.opensAt };
  }

  // Join, or see where you are if you already joined. Only with a verified
  // email (stage 5b), read from the token, so a refusal costs no database read.
  router.post('/', rateLimit(limits, 'queueJoin', byUser, 'closed'), async (req, res) => {
    if (!res.locals.emailVerified) throw new HttpError(403, 'email_not_verified');
    const journey = await rushJourney(req.params.id);
    res.json(await orUnavailable(joinQueue(q, journey.id, currentUser(res).toHexString(), journey.opensAt), logger));
  });

  // The page asks every 3 to 5 s; each ask also keeps the user's place.
  router.get('/', rateLimit(limits, 'queueStatus', byUser, 'closed'), async (req, res) => {
    const journey = await rushJourney(req.params.id);
    res.json(await orUnavailable(queueStatus(q, journey.id, currentUser(res).toHexString(), true, journey.opensAt), logger));
  });

  return router;
}
