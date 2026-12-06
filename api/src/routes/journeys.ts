import { Router } from 'express';
import type { Db } from 'mongodb';
import { collections, type JourneyDoc } from '../db';
import { HttpError, parseId } from '../http';

const journeyView = (j: JourneyDoc) => ({
  id: j._id,
  trainNumber: j.trainNumber,
  trainName: j.trainName,
  from: j.from,
  to: j.to,
  departure: j.departure,
  classes: j.classes,
  rush: j.rush,
  opensAt: j.opensAt ?? null, // a rush journey with a timed opening (stage 5b)
});

export function journeyRoutes(db: Db): Router {
  const { journeys, seats } = collections(db);
  const router = Router();

  router.get('/', async (_req, res) => {
    const list = await journeys.find({}, { sort: { departure: 1 }, limit: 50 }).toArray();
    res.json({ journeys: list.map(journeyView) });
  });

  router.get('/:id', async (req, res) => {
    const journey = await journeys.findOne({ _id: parseId(req.params.id) });
    if (!journey) throw new HttpError(404, 'no_such_journey');
    res.json({ journey: journeyView(journey) });
  });

  // Status only: who holds a seat is nobody else's business.
  router.get('/:id/seats', async (req, res) => {
    const journeyId = parseId(req.params.id);
    const list = await seats
      .find({ journeyId }, { projection: { class: 1, coach: 1, number: 1, status: 1 }, sort: { coach: 1, number: 1 } })
      .toArray();
    if (list.length === 0 && !(await journeys.countDocuments({ _id: journeyId }, { limit: 1 }))) {
      throw new HttpError(404, 'no_such_journey');
    }
    res.json({ seats: list.map((s) => ({ id: s._id, class: s.class, coach: s.coach, number: s.number, status: s.status })) });
  });

  return router;
}
