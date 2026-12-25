import { createHmac, randomUUID } from 'node:crypto';

export function client(base, secret) {
  async function request(path, { actor, body, headers, method, raw } = {}) {
    const res = await fetch(base + path, {
      method: method ?? (body || raw ? 'POST' : 'GET'),
      headers: { ...(actor && { Authorization: 'Bearer ' + actor.token }),
        ...((body || raw) && { 'Content-Type': 'application/json' }), ...headers },
      body: raw ?? JSON.stringify(body), signal: AbortSignal.timeout(30000),
    });
    return { status: res.status, data: await res.json() };
  }
  async function ok(path, options) {
    const { status, data } = await request(path, options);
    if (status >= 400) throw new Error(path + ' ' + status + ' ' + JSON.stringify(data));
    return data;
  }
  function signed(order, id = randomUUID(), timestamp = Math.floor(Date.now() / 1000)) {
    const raw = JSON.stringify({ id, type: 'payment.succeeded', data: { order_id: order.id, amount: order.total } });
    const hash = createHmac('sha256', secret).update(timestamp + '.' + raw).digest('hex');
    return { raw, headers: { 'X-Signature': 't=' + timestamp + ',v1=' + hash } };
  }
  const ping = (actor, body) => ok('/api/riders/' + actor.id + '/location', { actor, body });
  const offers = async actor => (await ok('/api/riders/' + actor.id + '/offers', { actor })).offers;
  const status = (actor, order, status) => ok('/api/orders/' + order.id + '/status', { actor, body: { status } });
  const create = (actor, restaurant, location, key = randomUUID()) => ok('/api/orders', {
    actor, headers: { 'Idempotency-Key': key },
    body: { restaurant_id: restaurant.id, items: [{ name: 'Meal', price: 99.95, quantity: 2 }], delivery_location: location },
  });
  async function ready(actor, restaurant, location) {
    const order = await create(actor, restaurant, location);
    await ok('/api/payments/webhook', signed(order));
    await status(restaurant, order, 'ACCEPTED');
    return status(restaurant, order, 'READY');
  }
  const accept = (actor, offer) => request('/api/riders/' + actor.id + '/offers/' + offer.offer_id + '/accept',
    { actor, method: 'POST' });
  return { request, ok, signed, ping, offers, status, create, ready, accept };
}
