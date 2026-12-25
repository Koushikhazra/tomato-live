import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { setTimeout as sleep } from 'node:timers/promises';
import assert from 'node:assert/strict';
import { client } from './client.js';
import { replica } from './replica.js';
import { config } from '../src/config.js';
import { build } from '../src/app.js';

const total = Number(process.env.ORDERS ?? 200);
const fleetSize = Number(process.env.RIDERS ?? 100);
const arrivalMs = Number(process.env.ARRIVAL_MS ?? 150);
const near = { lat: 22.5726, lng: 88.3639 };
const offset = () => ({ lat: near.lat + Math.random() * .02 - .01, lng: near.lng + Math.random() * .02 - .01 });

async function pool(items, fn, width = 20) {
  const queue = [...items];
  await Promise.all(Array.from({ length: width }, async () => {
    while (queue.length) await fn(queue.shift());
  }));
}

async function simulate(api) {
  const { riders, restaurants, customers } = await api.ok('/api/eval/actors', { body: {
    riders: fleetSize, restaurants: 10, customers: 50, near, rider_capacity: 2,
  } });
  const jobs = new Map();
  const assigned = new Set();
  const positions = new Map(riders.map(r => [r.id, offset()]));
  const loads = new Map(riders.map(r => [r.id, []]));
  const latency = [];
  let delivered = 0, maxLoad = 0, pings = 0, stopped = false, failure;
  const started = Date.now();
  async function move(rider) {
    const location = positions.get(rider.id);
    const job = loads.get(rider.id)[0];
    const goal = job?.dropoff ?? offset();
    location.lat += (goal.lat - location.lat) * .6;
    location.lng += (goal.lng - location.lng) * .6;
    await api.ping(rider, location);
    pings++;
  }
  await pool(riders, move);
  let moving;
  const movement = setInterval(() => {
    if (!moving) moving = pool(riders, move).catch(e => { failure = e; }).finally(() => { moving = null; });
  }, 5000);

  let production;
  try {
    const startOrders = Date.now();
    production = pool(Array.from({ length: total }, (_, i) => i), async i => {
      if (stopped) return;
      const wait = startOrders + i * arrivalMs - Date.now();
      if (wait > 0) await sleep(wait);
      if (stopped) return;
      const actor = customers[i % customers.length];
      const dropoff = offset();
      const o = await api.ready(actor, restaurants[i % restaurants.length], dropoff);
      jobs.set(o.id, { id: o.id, dropoff, actor, ready: Date.parse(o.updated_at) });
    }).catch(e => { failure = e; });
    console.log('Simulating', total, 'orders for', riders.length, 'riders');
    while (delivered < total) {
      if (failure) throw failure;
      if (Date.now() - started > 120_000) throw new Error('Two minute budget exceeded at ' + delivered);
      await pool(riders, async rider => {
        const load = loads.get(rider.id);
        for (const offer of await api.offers(rider)) {
          const job = jobs.get(offer.order_id);
          if (!job) continue;
          const outcome = await api.accept(rider, offer);
          if (outcome.status === 409) continue;
          assert.equal(outcome.status, 200);
          assert.equal(assigned.has(job.id), false, 'Order assigned twice');
          assigned.add(job.id);
          latency.push(Date.now() - job.ready);
          load.push(job);
          assert.ok(load.length <= rider.capacity, 'Capacity exceeded');
          maxLoad = Math.max(maxLoad, load.length);
          await api.status(rider, job, 'PICKED_UP');
        }
        // Keep each load in flight for a ping cycle before freeing slots.
        for (const job of [...load]) {
          if (!job.picked) job.picked = Date.now();
          if (Date.now() - job.picked < 5200) continue;
          await api.status(rider, job, 'DELIVERED');
          load.splice(load.indexOf(job), 1);
          delivered++;
        }
      });
      if (delivered < total) await sleep(650);
    }
    await production;
    if (failure) throw failure;
    await pool(jobs.values(), async job => {
      const o = await api.ok('/api/orders/' + job.id, { actor: job.actor });
      assert.equal(o.status, 'DELIVERED');
      assert.equal(o.history.filter(h => h.event === 'ASSIGNED').length, 1);
    });
    latency.sort((a, b) => a - b);
    assert.equal(assigned.size, total);
    console.log(JSON.stringify({
      orders: total, riders: fleetSize, delivered, pings, max_load: maxLoad,
      double_assignments: 0, capacity_violations: 0,
      p95_ready_to_accept_ms: latency[Math.floor(latency.length * .95)],
      elapsed_seconds: (Date.now() - started) / 1000,
    }, null, 2));
  } finally {
    stopped = true;
    clearInterval(movement);
    await Promise.all([moving, production]);
  }
}

if (process.env.SIM_BASE_URL) {
  await simulate(client(process.env.SIM_BASE_URL, process.env.WEBHOOK_SECRET ?? 'whsec_aiopen_r2_test'));
} else {
  const mongo = await replica();
  let backend, server;
  try {
    const c = config({ MONGODB_URI: mongo.getUri('tomato_sim'), JWT_SECRET: randomBytes(48).toString('hex'),
      WEBHOOK_SECRET: 'whsec_aiopen_r2_test', ENABLE_EVAL: 'true' });
    backend = await build(c);
    server = backend.app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    await simulate(client('http://127.0.0.1:' + server.address().port, c.WEBHOOK_SECRET));
    assert.equal(await backend.db.actors.countDocuments({ 'slots.0': { $exists: true } }), 0);
  } finally {
    server?.close();
    await backend?.close();
    await mongo.stop();
  }
}
