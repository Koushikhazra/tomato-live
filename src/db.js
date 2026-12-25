import { MongoClient } from 'mongodb';

export async function connect(c) {
  const client = new MongoClient(c.MONGODB_URI, {
    appName: 'tomato-live', maxPoolSize: 80, serverSelectionTimeoutMS: 10_000,
    writeConcern: { w: 'majority' },
  });
  try {
    await client.connect();
    const db = client.db(c.MONGODB_DB);
    const hello = await db.command({ hello: 1 });
    if (!hello.setName && hello.msg !== 'isdbgrid') {
      throw new Error('Transactions require a MongoDB replica set. Use Atlas or npm run local.');
    }
    const actors = db.collection('actors');
    const positions = db.collection('positions');
    const orders = db.collection('orders');
    const payments = db.collection('payments');
    await Promise.all([
      actors.createIndex({ role: 1 }),
      positions.createIndex({ point: '2dsphere' }),
      positions.createIndex({ seenAt: 1 }, { expireAfterSeconds: 86400 }),
      orders.createIndexes([
        { key: { customer_id: 1, key: 1 }, unique: true },
        { key: { 'dispatch.due': 1, readyAt: 1 }, sparse: true },
        { key: { 'offer.rider_id': 1, 'offer.expires_at': 1 }, sparse: true },
        { key: { 'offer.offer_id': 1 }, sparse: true, unique: true },
        { key: { rider_id: 1, status: 1 } },
        { key: { status: 1, updatedAt: 1 } },
      ]),
      payments.createIndex({ order_id: 1 }, { unique: true }),
    ]);
    const tx = fn => client.withSession(session => session.withTransaction(
      () => fn(session), { readConcern: { level: 'snapshot' }, writeConcern: { w: 'majority' } }
    ));
    return { db, actors, positions, orders, payments, tx, close: () => client.close() };
  } catch (error) {
    await client.close();
    throw error;
  }
}
