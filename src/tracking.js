import { EventEmitter } from 'node:events';
import { auth, rateLimit } from './http.js';
import { visibleOrder } from './orders.js';
import { tracking } from './routes.js';

// One change stream per process, regardless of the number of connected customers.
export function trackingRoutes(app, db, c) {
  const bus = new EventEmitter();
  bus.setMaxListeners(0);
  const connections = new Set();
  const stream = db.db.watch([
    { $match: { $or: [
      { 'ns.coll': 'positions', operationType: { $in: ['insert', 'update', 'replace'] } },
      { 'ns.coll': 'orders', 'updateDescription.updatedFields.updatedAt': { $exists: true } },
    ] } },
  ]);
  let healthy = true;
  stream.on('change', change => {
    const prefix = change.ns.coll === 'orders' ? 'order:' : 'rider:';
    bus.emit(prefix + change.documentKey._id);
  });
  stream.on('error', error => {
    healthy = false;
    console.error('Tracking change stream unavailable, polling snapshots', error.code);
  });

  app.get('/api/orders/:id/track', auth(c, 'customer', 'admin'), rateLimit(30, 2), async (req, res) => {
    await visibleOrder(db, req.params.id, req.actor);
    res.set({
      'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store, no-transform',
      'X-Accel-Buffering': 'no', Connection: 'keep-alive',
    });
    res.flushHeaders();
    connections.add(res);
    const topic = 'order:' + req.params.id;
    let rider, previous, busy = false, dirty = false, blocked = false;
    let last = 0;
    async function send() {
      if (res.destroyed || res.writableEnded) return;
      if (busy || blocked) { dirty = true; return; }
      busy = true;
      dirty = false;
      try {
        const o = await visibleOrder(db, req.params.id, req.actor);
        if (res.destroyed || res.writableEnded) return;
        if (rider !== o.rider_id) {
          if (rider) bus.off('rider:' + rider, send);
          rider = o.rider_id;
          if (rider) bus.on('rider:' + rider, send);
        }
        const state = { id: o._id, status: o.status, paid: o.paid, rider_id: o.rider_id,
          updated_at: o.updatedAt, ...await tracking(db, c, o) };
        let type = 'snapshot';
        if (previous) {
          if (previous.status !== o.status || previous.paid !== o.paid) type = 'status';
          else if (previous.rider_id !== o.rider_id) type = 'assignment';
          else if (previous.rider_location?.seen_at?.getTime() !== state.rider_location?.seen_at?.getTime()) type = 'location';
          else type = 'eta';
        }
        previous = state;
        last = Date.now();
        blocked = !res.write('event: ' + type + '\ndata: ' + JSON.stringify(state) + '\n\n');
        if (['CANCELLED', 'DELIVERED'].includes(o.status)) res.end();
      } catch {
        res.end();
      } finally {
        busy = false;
        if (dirty && !blocked) void send();
      }
    }
    bus.on(topic, send);
    res.on('drain', () => { blocked = false; if (dirty) void send(); });
    const timer = setInterval(() => {
      if (Date.now() >= req.actor.exp * 1000) return res.end();
      if (!healthy || Date.now() - last >= 9000) void send();
    }, 1000);
    res.on('close', () => {
      clearInterval(timer);
      bus.off(topic, send);
      if (rider) bus.off('rider:' + rider, send);
      connections.delete(res);
    });
    void send();
  });

  return async () => {
    for (const socket of connections) socket.end();
    await stream.close();
  };
}
