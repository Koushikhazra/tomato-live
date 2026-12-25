import { createHash, randomUUID } from 'node:crypto';
import { auth, check, rateLimit } from './http.js';
import { cents, key, newOrder, transition } from './schemas.js';
import { tracking } from './routes.js';

export function present(o) {
  return {
    id: o._id, status: o.status, total: o.amountCents / 100, paid: o.paid,
    customer_id: o.customer_id, restaurant_id: o.restaurant_id, rider_id: o.rider_id,
    items: o.items, pickup: o.pickup, delivery_location: o.dropoff,
    created_at: o.createdAt, updated_at: o.updatedAt, history: o.history,
  };
}

export async function visibleOrder(db, id, actor, session) {
  const order = await db.orders.findOne({ _id: id }, { session });
  check(order, 404, 'ORDER_NOT_FOUND', 'Order not found');
  check(actor.role === 'admin' || order[actor.role + '_id'] === actor.sub,
    403, 'FORBIDDEN', 'You cannot access this order');
  return order;
}

function price(body) {
  const items = (body.items ?? []).map(i => ({
    item_id: i.item_id ?? i.id, name: i.name,
    quantity: i.quantity ?? i.qty ?? 1, price: i.price ?? i.unit_price,
  }));
  const priced = items.length && items.every(i => i.price != null);
  check(priced || (body.total && items.every(i => i.price == null)), 422,
    'INVALID_PRICE', 'Price each item or supply the total for unpriced items');
  const amountCents = priced
    ? items.reduce((sum, i) => sum + i.quantity * cents(i.price), 0)
    : cents(body.total);
  check(amountCents <= 1e9 && (!body.total || amountCents === cents(body.total)),
    422, 'INVALID_TOTAL', 'Total is too large or does not match the items');
  return { items, amountCents };
}

async function create(db, req, res) {
  const body = newOrder.parse(req.body);
  const customer_id = req.actor.sub;
  check(!body.customer_id || body.customer_id === customer_id, 403, 'FORBIDDEN', 'Customer ID does not match');
  const unique = { customer_id, key: key.parse(req.get('Idempotency-Key')) };
  const fingerprint = createHash('sha256').update(JSON.stringify(body)).digest('hex');
  function replay(o) {
    check(o.fingerprint === fingerprint, 409, 'KEY_REUSED', 'Key already used for a different request');
    return res.set('Idempotency-Replayed', 'true').json(present(o));
  }
  const existing = await db.orders.findOne(unique);
  if (existing) return replay(existing);
  const [restaurant, customer] = await Promise.all([
    db.actors.findOne({ _id: body.restaurant_id, role: 'restaurant' }),
    db.actors.findOne({ _id: customer_id, role: 'customer' }),
  ]);
  check(restaurant && customer, 404, 'ACTOR_NOT_FOUND', 'Unknown restaurant or customer');
  const now = new Date();
  const order = {
    _id: randomUUID(), ...unique, fingerprint, ...price(body),
    restaurant_id: restaurant._id, pickup: restaurant.location,
    dropoff: body.delivery_location ?? body.dropoff ??
      (typeof body.delivery_address === 'object' ? body.delivery_address : customer.location),
    address: typeof body.delivery_address === 'string' ? body.delivery_address : null,
    status: 'PLACED', rider_id: null, paid: false, createdAt: now, updatedAt: now,
    history: [{ event: 'PLACED', at: now }],
  };
  try {
    await db.orders.insertOne(order);
    res.status(201).json(present(order));
  } catch (error) {
    if (error.code !== 11000) throw error;
    return replay(await db.orders.findOne(unique));
  }
}

const edges = {
  PLACED: { ACCEPTED: ['restaurant'], CANCELLED: ['customer', 'restaurant'] },
  ACCEPTED: { READY: ['restaurant'], CANCELLED: ['restaurant'] },
  READY: { PICKED_UP: ['rider'], CANCELLED: [] },
  PICKED_UP: { DELIVERED: ['rider'] },
};

async function changeStatus(db, req, res) {
  const { status, reason } = transition.parse(req.body);
  const next = await db.tx(async session => {
    const order = await visibleOrder(db, req.params.id, req.actor, session);
    const roles = edges[order.status]?.[status];
    check(roles, 409, 'ILLEGAL_TRANSITION', 'Cannot move from ' + order.status + ' to ' + status);
    check(req.actor.role === 'admin' || roles.includes(req.actor.role),
      403, 'FORBIDDEN', 'Role cannot perform this transition');
    check(status !== 'ACCEPTED' || order.paid, 409, 'PAYMENT_REQUIRED', 'Payment has not succeeded');
    check(status !== 'PICKED_UP' || order.rider_id, 409, 'NOT_ASSIGNED', 'A rider must accept first');

    const now = new Date();
    const fields = { status, updatedAt: now };
    // The queued job is embedded in the same write as READY.
    if (status === 'READY') {
      fields.readyAt = now;
      fields.dispatch = { due: now, tried: [], radius: 0, attempts: 0 };
    }
    const changes = {
      $set: fields,
      $push: { history: { event: status, at: now, ...(reason && { reason }) } },
    };
    if (status === 'DELIVERED' || status === 'CANCELLED') {
      changes.$unset = { offer: '', dispatch: '' };
      const holder = order.rider_id ?? order.offer?.rider_id;
      if (holder) await db.actors.updateOne({ _id: holder }, { $pull: { slots: order._id } }, { session });
    }
    return db.orders.findOneAndUpdate({ _id: order._id, status: order.status }, changes,
      { session, returnDocument: 'after' });
  });
  res.json(present(next));
}

export function orderRoutes(app, db, c) {
  const member = auth(c, 'customer', 'restaurant', 'rider', 'admin');
  app.post('/api/orders', auth(c, 'customer'), rateLimit(500, 20), (req, res) => create(db, req, res));
  app.get('/api/orders/:id', member, rateLimit(500, 50), async (req, res) => {
    const order = await visibleOrder(db, req.params.id, req.actor);
    res.json({ ...present(order), ...await tracking(db, c, order) });
  });
  app.post('/api/orders/:id/status', member, rateLimit(1000, 100), (req, res) => changeStatus(db, req, res));
}
