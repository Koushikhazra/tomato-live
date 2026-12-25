import { randomUUID } from 'node:crypto';
import { auth, check, issueToken, rateLimit, self } from './http.js';
import { seed, location } from './schemas.js';
import { riderRoute } from './routes.js';

export function actorRoutes(app, db, c) {
  async function createActors(req, res) {
    const body = seed.parse(req.body);
    const result = { riders: [], restaurants: [], customers: [] };
    const docs = [];
    for (const role of ['rider', 'restaurant', 'customer']) {
      for (let i = 0; i < body[role + 's']; ++i) {
        const id = randomUUID();
        const capacity = role === 'rider' ? body.rider_capacity : undefined;
        const details = role === 'rider' ? { capacity, slots: [] } : { location: body.near };
        docs.push({ _id: id, role, ...details });
        result[role + 's'].push({ id, token: issueToken(c, id, role), capacity });
      }
    }
    if (docs.length) await db.actors.insertMany(docs);
    res.set('Cache-Control', 'no-store').json(result);
  }

  if (c.evalEnabled) app.post('/api/eval/actors', rateLimit(20, 0.5), createActors);
  app.post('/api/admin/actors', auth(c, 'admin'), rateLimit(20, 1), createActors);

  const rider = [auth(c, 'rider'), self];
  app.post('/api/riders/:id/location', ...rider, rateLimit(20, 2), async (req, res) => {
    const { lat, lng, speed, heading } = location.parse(req.body);
    const seenAt = new Date();
    const update = { $set: {
      point: { type: 'Point', coordinates: [lng, lat] }, seenAt,
      speed: speed ?? null, heading: heading ?? null,
    } };
    // A delayed write must never replace a more recent position.
    try {
      await db.positions.updateOne({ _id: req.actor.sub, seenAt: { $lte: seenAt } }, update, { upsert: true });
    } catch (error) {
      if (error.code !== 11000) throw error;
      await db.positions.updateOne({ _id: req.actor.sub, seenAt: { $lte: seenAt } }, update);
    }
    res.json({ ok: true, seen_at: seenAt });
  });

  app.get('/api/riders/:id/offers', ...rider, rateLimit(100, 20), async (req, res) => {
    const offers = await db.orders.find({
      'offer.rider_id': req.actor.sub, 'offer.expires_at': { $gt: new Date() }, status: 'READY',
    }, { projection: { offer: 1, pickup: 1 } }).toArray();
    res.json({ offers: offers.map(({ _id, offer, pickup }) => ({
      order_id: _id, offer_id: offer.offer_id, expires_at: offer.expires_at,
      distance_m: offer.distance_m, pickup,
    })) });
  });

  app.get('/api/riders/:id/route', ...rider, rateLimit(50, 5), async (req, res) => {
    const plan = await riderRoute(db, c, req.actor.sub);
    check(plan, 409, 'RIDER_OFFLINE', 'Send a current position to calculate a route');
    res.json(plan);
  });
}
