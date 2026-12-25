const radians = d => d * Math.PI / 180;
export function distance(a, b) {
  const x = Math.sin(radians(b.lat - a.lat) / 2) ** 2 +
    Math.cos(radians(a.lat)) * Math.cos(radians(b.lat)) * Math.sin(radians(b.lng - a.lng) / 2) ** 2;
  return 12_742_000 * Math.asin(Math.sqrt(Math.min(1, x)));
}

function actions(orders) {
  return orders.flatMap(o => {
    const drop = { order_id: o._id, action: 'DELIVER', location: o.dropoff };
    return o.status === 'PICKED_UP' ? [drop] :
      [{ order_id: o._id, action: 'PICK_UP', location: o.pickup }, drop];
  });
}

// Explore every valid pickup/drop sequence for a pair. Larger loads use nearest feasible stop.
function plan(origin, pending, exact) {
  if (!pending.length) return { meters: 0, stops: [] };
  const choices = pending.filter(step => step.action === 'PICK_UP' ||
    !pending.some(p => p.order_id === step.order_id && p.action === 'PICK_UP'))
    .map(step => ({ step, leg: distance(origin, step.location) }))
    .sort((a, b) => a.leg - b.leg);
  let best;
  for (const { step, leg } of choices) {
    const rest = plan(step.location, pending.filter(p => p !== step), exact);
    if (!best || leg + rest.meters < best.meters) {
      best = { meters: leg + rest.meters, stops: [{ ...step, leg_m: Math.round(leg) }, ...rest.stops] };
    }
    if (!exact) break;
  }
  return best;
}

const travel = meters => Math.round(meters * 1.25 / 5.5);

export async function riderRoute(db, c, riderId) {
  const [point, orders] = await Promise.all([
    db.positions.findOne({ _id: riderId, seenAt: { $gt: new Date(Date.now() - c.offlineMs) } }),
    db.orders.find({ rider_id: riderId, status: { $in: ['READY', 'PICKED_UP'] } },
      { projection: { status: 1, pickup: 1, dropoff: 1 } }).sort({ assignedAt: 1 }).toArray(),
  ]);
  if (!point) return null;
  const [lng, lat] = point.point.coordinates;
  const origin = { lat, lng };
  const pending = actions(orders);
  const result = plan(origin, pending, orders.length <= 2);
  let seconds = 0;
  for (const stop of result.stops) {
    seconds += travel(stop.leg_m) + (stop.action === 'PICK_UP' ? 90 : 45);
    stop.eta_seconds = seconds;
  }
  const direct = pending.reduce((total, stop, i) =>
    total + distance(i ? pending[i - 1].location : origin, stop.location), 0);
  return {
    rider_location: { ...origin, seen_at: point.seenAt, heading: point.heading },
    batched: orders.length > 1, stops: result.stops, distance_m: Math.round(result.meters),
    saved_m: Math.max(0, Math.round(direct - result.meters)),
  };
}

export async function tracking(db, c, o) {
  let eta = null;
  let location = null;
  if (o.status === 'DELIVERED') eta = 0;
  else if (o.status !== 'CANCELLED' && o.rider_id) {
    const route = await riderRoute(db, c, o.rider_id);
    const drop = route?.stops.find(s => s.order_id === o._id && s.action === 'DELIVER');
    if (drop) {
      location = route.rider_location;
      eta = drop.eta_seconds;
    }
  } else if (o.status === 'ACCEPTED' || o.status === 'READY') {
    const prep = o.status === 'ACCEPTED' ? Math.max(0, 600 - Math.floor((Date.now() - o.updatedAt) / 1000)) : 0;
    eta = prep + 300 + travel(distance(o.pickup, o.dropoff));
  }
  return {
    rider_location: location, eta_seconds: eta,
    eta_at: eta == null ? null : o.status === 'DELIVERED' ? o.updatedAt : new Date(Date.now() + eta * 1000),
  };
}
