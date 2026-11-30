// Regression tests for the payment/RSVP hardening fixes: webhook retries,
// payment_status checks, double-cancel refunds, seat holds, ticket counts and
// event-credit ownership.
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import express from 'express';
import request from 'supertest';
import { eq, sql } from 'drizzle-orm';
import { getTestDb, closeTestDb, resetTestDb, seedHelpers } from '../../helpers/db.js';
import * as schema from '../../../drizzle/schema';
import { eventCredit } from '../../../server/src/schema.js';

const HOOK_TIMEOUT_MS = 60000;
const TEST_TIMEOUT_MS = 30000;

vi.mock('../../../server/src/db.js', async () => {
  const { getTestDb } = await import('../../helpers/db.js');
  const db = await getTestDb();
  return { db, pool: { query: vi.fn() } };
});

vi.mock('../../../server/src/middleware/auth.js', () => ({
  default: () => (req, res, next) => {
    const token = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
    if (!token) return res.status(401).json({ message: 'Token required' });
    req.user = { sub: token };
    return next();
  },
  optional: () => (req, res, next) => {
    const token = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
    if (token) req.user = { sub: token };
    return next();
  },
}));

const stripeMock = {
  checkout: {
    sessions: {
      create: vi.fn().mockResolvedValue({
        id: 'cs_hardening',
        url: 'https://checkout.stripe.com/test/cs_hardening',
        payment_intent: null,
        customer: null,
        payment_status: 'unpaid',
      }),
    },
  },
  refunds: {
    create: vi.fn().mockResolvedValue({ id: 're_hardening', status: 'succeeded', charge: 'ch_hardening' }),
    list: vi.fn().mockResolvedValue({ data: [] }),
  },
  subscriptions: { retrieve: vi.fn() },
  webhooks: {
    constructEvent: vi.fn().mockImplementation((body) => JSON.parse(Buffer.isBuffer(body) ? body.toString('utf8') : String(body))),
  },
};

vi.mock('../../../server/src/config/stripe.js', () => ({ stripe: stripeMock }));

function makeApp(eventsRouter) {
  const app = express();
  app.use(express.json());
  app.use('/api/v1/events', eventsRouter);
  return app;
}

async function paidEventFixture(db, overrides = {}) {
  const owner = await seedHelpers.createUser(db, { cognitoSub: `owner-${Math.random()}` });
  const group = await seedHelpers.createFoodieGroup(db);
  const merchant = await seedHelpers.createMerchant(db, owner.id);
  await seedHelpers.createMerchantBillingProfile(db, merchant.id);
  const evt = await seedHelpers.createEvent(db, group.id, merchant.id, {
    isFree: false,
    priceCents: 2500,
    capacity: 10,
    maxTicketsPerGuest: 2,
    ...overrides,
  });
  return { owner, group, merchant, evt };
}

describe('Payment / RSVP hardening', () => {
  let db;
  let app;
  let handleWebhook;

  beforeAll(async () => {
    process.env.ENABLE_PAID_EVENT_PAYMENTS = 'true';
    process.env.STRIPE_WEBHOOK_SECRET = 'whsec_test';
    db = await getTestDb();
    const eventsRouter = (await import('../../../server/src/routes/events.js')).default;
    handleWebhook = (await import('../../../server/src/stripeWebhookHandler.js')).handleWebhook;
    app = makeApp(eventsRouter);
  }, HOOK_TIMEOUT_MS);

  afterAll(async () => {
    await closeTestDb();
  }, HOOK_TIMEOUT_MS);

  beforeEach(async () => {
    stripeMock.checkout.sessions.create.mockClear();
    stripeMock.refunds.create.mockClear();
    stripeMock.refunds.list.mockClear();
    await resetTestDb();
  }, HOOK_TIMEOUT_MS);

  describe('Stripe webhook retries', () => {
    it('returns 500 on a processing error and fully processes the retry', async () => {
      const { evt } = await paidEventFixture(db);
      const order = await seedHelpers.createEventOrder(db, evt, {
        guestEmail: 'retry@example.com',
        amountCents: 2500,
        status: 'pending_payment',
      });

      const payload = JSON.stringify({
        id: 'evt_retry_me',
        type: 'checkout.session.completed',
        data: {
          object: {
            id: 'cs_retry',
            payment_status: 'paid',
            payment_intent: 'pi_retry',
            metadata: { payment_type: 'event_ticket', event_order_id: order.id },
          },
        },
      });

      // Make the first attempt fail inside the handler (event row lookup).
      const eventsTable = db.select;
      let calls = 0;
      db.select = (...args) => {
        calls += 1;
        // 1st select = payment_event lookup, 2nd = order lookup → fail there.
        if (calls === 2) throw new Error('transient database error');
        return eventsTable.apply(db, args);
      };
      let first;
      try {
        first = await handleWebhook(payload, 'sig');
      } finally {
        db.select = eventsTable;
      }
      expect(first.status).toBe(500);

      const [failedRow] = await db.select().from(schema.paymentEvent).where(eq(schema.paymentEvent.eventId, 'evt_retry_me'));
      expect(failedRow.processingError).toBeTruthy();
      expect(failedRow.processedAt).toBeNull();

      const retry = await handleWebhook(payload, 'sig');
      expect(retry.status).toBe(200);
      expect(retry.body.duplicate).toBeUndefined();

      const [confirmed] = await db.select().from(schema.eventOrder).where(eq(schema.eventOrder.id, order.id));
      expect(confirmed.status).toBe('paid');
      expect(confirmed.rsvpId).toBeTruthy();

      const [doneRow] = await db.select().from(schema.paymentEvent).where(eq(schema.paymentEvent.eventId, 'evt_retry_me'));
      expect(doneRow.processingError).toBeNull();
      expect(doneRow.processedAt).toBeTruthy();

      // A third delivery after success is a duplicate.
      const third = await handleWebhook(payload, 'sig');
      expect(third.body.duplicate).toBe(true);
    }, TEST_TIMEOUT_MS);

    it('creates one RSVP when both checkout.session.completed and payment_intent.succeeded arrive', async () => {
      const { evt } = await paidEventFixture(db);
      const order = await seedHelpers.createEventOrder(db, evt, {
        guestEmail: 'both@example.com',
        amountCents: 2500,
        stripePaymentIntentId: 'pi_both',
        status: 'pending_payment',
      });
      const meta = { payment_type: 'event_ticket', event_order_id: order.id };

      await Promise.all([
        handleWebhook(JSON.stringify({
          id: 'evt_both_cs',
          type: 'checkout.session.completed',
          data: { object: { id: 'cs_both', payment_status: 'paid', payment_intent: 'pi_both', metadata: meta } },
        }), 'sig'),
        handleWebhook(JSON.stringify({
          id: 'evt_both_pi',
          type: 'payment_intent.succeeded',
          data: { object: { id: 'pi_both', status: 'succeeded', latest_charge: 'ch_both', metadata: meta } },
        }), 'sig'),
      ]);

      const rsvps = await db.select().from(schema.eventRsvp).where(eq(schema.eventRsvp.eventId, evt.id));
      expect(rsvps).toHaveLength(1);
      const [confirmed] = await db.select().from(schema.eventOrder).where(eq(schema.eventOrder.id, order.id));
      expect(confirmed.rsvpId).toBe(rsvps[0].id);
    }, TEST_TIMEOUT_MS);

    it('does not grant an event ticket while checkout payment_status is unpaid', async () => {
      const { evt } = await paidEventFixture(db);
      const order = await seedHelpers.createEventOrder(db, evt, {
        guestEmail: 'ach@example.com',
        amountCents: 2500,
        status: 'pending_payment',
      });

      const res = await handleWebhook(JSON.stringify({
        id: 'evt_unpaid_cs',
        type: 'checkout.session.completed',
        data: {
          object: {
            id: 'cs_unpaid',
            payment_status: 'unpaid',
            metadata: { payment_type: 'event_ticket', event_order_id: order.id },
          },
        },
      }), 'sig');
      expect(res.status).toBe(200);

      const [stillPending] = await db.select().from(schema.eventOrder).where(eq(schema.eventOrder.id, order.id));
      expect(stillPending.status).toBe('pending_payment');
      expect(stillPending.rsvpId).toBeNull();
    }, TEST_TIMEOUT_MS);

    it('does not grant a coupon book purchase until payment_status is paid', async () => {
      const buyer = await seedHelpers.createUser(db, { cognitoSub: 'async-buyer' });
      const group = await seedHelpers.createFoodieGroup(db);
      const [pending] = await db.insert(schema.purchase).values({
        userId: buyer.id,
        groupId: group.id,
        provider: 'stripe',
        stripeCheckoutId: 'cs_async_book',
        amountCents: 2000,
        currency: 'usd',
        status: 'pending',
      }).returning();

      const session = { id: 'cs_async_book', mode: 'payment', payment_status: 'unpaid', metadata: {} };
      await handleWebhook(JSON.stringify({ id: 'evt_book_completed', type: 'checkout.session.completed', data: { object: session } }), 'sig');
      let [row] = await db.select().from(schema.purchase).where(eq(schema.purchase.id, pending.id));
      expect(row.status).toBe('pending');

      await handleWebhook(JSON.stringify({
        id: 'evt_book_async_ok',
        type: 'checkout.session.async_payment_succeeded',
        data: { object: { ...session, payment_status: 'paid' } },
      }), 'sig');
      [row] = await db.select().from(schema.purchase).where(eq(schema.purchase.id, pending.id));
      expect(row.status).toBe('paid');
    }, TEST_TIMEOUT_MS);
  });

  describe('Double cancel', () => {
    it('refunds once with an idempotency key when an RSVP is cancelled twice', async () => {
      const { evt } = await paidEventFixture(db, {
        startDatetime: new Date(Date.now() + 30 * 86400000).toISOString(),
        endDatetime: new Date(Date.now() + 31 * 86400000).toISOString(),
      });
      const guest = await seedHelpers.createUser(db, { cognitoSub: 'cancel-guest' });
      const rsvp = await seedHelpers.createEventRsvp(db, evt.id, { userId: guest.id, status: 'going' });
      const order = await seedHelpers.createEventOrder(db, evt, {
        userId: guest.id,
        rsvpId: rsvp.id,
        amountCents: 2500,
        status: 'paid',
        stripeChargeId: 'ch_cancel',
      });

      const [a, b] = await Promise.all([
        request(app).post(`/api/v1/events/${evt.id}/rsvp/${rsvp.id}/cancel`).set('Authorization', 'Bearer cancel-guest').send({}),
        request(app).post(`/api/v1/events/${evt.id}/rsvp/${rsvp.id}/cancel`).set('Authorization', 'Bearer cancel-guest').send({}),
      ]);

      const statuses = [a.status, b.status].sort();
      expect(statuses[0]).toBe(200);
      expect([404, 409]).toContain(statuses[1]);
      expect(stripeMock.refunds.create).toHaveBeenCalledTimes(1);
      const [, options] = stripeMock.refunds.create.mock.calls[0];
      expect(options.idempotencyKey).toBe(`event-order-refund:${order.id}:0`);

      const refunds = await db.select().from(schema.eventRefund).where(eq(schema.eventRefund.eventOrderId, order.id));
      expect(refunds).toHaveLength(1);
    }, TEST_TIMEOUT_MS);
  });

  describe('Refund retry', () => {
    async function cancelWithFailingStripe() {
      const { evt } = await paidEventFixture(db, {
        startDatetime: new Date(Date.now() + 30 * 86400000).toISOString(),
        endDatetime: new Date(Date.now() + 31 * 86400000).toISOString(),
      });
      const guest = await seedHelpers.createUser(db, { cognitoSub: 'retry-guest' });
      const rsvp = await seedHelpers.createEventRsvp(db, evt.id, { userId: guest.id, status: 'going' });
      const order = await seedHelpers.createEventOrder(db, evt, {
        userId: guest.id,
        rsvpId: rsvp.id,
        amountCents: 2500,
        status: 'paid',
        stripeChargeId: 'ch_retry',
      });

      stripeMock.refunds.create.mockRejectedValueOnce(new Error('Stripe is down'));
      const res = await request(app)
        .post(`/api/v1/events/${evt.id}/rsvp/${rsvp.id}/cancel`)
        .set('Authorization', 'Bearer retry-guest')
        .send({});
      expect(res.status).toBe(200);

      const [refundRow] = await db.select().from(schema.eventRefund).where(eq(schema.eventRefund.eventOrderId, order.id));
      // Backdate so the retry job (which skips very recent rows) picks it up.
      await db.execute(sql`UPDATE event_refund SET updated_at = NOW() - INTERVAL '1 hour' WHERE id = ${refundRow.id}`);
      return { order, rsvp, refundRow };
    }

    it('keeps a failed Stripe refund pending and the daily retry completes it', async () => {
      const { retryPendingEventRefunds } = await import('../../../server/src/services/eventPaymentService.js');
      const { order, rsvp, refundRow } = await cancelWithFailingStripe();

      expect(refundRow.status).toBe('pending');
      expect(refundRow.stripeRefundId).toBeNull();
      expect(refundRow.amountCents).toBe(2500);
      const [cancelledRsvp] = await db.select().from(schema.eventRsvp).where(eq(schema.eventRsvp.id, rsvp.id));
      expect(cancelledRsvp.status).toBe('cancelled');

      stripeMock.refunds.create.mockClear();
      stripeMock.refunds.create.mockResolvedValueOnce({ id: 're_retried', status: 'succeeded', charge: 'ch_retry' });
      const summary = await retryPendingEventRefunds({ database: db });
      expect(summary.succeeded).toBe(1);
      expect(stripeMock.refunds.list).toHaveBeenCalledWith({ charge: 'ch_retry', limit: 100 });
      expect(stripeMock.refunds.create).toHaveBeenCalledTimes(1);
      const [args, options] = stripeMock.refunds.create.mock.calls[0];
      expect(args.metadata.event_refund_id).toBe(refundRow.id);
      expect(options.idempotencyKey).toBe(`event-refund-retry:${refundRow.id}:1`);

      const [after] = await db.select().from(schema.eventRefund).where(eq(schema.eventRefund.id, refundRow.id));
      expect(after.status).toBe('succeeded');
      expect(after.stripeRefundId).toBe('re_retried');
      const [orderAfter] = await db.select().from(schema.eventOrder).where(eq(schema.eventOrder.id, order.id));
      expect(orderAfter.status).toBe('refunded');
      expect(orderAfter.refundedAmountCents).toBe(2500);

      // Nothing left to retry.
      const again = await retryPendingEventRefunds({ database: db });
      expect(again.processed).toBe(0);
    }, TEST_TIMEOUT_MS);

    it('does not refund twice when Stripe already has the refund', async () => {
      const { retryPendingEventRefunds } = await import('../../../server/src/services/eventPaymentService.js');
      const { refundRow } = await cancelWithFailingStripe();

      stripeMock.refunds.create.mockClear();
      stripeMock.refunds.list.mockResolvedValueOnce({
        data: [{ id: 're_existing', status: 'succeeded', charge: 'ch_retry', metadata: { event_refund_id: refundRow.id } }],
      });
      const summary = await retryPendingEventRefunds({ database: db });
      expect(summary.succeeded).toBe(1);
      expect(stripeMock.refunds.create).not.toHaveBeenCalled();
      const [after] = await db.select().from(schema.eventRefund).where(eq(schema.eventRefund.id, refundRow.id));
      expect(after.stripeRefundId).toBe('re_existing');
    }, TEST_TIMEOUT_MS);

    it('marks the refund failed after repeated retry failures', async () => {
      const { retryPendingEventRefunds, EVENT_REFUND_MAX_RETRY_ATTEMPTS } = await import('../../../server/src/services/eventPaymentService.js');
      const { refundRow } = await cancelWithFailingStripe();

      stripeMock.refunds.create.mockRejectedValue(new Error('still down'));
      try {
        for (let i = 0; i < EVENT_REFUND_MAX_RETRY_ATTEMPTS; i += 1) {
          await db.execute(sql`UPDATE event_refund SET updated_at = NOW() - INTERVAL '1 hour' WHERE id = ${refundRow.id}`);
          await retryPendingEventRefunds({ database: db });
        }
      } finally {
        stripeMock.refunds.create.mockReset();
        stripeMock.refunds.create.mockResolvedValue({ id: 're_hardening', status: 'succeeded', charge: 'ch_hardening' });
      }
      const [after] = await db.select().from(schema.eventRefund).where(eq(schema.eventRefund.id, refundRow.id));
      expect(after.status).toBe('failed');
      expect(after.failureReason).toMatch(/retries exhausted/);
    }, TEST_TIMEOUT_MS);
  });

  describe('Seat holds', () => {
    it('creates Checkout Sessions with a short expiry', async () => {
      const { evt } = await paidEventFixture(db);
      const before = Math.floor(Date.now() / 1000);
      const res = await request(app).post(`/api/v1/events/${evt.id}/rsvp`).send({
        attendees: 1,
        guest_email: 'hold@example.com',
        refund_policy_accepted: true,
      });
      expect(res.status).toBe(201);
      const args = stripeMock.checkout.sessions.create.mock.calls[0][0];
      expect(args.expires_at - before).toBeGreaterThanOrEqual(30 * 60);
      expect(args.expires_at - before).toBeLessThanOrEqual(60 * 60);
    }, TEST_TIMEOUT_MS);

    it('ignores abandoned pending orders older than the hold window', async () => {
      const { evt } = await paidEventFixture(db, { capacity: 1, maxTicketsPerGuest: 1 });
      const stale = await seedHelpers.createEventOrder(db, evt, {
        guestEmail: 'stale@example.com',
        amountCents: 2500,
        status: 'pending_payment',
      });
      await db.execute(sql`UPDATE event_order SET created_at = NOW() - interval '2 hours' WHERE id = ${stale.id}`);

      const res = await request(app).post(`/api/v1/events/${evt.id}/rsvp`).send({
        attendees: 1,
        guest_email: 'fresh@example.com',
        refund_policy_accepted: true,
      });
      expect(res.status).toBe(201);
      expect(res.body.requiresPayment).toBe(true);
    }, TEST_TIMEOUT_MS);

    it('still counts recent pending orders as held seats', async () => {
      const { evt } = await paidEventFixture(db, { capacity: 1, maxTicketsPerGuest: 1 });
      await seedHelpers.createEventOrder(db, evt, {
        guestEmail: 'recent@example.com',
        amountCents: 2500,
        status: 'pending_payment',
      });

      const res = await request(app).post(`/api/v1/events/${evt.id}/rsvp`).send({
        attendees: 1,
        guest_email: 'second@example.com',
        refund_policy_accepted: true,
      });
      expect(res.status).toBe(409);
    }, TEST_TIMEOUT_MS);

    it('throttles repeated guest RSVPs from one IP for one event', async () => {
      const { evt } = await paidEventFixture(db, { isFree: true, priceCents: null, capacity: 100 });
      const statuses = [];
      for (let i = 0; i < 7; i += 1) {
        const res = await request(app)
          .post(`/api/v1/events/${evt.id}/rsvp`)
          .set('X-Real-IP', '203.0.113.9')
          .send({ attendees: 1, guest_email: `spam${i}@example.com` });
        statuses.push(res.status);
      }
      expect(statuses.slice(0, 5).every((s) => s === 201)).toBe(true);
      expect(statuses.at(-1)).toBe(429);
    }, TEST_TIMEOUT_MS);
  });

  describe('Ticket counts', () => {
    it.each([[-3], [0], [1.5], ['abc'], [3]])('rejects attendees=%s', async (attendees) => {
      const { evt } = await paidEventFixture(db, { isFree: true, priceCents: null, maxTicketsPerGuest: 2 });
      const res = await request(app).post(`/api/v1/events/${evt.id}/rsvp`).send({
        attendees,
        guest_email: 'count@example.com',
      });
      expect(res.status).toBe(400);
    }, TEST_TIMEOUT_MS);
  });

  describe('Event credits', () => {
    async function seedCredit(evt, { userId = null, guestEmail = null } = {}) {
      const source = await seedHelpers.createEventOrder(db, evt, {
        userId,
        guestEmail,
        amountCents: 5000,
        status: 'cancelled',
      });
      await db.insert(eventCredit).values({
        userId,
        guestEmail,
        merchantId: evt.merchantId,
        sourceEventOrderId: source.id,
        amountCents: 5000,
        refundPolicyVersion: 'event-refunds-v2',
        expiresAt: new Date(Date.now() + 30 * 86400000).toISOString(),
      });
    }

    it('does not offer or reveal a credit to an anonymous caller who types its email', async () => {
      const { evt } = await paidEventFixture(db);
      await seedCredit(evt, { guestEmail: 'victim@example.com' });

      const res = await request(app).post(`/api/v1/events/${evt.id}/rsvp`).send({
        attendees: 1,
        guest_email: 'victim@example.com',
        refund_policy_accepted: true,
      });
      expect(res.status).toBe(201);
      expect(res.body.requiresCreditDecision).toBeUndefined();
      expect(res.body.credit).toBeUndefined();
      expect(res.body.requiresPayment).toBe(true);
    }, TEST_TIMEOUT_MS);

    it('does not apply another person\'s credit to a signed-in user who types their email', async () => {
      const { evt } = await paidEventFixture(db);
      await seedHelpers.createUser(db, { cognitoSub: 'signed-in', email: 'me@example.com' });
      await seedCredit(evt, { guestEmail: 'victim@example.com' });

      const res = await request(app)
        .post(`/api/v1/events/${evt.id}/rsvp`)
        .set('Authorization', 'Bearer signed-in')
        .send({ attendees: 1, guest_email: 'victim@example.com', refund_policy_accepted: true, use_credit: true });
      expect(res.status).toBe(201);
      expect(res.body.paidWithCredit).toBeUndefined();
      expect(res.body.requiresPayment).toBe(true);
    }, TEST_TIMEOUT_MS);

    it('offers the signed-in user their own credit', async () => {
      const { evt } = await paidEventFixture(db);
      const me = await seedHelpers.createUser(db, { cognitoSub: 'credit-owner', email: 'owner@example.com' });
      await seedCredit(evt, { userId: me.id });

      const res = await request(app)
        .post(`/api/v1/events/${evt.id}/rsvp`)
        .set('Authorization', 'Bearer credit-owner')
        .send({ attendees: 1, refund_policy_accepted: true });
      expect(res.status).toBe(200);
      expect(res.body.requiresCreditDecision).toBe(true);
    }, TEST_TIMEOUT_MS);
  });
});
