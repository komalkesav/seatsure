import { Router } from 'express';
import type { Db } from 'mongodb';
import { collections, type JourneyDoc } from '../db';
import { HttpError, parseId } from '../http';
import { waitlistCap } from '../waitlist';

// capPercent: the share of a class's seats that can be on its waitlist (stage 7).
export function journeyRoutes(db: Db, capPercent: number): Router {
  const { journeys, seats } = collections(db);
  const router = Router();

  const journeyView = (j: JourneyDoc) => ({
    id: j._id,
    trainNumber: j.trainNumber,
    trainName: j.trainName,
    from: j.from,
    to: j.to,
    departure: j.departure,
    classes: j.classes.map((c) => ({ ...c, waitlistCap: waitlistCap(c.seats, capPercent) })),
    rush: j.rush,
    opensAt: j.opensAt ?? null, // a rush journey with a timed opening (stage 5b)
  });

  router.get('/', async (_req, res) => {
    const list = await journeys.find({}, { sort: { departure: 1 }, limit: 50 }).toArray();
    res.json({ journeys: list.map(journeyView) });
  });

  router.get('/:id', async (req, res) => {
    const journey = await journeys.findOne({ _id: parseId(req.params.id) });
    if (!journey) throw new HttpError(404, 'no_such_journey');
    res.json({ journey: journeyView(journey) });
  });

  // Status only: who holds a seat is nobody else's business. `seq` is the last
  // live batch this list already includes (MICRO_DESIGN section 9): it is read
  // before the seats, and a batch is sent only after its changes are written,
  // so batches up to `seq` are in the list and the page applies later ones.
  router.get('/:id/seats', async (req, res) => {
    const journeyId = parseId(req.params.id);
    const journey = await journeys.findOne({ _id: journeyId }, { projection: { seq: 1 } });
    if (!journey) throw new HttpError(404, 'no_such_journey');
    const list = await seats
      .find({ journeyId }, { projection: { class: 1, coach: 1, number: 1, status: 1 }, sort: { coach: 1, number: 1 } })
      .toArray();
    res.json({ seq: journey.seq, seats: list.map((s) => ({ id: s._id, class: s.class, coach: s.coach, number: s.number, status: s.status })) });
  });

  return router;
}
