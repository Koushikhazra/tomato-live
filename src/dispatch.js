import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { auth, check, rateLimit, self } from './http.js';

const leaseMs = 15_000;
const available = { $lt: [{ $size: '$slots' }, '$capacity'] };

async function nearest(db, c, job, radius) {
  const { lat, lng } = job.pickup;
  return db.positions.aggregate([
    { $geoNear: {
      near: { type: 'Point', coordinates: [lng, lat] },
      spherical: true, distanceField: 'meters', maxDistance: radius,
      query: { seenAt: { $gt: new Date(Date.now() - c.offlineMs) },
        _id: { $nin: job.dispatch.tried } },
    } },
    { $lookup: { from: 'actors', localField: '_id', foreignField: '_id', as: 'rider' } },
    { $unwind: '$rider' },
    { $match: { 'rider.role': 'rider',
      $expr: { $lt: [{ $size: '$rider.slots' }, '$rider.capacity'] } } },
    { $limit: 1 },
    { $project: { meters: 1 } },
  ]).next();
}

async function expire(db, job, guard) {
  const previous = job.offer.rider_id;
  await db.tx(async session => {
    const result = await db.orders.updateOne({
      ...guard, 'offer.offer_id': job.offer.offer_id, 'offer.expires_at': { $lte: new Date() },
    }, {
      $unset: { offer: '', 'dispatch.lease': '' },
      $set: { 'dispatch.due': new Date() },
      $addToSet: { 'dispatch.tried': previous },
    }, { session });
    if (result.modifiedCount) {
      await db.actors.updateOne({ _id: previous }, { $pull: { slots: job._id } }, { session });
    }
  });
}

async function offer(db, c, job, guard, candidate, radius) {
  await db.tx(async session => {
    const now = Date.now();
    // Read freshness again because candidate selection ran outside this transaction.
    const position = await db.positions.findOne({
      _id: candidate._id, seenAt: { $gt: new Date(now - c.offlineMs) },
    }, { session });
    const reserved = position && await db.actors.updateOne({
      _id: candidate._id, role: 'rider', slots: { $ne: job._id }, $expr: available,
    }, { $push: { slots: job._id } }, { session });
    if (!reserved?.modifiedCount) {
      await db.orders.updateOne(guard, {
        $set: { 'dispatch.due': new Date(now + 50) }, $unset: { 'dispatch.lease': '' },
      }, { session });
      return;
    }
    const expires_at = new Date(now + c.offerMs);
    const result = await db.orders.updateOne({ ...guard, offer: { $exists: false } }, {
      $set: {
        offer: { offer_id: randomUUID(), rider_id: candidate._id, expires_at,
          distance_m: Math.round(candidate.meters) },
        'dispatch.due': expires_at, 'dispatch.radius': radius,
      },
      $inc: { 'dispatch.attempts': 1 },
      $unset: { 'dispatch.lease': '' },
    }, { session });
    // A lost lease or simultaneous cancellation must also roll back the slot.
    check(result.modifiedCount, 409, 'LEASE_LOST', 'Job is no longer owned');
  });
}

export async function dispatchOne(db, c) {
  const lease = randomUUID();
  const now = Date.now();
  const job = await db.orders.findOneAndUpdate({
    'dispatch.due': { $lte: new Date(now) }, status: 'READY', rider_id: null,
  }, {
    $set: { 'dispatch.lease': lease, 'dispatch.due': new Date(now + leaseMs) },
  }, { sort: { 'dispatch.due': 1, readyAt: 1 }, returnDocument: 'after' });
  if (!job) return false;
  const guard = { _id: job._id, 'dispatch.lease': lease, status: 'READY', rider_id: null };
  if (job.offer) {
    await expire(db, job, guard);
    return true;
  }

  // A backlog accelerates expansion when there is no free local slot.
  const waited = now - job.readyAt.getTime();
  let radius = waited >= 5000 ? c.MAX_RADIUS_M : c.DISPATCH_RADIUS_M;
  let candidate = await nearest(db, c, job, radius);
  if (!candidate && radius < c.MAX_RADIUS_M) {
    const backlog = await db.orders.countDocuments({
      status: 'READY', rider_id: null, offer: { $exists: false },
    }, { limit: 5 });
    if (backlog >= 5) {
      radius = c.MAX_RADIUS_M;
      candidate = await nearest(db, c, job, radius);
    }
  }
  if (candidate) {
    await offer(db, c, job, guard, candidate, radius);
  } else {
    const retry = job.dispatch.tried.length ? 1500 : Math.min(2500, 500 + waited / 10);
    await db.orders.updateOne(guard, {
      $set: { 'dispatch.due': new Date(Date.now() + retry), 'dispatch.radius': radius, 'dispatch.tried': [] },
      $unset: { 'dispatch.lease': '' },
    });
  }
  return true;
}

export function startWorker(db, c, concurrency = 4) {
  let stopping = false;
  async function run(_, lane) {
    while (!stopping) {
      try {
        if (!await dispatchOne(db, c)) await sleep(lane === 0 ? 200 : 1000);
      } catch (error) {
        if (error.code !== 'LEASE_LOST') {
          console.error('Dispatch error', error.name, error.code);
          await sleep(500);
        }
      }
    }
  }
  const lanes = Array.from({ length: concurrency }, run);
  return async () => { stopping = true; await Promise.all(lanes); };
}

export function offerRoutes(app, db, c) {
  app.post('/api/riders/:id/offers/:offerId/accept', auth(c, 'rider'), self,
    rateLimit(50, 10), async (req, res) => {
      const rider_id = req.actor.sub;
      const result = await db.tx(async session => {
        const online = await db.positions.findOne({
          _id: rider_id, seenAt: { $gt: new Date(Date.now() - c.offlineMs) },
        }, { session });
        check(online, 409, 'RIDER_OFFLINE', 'Send a current position first');
        const now = new Date();
        // The slot stays reserved through delivery. No second increment on acceptance.
        const order = await db.orders.findOneAndUpdate({
          'offer.offer_id': req.params.offerId, 'offer.rider_id': rider_id,
          'offer.expires_at': { $gt: now }, status: 'READY', rider_id: null,
        }, {
          $set: { rider_id, assignedAt: now, updatedAt: now },
          $unset: { dispatch: '', offer: '' },
          $push: { history: { event: 'ASSIGNED', at: now } },
        }, { session, returnDocument: 'after' });
        check(order, 409, 'OFFER_UNAVAILABLE', 'Offer expired, already handled, or belongs to another rider');
        return order;
      });
      res.json({ id: result._id, order_id: result._id, rider_id, status: result.status, total: result.amountCents / 100 });
    });
}
