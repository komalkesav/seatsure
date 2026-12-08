import { ObjectId, type Db } from 'mongodb';
import { collections, type SeatDoc } from './db';

export interface SeedOptions {
  coaches?: number;
  seatsPerCoach?: number;
  classCode?: string;
  className?: string;
  pricePaise?: number;
  rush?: boolean; // bookings only through the waiting queue
  opensAt?: Date; // with rush: a timed opening (stage 5b)
}

// One journey with coaches S1..Sn. The default is 10 coaches of 100 seats:
// the 1,000 seats of the load tests (real sleeper coaches have 72 berths).
export async function seedJourney(db: Db, opts: SeedOptions = {}): Promise<ObjectId> {
  const { coaches = 10, seatsPerCoach = 100, classCode = 'SL', className = 'Sleeper', pricePaise = 75_500, rush = false, opensAt } = opts;
  const { journeys, seats } = collections(db);

  const journeyId = new ObjectId();
  await journeys.insertOne({
    _id: journeyId,
    trainNumber: '10001',
    trainName: 'SeatSure Express',
    from: 'Chennai Central',
    to: 'KSR Bengaluru',
    departure: new Date(Date.now() + 7 * 24 * 3600 * 1000),
    classes: [{ code: classCode, name: className, pricePaise, seats: coaches * seatsPerCoach, waiting: 0 }],
    rush,
    seq: 0,
    ...(opensAt ? { opensAt } : {}),
  });

  const docs: SeatDoc[] = [];
  for (let c = 1; c <= coaches; c++) {
    for (let n = 1; n <= seatsPerCoach; n++) {
      docs.push({
        _id: new ObjectId(),
        journeyId,
        class: classCode,
        coach: `S${c}`,
        number: n,
        status: 'free',
        heldBy: null,
        bookingId: null,
        holdExpiresAt: null,
        payStarted: false,
      });
    }
  }
  await seats.insertMany(docs);
  return journeyId;
}
