import { createHmac, timingSafeEqual } from 'node:crypto';
import { ApiError, check, rateLimit } from './http.js';
import { payment, cents } from './schemas.js';

export function verify(c, signature, raw) {
  const parts = /^t=(\d{1,12}),\s*v1=([a-f0-9]{64})$/i.exec(signature ?? '');
  check(parts && Buffer.isBuffer(raw), 401, 'BAD_SIGNATURE', 'Invalid signature');
  check(Math.abs(Math.floor(Date.now() / 1000) - Number(parts[1])) <= 300,
    401, 'STALE_SIGNATURE', 'Timestamp is outside the five minute tolerance');
  const digest = createHmac('sha256', c.WEBHOOK_SECRET).update(parts[1] + '.').update(raw).digest();
  check(timingSafeEqual(digest, Buffer.from(parts[2], 'hex')), 401, 'BAD_SIGNATURE', 'Invalid signature');
}

export function paymentRoutes(app, db, c, parser) {
  app.post('/api/payments/webhook', rateLimit(1000, 100), parser, async (req, res) => {
    verify(c, req.get('X-Signature'), req.body);
    let parsed;
    try { parsed = JSON.parse(req.body.toString('utf8')); }
    catch { throw new ApiError(400, 'INVALID_BODY', 'Expected JSON'); }
    const { id, data } = payment.parse(parsed);
    try {
      await db.tx(async session => {
        const now = new Date();
        await db.payments.insertOne({ _id: id, ...data, receivedAt: now }, { session });
        const paid = await db.orders.updateOne({
          _id: data.order_id, status: 'PLACED', paid: false, amountCents: cents(data.amount),
        }, { $set: { paid: true, paidAt: now, updatedAt: now },
          $push: { history: { event: 'PAID', at: now } } }, { session });
        check(paid.matchedCount, 409, 'PAYMENT_MISMATCH', 'Expected an unpaid PLACED order with the exact amount');
      });
    } catch (error) {
      if (error.code === 11000) throw new ApiError(409, 'PAYMENT_REPLAY', 'Payment already processed');
      throw error;
    }
    res.json({ received: true, order_id: data.order_id, paid: true });
  });
}
