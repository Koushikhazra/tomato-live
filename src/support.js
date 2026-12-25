import { auth, rateLimit } from './http.js';
import { visibleOrder } from './orders.js';
import { tracking } from './routes.js';
import { question } from './schemas.js';

// A small multinomial Naive Bayes model selects tools locally. Free text never
// supplies an order identifier, state, delay classification or ETA.
const training = {
  tracking: [
    'where is my order', 'where is my rider', 'track my delivery', 'what is the order status',
    'when will my food arrive', 'how far is the courier', 'has it been picked up',
    'what time is my delivery', 'how long until arrival', 'show eta', 'find my driver',
  ],
  delay: [
    'why is it late', 'why is my order late', 'why is delivery delayed', 'why is it taking so long',
    'what is the reason for this delay', 'is the rider stuck', 'my food is overdue',
    'why am i still waiting', 'what is holding up the order', 'what caused the delay',
  ],
};
const words = text => (text.toLowerCase().match(/[a-z]+/g) ?? [])
  .filter(w => !['the', 'a', 'my', 'is', 'it', 'for', 'this', 'i', 'to'].includes(w));
const vocab = new Set();
const model = Object.entries(training).map(([intent, phrases]) => {
  const counts = new Map();
  const tokens = phrases.flatMap(words);
  for (const w of tokens) {
    vocab.add(w);
    counts.set(w, (counts.get(w) ?? 0) + 1);
  }
  return { intent, counts, size: tokens.length };
});

export function intentOf(text) {
  const tokens = words(text).filter(w => vocab.has(w));
  if (!tokens.length) return 'unknown';
  const scored = model.map(m => ({
    intent: m.intent,
    score: tokens.reduce((s, w) => s + Math.log(((m.counts.get(w) ?? 0) + 1) / (m.size + vocab.size)), 0),
  }));
  return scored.sort((a, b) => b.score - a.score)[0].intent;
}

export function classifyDelay(o, live, now = Date.now()) {
  const elapsed = (now - o.updatedAt) / 1000;
  const seconds = Math.max(0, Math.round(elapsed));
  const reason = (code, message) => ({ code, message, stage_seconds: seconds });
  if (o.status === 'DELIVERED') return reason('DELIVERED', 'Delivery is complete.');
  if (o.status === 'CANCELLED') return reason('CANCELLED', 'The order was cancelled.');
  if (!o.paid) return reason('AWAITING_PAYMENT', 'Payment has not been confirmed.');
  if (o.status === 'PLACED') return reason('RESTAURANT_CONFIRMATION', 'The restaurant has not accepted yet.');
  if (o.status === 'ACCEPTED' && elapsed > 900)
    return reason('PREPARATION', 'The restaurant has not marked the order ready after 15 minutes.');
  if (o.status === 'READY' && !o.rider_id) {
    if (o.offer && o.offer.expires_at > now)
      return reason('AWAITING_RIDER', 'A rider offer is awaiting a response.');
    return reason('DISPATCH_QUEUE', 'The order is ready and waiting for a rider assignment.');
  }
  if (o.rider_id && !live.rider_location)
    return reason('LOCATION_STALE', 'There is no recent rider location. The cause is unknown.');
  if (o.status === 'READY' && elapsed > 600)
    return reason('PICKUP_WAIT', 'Pickup is still pending more than 10 minutes after assignment.');
  if (o.status === 'PICKED_UP' && elapsed > 1800)
    return reason('LONG_TRANSIT', 'Delivery has been in progress for over 30 minutes. The cause is unknown.');
  return reason('NO_CONFIRMED_DELAY', 'No delay is confirmed by the current order data.');
}

export function supportRoutes(app, db, c) {
  app.post('/api/support/ask', auth(c, 'customer', 'admin'), rateLimit(30, 1), async (req, res) => {
    const { order_id, question: prompt } = question.parse(req.body);
    const intent = intentOf(prompt);
    const tool_calls = [];
    async function call(name, fn) {
      tool_calls.push({ name, order_id });
      return fn();
    }
    const o = await call('get_order', () => visibleOrder(db, order_id, req.actor));
    const live = await call('get_tracking', () => tracking(db, c, o));
    const delay = intent === 'delay' ? await call('classify_delay', () => classifyDelay(o, live)) : undefined;
    let answer = 'Order ' + o._id + ' is ' + o.status + '.';
    if (intent === 'unknown') answer += ' I can answer questions about tracking and delays.';
    if (delay) answer += ' ' + delay.message;
    if (intent === 'tracking' && o.status === 'READY') {
      answer += o.rider_id ? ' A rider is assigned.' : ' No rider is assigned yet.';
    }
    if (live.rider_location) {
      const { lat, lng } = live.rider_location;
      answer += ' Last rider location: ' + lat.toFixed(5) + ', ' + lng.toFixed(5) + '.';
    }
    if (live.eta_seconds > 0) answer += ' Estimated arrival in ' + Math.ceil(live.eta_seconds / 60) + ' min.';
    res.json({ answer, intent, order_id, status: o.status, delay_reason: delay?.code, ...live, tool_calls });
  });

  app.get('/api/admin/ops', auth(c, 'admin'), rateLimit(30, 2), async (req, res) => {
    const now = Date.now();
    const [active, online, counts] = await Promise.all([
      db.orders.find({ status: { $in: ['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP'] } })
        .sort({ updatedAt: 1 }).limit(1000).toArray(),
      db.positions.find({ seenAt: { $gt: new Date(now - c.offlineMs) } }, { projection: { _id: 1 } }).toArray(),
      db.orders.aggregate([{ $group: { _id: '$status', orders: { $sum: 1 } } }]).toArray(),
    ]);
    const riders = new Set(online.map(p => p._id));
    const reasons = {};
    const orders = active.map(o => {
      const result = classifyDelay(o, { rider_location: riders.has(o.rider_id) }, now);
      reasons[result.code] = (reasons[result.code] || 0) + 1;
      return { order_id: o._id, status: o.status, ...result };
    });
    res.json({ online_riders: riders.size, counts, oldest_active: orders, reasons,
      expanded_searches: active.filter(o => o.dispatch?.radius > c.DISPATCH_RADIUS_M).length });
  });
}
