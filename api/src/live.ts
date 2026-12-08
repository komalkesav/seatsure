import type { Server as HttpServer } from 'node:http';
import { ObjectId, type ChangeStream, type Db } from 'mongodb';
import type { Logger } from 'pino';
import { Server } from 'socket.io';
import { userFromToken } from './auth';
import { collections, type SeatDoc, type SeatStatus, type WaitlistDoc } from './db';

// Live updates (MICRO_DESIGN section 9).
//
// Seat changes are read from MongoDB's change stream on `seats`: MongoDB's own
// record of committed changes. So every path that changes a seat (claim, pay,
// cancel, promotion, the sweeper) is covered without calling this module, and
// a change is sent only after it is written. Every `flushMs` each journey's
// changes go to its room as one batch, numbered by the journey's `seq`.
//
// A promotion is read the same way, from the `waitlist` stream (an entry set to
// done), and sent to the promoted user's own room.
//
// One API process only (API_WORKERS=1): with more, each would send its own
// batches; that needs the Socket.io Redis adapter and one sender.

export interface SeatBatch {
  journeyId: string;
  seq: number; // one more than the batch before; a gap tells the page to reload
  seats: { id: string; status: SeatStatus }[]; // the latest status of each seat changed since the last batch
}

export interface PromotedNotice {
  journeyId: string;
  class: string;
  bookingId: string;
}

export interface Live {
  close(): Promise<void>;
}

const HEX_ID = /^[0-9a-f]{24}$/i;
const journeyRoom = (id: string) => `journey:${id}`;
const userRoom = (id: string) => `user:${id}`;

export function startLive(server: HttpServer, deps: { db: Db; secret: string; flushMs: number; logger: Logger }): Live {
  const { db, secret, flushMs, logger } = deps;
  const { seats, waitlist, journeys } = collections(db);
  // The page is served from the API's own origin (Vite in development, Nginx
  // later), so no CORS. The client comes from npm, not from this server.
  const io = new Server(server, { serveClient: false });

  // Logged-in users only: the JWT comes in the handshake's auth field.
  io.use((socket, next) => {
    const user = userFromToken((socket.handshake.auth as { token?: unknown } | undefined)?.token, secret);
    if (!user) return next(new Error('unauthorized'));
    socket.data.userId = user.userId.toHexString();
    next();
  });

  io.on('connection', (socket) => {
    void socket.join(userRoom(socket.data.userId as string));
    // One seat map per socket. The answer is the journey's seq, read after
    // joining the room: every batch after it reaches this socket, so a page
    // whose seat list is older than it has missed one and reloads.
    socket.on('watch', async (journeyId: unknown, ack?: unknown) => {
      const answer = (reply: { seq: number } | { error: string }) => {
        if (typeof ack === 'function') ack(reply);
      };
      if (typeof journeyId !== 'string' || !HEX_ID.test(journeyId)) return answer({ error: 'no_such_journey' });
      for (const room of socket.rooms) if (room.startsWith('journey:')) void socket.leave(room);
      await socket.join(journeyRoom(journeyId));
      try {
        const journey = await journeys.findOne({ _id: new ObjectId(journeyId) }, { projection: { seq: 1 } });
        if (!journey) {
          void socket.leave(journeyRoom(journeyId));
          return answer({ error: 'no_such_journey' });
        }
        answer({ seq: journey.seq });
      } catch (err) {
        logger.warn({ err }, 'watch failed');
        answer({ error: 'internal' });
      }
    });
    // The page left the seat map.
    socket.on('unwatch', (ack?: unknown) => {
      for (const room of socket.rooms) if (room.startsWith('journey:')) void socket.leave(room);
      if (typeof ack === 'function') ack(true);
    });
  });

  // journey id -> seat id -> latest status since the last batch
  let pending = new Map<string, Map<string, SeatStatus>>();
  let streams: ChangeStream[] = [];

  function watchStreams(): void {
    // Only updates that change a status. updateLookup fetches the seat to learn
    // its journey: the change itself names only the seat.
    const seatStream = seats.watch<SeatDoc>([{ $match: { operationType: 'update', 'updateDescription.updatedFields.status': { $exists: true } } }], {
      fullDocument: 'updateLookup',
    });
    seatStream.on('change', (event) => {
      if (event.operationType !== 'update' || !event.fullDocument) return;
      const status = event.updateDescription.updatedFields?.status as SeatStatus | undefined;
      if (!status) return;
      const journeyId = event.fullDocument.journeyId.toHexString();
      let changes = pending.get(journeyId);
      if (!changes) pending.set(journeyId, (changes = new Map()));
      changes.set(event.documentKey._id.toHexString(), status);
    });

    const promotionStream = waitlist.watch<WaitlistDoc>([{ $match: { operationType: 'update', 'updateDescription.updatedFields.status': 'done' } }], {
      fullDocument: 'updateLookup',
    });
    promotionStream.on('change', (event) => {
      if (event.operationType !== 'update' || !event.fullDocument?.bookingId) return;
      const entry = event.fullDocument;
      const notice: PromotedNotice = { journeyId: entry.journeyId.toHexString(), class: entry.class, bookingId: entry.bookingId!.toHexString() };
      io.to(userRoom(entry.userId.toHexString())).emit('promoted', notice);
    });

    for (const stream of [seatStream, promotionStream]) {
      // The driver resumes by itself after errors it can resume from; anything
      // else ends the stream. Start again, and tell every page to reload,
      // because changes in between were missed.
      stream.once('error', (err) => {
        if (stopped) return;
        logger.error({ err }, 'change stream failed; restarting');
        void Promise.all(streams.map((s) => s.close().catch(() => undefined))).then(() => {
          if (stopped) return;
          setTimeout(() => {
            if (stopped) return;
            watchStreams();
            io.emit('resync');
          }, 1000);
        });
      });
    }
    streams = [seatStream, promotionStream];
  }

  // Changes that could not be sent go back for the next flush. A newer status
  // for the same seat, recorded meanwhile, wins.
  function keepForNextFlush(journeyId: string, changes: Map<string, SeatStatus>): void {
    let now = pending.get(journeyId);
    if (!now) pending.set(journeyId, (now = new Map()));
    for (const [seatId, status] of changes) if (!now.has(seatId)) now.set(seatId, status);
  }

  // Each batch takes the next seq from the journey, in MongoDB, so the number
  // survives a restart and the seat list can say which batches it includes.
  async function flush(): Promise<void> {
    const batch = pending;
    pending = new Map();
    for (const [journeyId, changes] of batch) {
      let journey;
      try {
        journey = await journeys.findOneAndUpdate(
          { _id: new ObjectId(journeyId) },
          { $inc: { seq: 1 } },
          { returnDocument: 'after', projection: { seq: 1 } },
        );
      } catch (err) {
        // Dropping the changes would leave pages wrong with no gap in seq to
        // tell them. If the $inc did happen before the error, the next batch
        // skips a number and pages reload, which is also correct.
        logger.error({ err, journeyId }, 'live batch not sent; kept for the next flush');
        keepForNextFlush(journeyId, changes);
        continue;
      }
      if (!journey) continue;
      const message: SeatBatch = { journeyId, seq: journey.seq, seats: [...changes].map(([id, status]) => ({ id, status })) };
      io.to(journeyRoom(journeyId)).emit('seats', message);
    }
  }

  let stopped = false;
  let timer: NodeJS.Timeout | undefined;
  // The next flush is scheduled when this one ends, so batches of one journey
  // never overtake each other.
  const tick = async () => {
    try {
      await flush();
    } catch (err) {
      logger.error({ err }, 'live flush failed');
    }
    if (!stopped) timer = setTimeout(() => void tick(), flushMs);
  };

  watchStreams();
  timer = setTimeout(() => void tick(), flushMs);

  return {
    async close() {
      stopped = true;
      clearTimeout(timer);
      await Promise.all(streams.map((s) => s.close().catch(() => undefined)));
      // Closes the sockets and the HTTP server under them.
      await new Promise<void>((resolve) => void io.close(() => resolve()));
    },
  };
}
