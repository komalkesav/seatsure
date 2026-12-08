import { Router, type Response } from 'express';
import type { Db } from 'mongodb';
import { z } from 'zod';
import { currentUser } from '../auth';
import type { Config } from '../config';
import { HttpError, parseId } from '../http';
import type { QueueDeps } from '../queue';
import { rateLimit, type Limits } from '../ratelimit';
import { entryViews, joinWaitlist, leaveWaitlist, myWaitlist } from '../waitlist';

const ClassBody = z.object({ class: z.string().min(1).max(8) });

export interface WaitlistDeps {
  db: Db;
  config: Config;
  queue: QueueDeps;
  limits: Limits;
}

// Mounted at /api/journeys/:id/waitlist behind requireAuth.
export function journeyWaitlistRoutes({ db, config, queue, limits }: WaitlistDeps): Router {
  const router = Router({ mergeParams: true });
  const byUser = (_req: unknown, res: Response) => currentUser(res).toHexString();

  router.post('/', rateLimit(limits, 'waitlistJoin', byUser, 'open'), async (req, res) => {
    const userId = currentUser(res);
    const journeyId = parseId(req.params.id);
    const { class: cls } = ClassBody.parse(req.body);
    res.locals.journeyId = journeyId;
    const journey = await queue.journey(journeyId);
    if (!journey) throw new HttpError(404, 'no_such_journey');
    // The same rule as the queue (stage 5b): on a rush train, verified accounts only.
    if (journey.rush && !res.locals.emailVerified) throw new HttpError(403, 'email_not_verified');

    const out = await joinWaitlist(db, { userId, journeyId, cls, capPercent: config.WAITLIST_CAP_PERCENT, holdSeconds: config.PAY_WINDOW_SECONDS });
    switch (out.kind) {
      case 'joined':
      case 'already_waiting': {
        const [entry] = await entryViews(db, [out.entry]);
        res.status(out.kind === 'joined' ? 201 : 200).json({ entry });
        return;
      }
      case 'no_such_class':
        throw new HttpError(404, 'no_such_class');
      case 'waitlist_full':
        res.status(409).json({ error: 'waitlist_full', cap: out.cap });
        return;
      default:
        res.status(409).json({ error: out.kind }); // seats_available, already_booked
    }
  });

  router.post('/leave', async (req, res) => {
    // Express types the params of '/leave' as empty; :id comes from the mount path.
    const journeyId = parseId((req.params as { id?: string }).id);
    const { class: cls } = ClassBody.parse(req.body);
    if (!(await leaveWaitlist(db, currentUser(res), journeyId, cls))) throw new HttpError(409, 'not_waiting');
    res.json({ left: true });
  });

  return router;
}

// GET /api/waitlist behind requireAuth: the user's own entries, including the
// booking a promotion made for them.
export function myWaitlistRoute(db: Db): Router {
  const router = Router();
  router.get('/', async (_req, res) => {
    res.json({ entries: await myWaitlist(db, currentUser(res)) });
  });
  return router;
}
