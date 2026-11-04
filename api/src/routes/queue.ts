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
  async function rushJourney(raw: unknown): Promise<string> {
    const journeyId = parseId(raw);
    const rush = await q.isRush(journeyId);
    if (rush === null) throw new HttpError(404, 'no_such_journey');
    if (!rush) throw new HttpError(409, 'no_queue');
    return journeyId.toHexString();
  }

  // Join, or see where you are if you already joined.
  router.post('/', rateLimit(limits, 'queueJoin', byUser, 'closed'), async (req, res) => {
    const journeyId = await rushJourney(req.params.id);
    res.json(await orUnavailable(joinQueue(q, journeyId, currentUser(res).toHexString()), logger));
  });

  // The page asks every 3 to 5 s; each ask also keeps the user's place.
  router.get('/', rateLimit(limits, 'queueStatus', byUser, 'closed'), async (req, res) => {
    const journeyId = await rushJourney(req.params.id);
    res.json(await orUnavailable(queueStatus(q, journeyId, currentUser(res).toHexString(), true), logger));
  });

  return router;
}
