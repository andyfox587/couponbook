import crypto from 'node:crypto';
import { and, asc, eq, isNull, or, sql } from 'drizzle-orm';
import { db as defaultDb } from '../db.js';
import {
  event,
  eventCredit,
  eventGuestToken,
  eventOrder,
  eventRefund,
  eventRsvp,
  merchant,
  merchantBillingProfile,
} from '../schema.js';
import { hasEntitlement } from '../authz/index.js';
import { stripe } from '../config/stripe.js';
import { sendNotificationWebhook } from './notificationService.js';
import { buildEventIcs, buildEventIcsUid } from '../utils/icsBuilder.js';
import { serverBaseUrl } from '../utils/appUrl.js';

export const EVENT_REFUND_POLICY_VERSION = 'event-refunds-v2';
export const PAID_EVENT_TERMS_VERSION = 'paid-events-v1';

// Unpaid ticket checkouts hold seats; keep the hold short. Stripe requires
// expires_at to be at least 30 minutes after session creation.
export const CHECKOUT_SESSION_TTL_MINUTES = 35;

export function paidEventPaymentsEnabled() {
  return process.env.ENABLE_PAID_EVENT_PAYMENTS === 'true';
}

function nowIso() {
  return new Date().toISOString();
}


function hashToken(rawToken) {
  return crypto.createHash('sha256').update(rawToken).digest('hex');
}

export function makeGuestToken() {
  return crypto.randomBytes(32).toString('base64url');
}

/**
 * Bearer code for the QR ticket. Stored plaintext on the RSVP so the ticket
 * can be re-displayed in the guest's profile (unlike hashed guest tokens).
 * 24 hex chars from 12 random bytes — fits varchar(32), collision-negligible.
 */
export function makeTicketCode() {
  return crypto.randomBytes(12).toString('hex');
}

export function buildCheckinUrl(eventId, ticketCode) {
  return `${serverBaseUrl().replace(/\/$/, '')}/checkin/${eventId}?code=${encodeURIComponent(ticketCode)}`;
}

export function buildTicketQrPngUrl(ticketCode) {
  return `${serverBaseUrl().replace(/\/$/, '')}/api/v1/events/tickets/${encodeURIComponent(ticketCode)}/qr.png`;
}

/**
 * Human-readable, tamper-evident ticket reference for door cross-check and
 * reconciliation — e.g. "WINE-20260625-JDOE-3F9A":
 *   EVENT-slug · YYYYMMDD start date · name token · 4-char hash of ticketCode.
 * The hash ties the reference to the (unguessable) ticketCode, so a forged
 * reference won't match a real ticket. Built server-side so the guest's ticket
 * and the door screen always render the identical value.
 */
export function buildTicketReference({ eventName, startDatetime, name, ticketCode } = {}) {
  const evt = (String(eventName || 'EVENT').toUpperCase().replace(/[^A-Z0-9]+/g, ' ').trim().split(' ')[0] || 'EVENT').slice(0, 6);
  const ymd = String(startDatetime || '').slice(0, 10).replace(/-/g, '') || '00000000';
  let raw = String(name || '');
  if (raw.includes('@')) raw = raw.split('@')[0];
  const nm = raw.toUpperCase().replace(/[^A-Z ]+/g, ' ').trim();
  let nameTok = 'GUEST';
  if (nm) {
    const parts = nm.split(/\s+/).filter(Boolean);
    nameTok = (parts.length > 1 ? parts[0][0] + parts[parts.length - 1] : parts[0]).slice(0, 8);
  }
  const h = crypto.createHash('sha256').update(String(ticketCode || '')).digest('hex').slice(0, 4).toUpperCase();
  return `${evt}-${ymd}-${nameTok}-${h}`;
}

export async function createGuestToken({
  database = defaultDb,
  eventId,
  eventOrderId = null,
  eventRsvpId = null,
  purpose,
  expiresAt,
  metadata = null,
}) {
  const rawToken = makeGuestToken();
  const [tokenRow] = await database
    .insert(eventGuestToken)
    .values({
      eventId,
      eventOrderId,
      eventRsvpId,
      purpose,
      tokenHash: hashToken(rawToken),
      expiresAt,
      metadata,
    })
    .returning();

  return { rawToken, tokenRow };
}

export async function findValidGuestToken({ database = defaultDb, rawToken, purpose }) {
  if (!rawToken) return null;
  const [tokenRow] = await database
    .select()
    .from(eventGuestToken)
    .where(
      and(
        eq(eventGuestToken.tokenHash, hashToken(rawToken)),
        eq(eventGuestToken.purpose, purpose),
        isNull(eventGuestToken.usedAt),
        isNull(eventGuestToken.revokedAt),
        sql`${eventGuestToken.expiresAt} > ${nowIso()}`,
      ),
    )
    .limit(1);

  return tokenRow || null;
}

export async function markGuestTokenUsed({ database = defaultDb, tokenId }) {
  await database
    .update(eventGuestToken)
    .set({ usedAt: nowIso() })
    .where(eq(eventGuestToken.id, tokenId));
}

export async function assertMerchantPaidEventReady({ database = defaultDb, merchantId }) {
  const [profile] = await database
    .select()
    .from(merchantBillingProfile)
    .where(eq(merchantBillingProfile.merchantId, merchantId))
    .limit(1);

  const ready = !!profile
    && profile.paidEventsEnabled
    && profile.payoutDestinationVerified
    && profile.backupChargeMethodReady
    && !!profile.paidEventTermsAcceptedAt;

  if (!ready) {
    const error = new Error('Merchant billing setup is required before paid event ticketing can be enabled');
    error.status = 409;
    error.code = 'MERCHANT_BILLING_NOT_READY';
    throw error;
  }

  return profile;
}

export async function resolveTicketPrice({ database = defaultDb, eventRow, dbUser = null }) {
  if (eventRow.isFree) {
    return { amountCents: 0, currency: 'usd', pricingBasis: 'free' };
  }

  if (dbUser && eventRow.membersOnlyPriceCents != null) {
    const entitled = await hasEntitlement(dbUser, eventRow.groupId);
    if (entitled) {
      return {
        amountCents: Number(eventRow.membersOnlyPriceCents),
        currency: 'usd',
        pricingBasis: 'members_only',
      };
    }
  }

  return {
    amountCents: Number(eventRow.priceCents || 0),
    currency: 'usd',
    pricingBasis: 'standard',
  };
}

/**
 * Computes the concrete cancellation deadlines for an event so emails can
 * say "cancel by <date>" instead of restating the abstract policy windows.
 */
export function buildRefundDeadlines(eventStartDatetime) {
  const eventStart = new Date(eventStartDatetime);
  if (Number.isNaN(eventStart.getTime())) return null;
  return {
    fullRefundUntil: new Date(eventStart.getTime() - 168 * 60 * 60 * 1000).toISOString(),
    halfRefundUntil: new Date(eventStart.getTime() - 72 * 60 * 60 * 1000).toISOString(),
  };
}

/**
 * Refund policy v2 (April 2026):
 *   7+ days out   → 100% cash refund, no credit needed
 *   3–7 days out  → 50% cash refund, OR 100% event credit in lieu of cash
 *   under 72 hrs  → no cash refund, 50% event credit auto-offered
 *
 * Event credits are valid 12 months, same-merchant only, no cash value.
 * The credit fields describe what MAY be issued; issuance is decided by the
 * cancellation flow (guest's compensation choice in the 3–7 day window).
 */
export function calculateRefundQuote(eventStartDatetime, paidAmountCents, now = new Date()) {
  const eventStart = new Date(eventStartDatetime);
  const hoursUntilEvent = (eventStart.getTime() - now.getTime()) / (60 * 60 * 1000);

  if (hoursUntilEvent >= 168) {
    return {
      amountCents: paidAmountCents,
      policyWindow: 'full_refund_7_plus_days',
      refundPercent: 100,
      creditPercent: 0,
      creditAmountCents: 0,
      reason: '7+ days before event',
    };
  }

  if (hoursUntilEvent >= 72) {
    return {
      amountCents: Math.floor(paidAmountCents * 0.5),
      policyWindow: 'half_refund_3_to_7_days',
      refundPercent: 50,
      creditPercent: 100,
      creditAmountCents: paidAmountCents,
      reason: '3-7 days before event',
    };
  }

  return {
    amountCents: 0,
    policyWindow: 'no_refund_under_72_hours',
    refundPercent: 0,
    creditPercent: 50,
    creditAmountCents: Math.floor(paidAmountCents * 0.5),
    reason: 'Less than 72 hours before event',
  };
}

export async function getConfirmedSeatCount({ database = defaultDb, eventId }) {
  const rows = await database
    .select({ attendees: eventRsvp.attendees })
    .from(eventRsvp)
    .where(
      and(
        eq(eventRsvp.eventId, eventId),
        sql`${eventRsvp.status}::text IN ('going', 'checked_in')`,
        isNull(eventRsvp.deletedAt),
      ),
    );
  return rows.reduce((sum, row) => sum + Number(row.attendees || 0), 0);
}

/**
 * Finds the guest's best active credit for this merchant that fully covers
 * the given total. v1 keeps redemption simple: a credit is only auto-applied
 * when it covers the entire ticket total (no partial Stripe charges yet).
 * Credits expiring soonest are preferred.
 */
export async function findApplicableEventCredit({
  database = defaultDb,
  merchantId,
  userId = null,
  guestEmail = null,
  minAmountCents,
}) {
  if (!userId && !guestEmail) return null;

  const ownerClauses = [];
  if (userId) ownerClauses.push(eq(eventCredit.userId, userId));
  if (guestEmail) ownerClauses.push(eq(eventCredit.guestEmail, guestEmail));

  const [credit] = await database
    .select()
    .from(eventCredit)
    .where(
      and(
        eq(eventCredit.merchantId, merchantId),
        eq(eventCredit.status, 'active'),
        sql`${eventCredit.expiresAt} > ${nowIso()}`,
        sql`${eventCredit.amountCents} >= ${minAmountCents}`,
        or(...ownerClauses),
      ),
    )
    .orderBy(asc(eventCredit.expiresAt))
    .limit(1);

  return credit || null;
}

/**
 * Consumes `applyCents` from a credit with optimistic concurrency (the
 * status+balance guard in the WHERE makes a double-spend lose the race and
 * return null). A fully-spent credit flips to 'redeemed'; a partially spent
 * one keeps the remainder active.
 */
export async function consumeEventCredit({
  database = defaultDb,
  credit,
  applyCents,
  orderId,
}) {
  const now = nowIso();
  const fullySpent = applyCents >= credit.amountCents;
  const [consumed] = await database
    .update(eventCredit)
    .set(
      fullySpent
        ? { status: 'redeemed', redeemedAt: now, redeemedEventOrderId: orderId, updatedAt: now }
        : {
            amountCents: credit.amountCents - applyCents,
            updatedAt: now,
            metadata: {
              ...(credit.metadata || {}),
              lastPartialRedemption: { orderId, applyCents, at: now },
            },
          },
    )
    .where(
      and(
        eq(eventCredit.id, credit.id),
        eq(eventCredit.status, 'active'),
        eq(eventCredit.amountCents, credit.amountCents),
      ),
    )
    .returning();
  return consumed || null;
}

export async function createPaidEventOrder({
  database = defaultDb,
  eventRow,
  dbUser = null,
  attendees,
  guestName = null,
  guestEmail = null,
  refundPolicyAcknowledgedAt,
  baseUrl,
  // null = guest hasn't been asked about spending an applicable event credit
  // yet; true = spend it; false = pay by card and keep the credit.
  useCredit = null,
}) {
  if (!paidEventPaymentsEnabled()) {
    const error = new Error('Paid event payments are not enabled');
    error.status = 503;
    error.code = 'PAID_EVENTS_DISABLED';
    throw error;
  }

  if (!stripe) {
    const error = new Error('Stripe is not configured');
    error.status = 503;
    error.code = 'STRIPE_NOT_CONFIGURED';
    throw error;
  }

  if (!refundPolicyAcknowledgedAt) {
    const error = new Error('Refund policy acknowledgment is required for paid events');
    error.status = 400;
    error.code = 'REFUND_POLICY_REQUIRED';
    throw error;
  }

  if (process.env.SKIP_PAID_EVENT_MERCHANT_READINESS !== 'true') {
    await assertMerchantPaidEventReady({ database, merchantId: eventRow.merchantId });
  }

  const quantity = Number(attendees || 1);
  const price = await resolveTicketPrice({ database, eventRow, dbUser });
  if (price.amountCents <= 0) {
    const error = new Error('This event does not require payment');
    error.status = 400;
    error.code = 'EVENT_NOT_PAID';
    throw error;
  }

  const amountCents = price.amountCents * quantity;
  const now = nowIso();
  const customerEmail = guestEmail || dbUser?.email || null;

  // Event-credit consent: if an active same-merchant credit covers the whole
  // total, the guest decides whether to spend it. useCredit === null means
  // the client hasn't asked them yet — return the decision request WITHOUT
  // creating an order, so the frontend can prompt and resubmit.
  //
  // Credits are only looked up for the signed-in account (by user id, or by
  // the account's own email for credits issued to a guest checkout). A typed
  // guest_email is never trusted: anonymous callers can neither spend nor
  // discover someone else's credit.
  const applicableCredit = dbUser?.id
    ? await findApplicableEventCredit({
        database,
        merchantId: eventRow.merchantId,
        userId: dbUser.id,
        guestEmail: dbUser.email || null,
        minAmountCents: amountCents,
      })
    : null;

  if (applicableCredit && useCredit === null) {
    return {
      requiresCreditDecision: true,
      credit: {
        amountCents: applicableCredit.amountCents,
        currency: applicableCredit.currency,
        expiresAt: applicableCredit.expiresAt,
      },
      ticketTotalCents: amountCents,
      currency: price.currency,
    };
  }

  const [order] = await database
    .insert(eventOrder)
    .values({
      eventId: eventRow.id,
      userId: dbUser?.id || null,
      groupId: eventRow.groupId,
      merchantId: eventRow.merchantId,
      quantity,
      guestName: guestName || null,
      guestEmail: customerEmail,
      emailConfirmationStatus: dbUser ? 'not_required' : 'confirmed',
      emailConfirmedAt: dbUser ? null : now,
      amountCents,
      currency: price.currency,
      pricingBasis: price.pricingBasis,
      status: 'pending_payment',
      refundPolicyVersion: EVENT_REFUND_POLICY_VERSION,
      refundPolicyAcknowledgedAt,
      metadata: {
        createdVia: 'event-rsvp-checkout-session',
        unitAmountCents: price.amountCents,
      },
    })
    .returning();

  // Redemption only happens after explicit consent (useCredit === true).
  if (applicableCredit && useCredit === true) {
    const consumed = await consumeEventCredit({
      database,
      credit: applicableCredit,
      applyCents: amountCents,
      orderId: order.id,
    });
    if (consumed) {
      await database
        .update(eventOrder)
        .set({
          pricingBasis: 'event_credit',
          metadata: {
            ...(order.metadata || {}),
            creditApplied: { creditId: applicableCredit.id, amountCents },
          },
          updatedAt: nowIso(),
        })
        .where(eq(eventOrder.id, order.id));

      const confirmedOrder = await finalizeConfirmedEventOrder({
        database,
        order: { ...order, pricingBasis: 'event_credit' },
        source: 'event_credit_redemption',
      });

      return {
        order: confirmedOrder,
        paidWithCredit: true,
        creditAppliedCents: amountCents,
        checkoutUrl: null,
        checkoutSessionId: null,
        amountCents,
        currency: price.currency,
      };
    }
    // Credit lost a concurrent race — fall through to the normal Stripe path.
  }

  try {
    const base = (baseUrl || serverBaseUrl()).replace(/\/$/, '');
    const eventPath = eventRow.slug ? `/e/${eventRow.slug}` : `/events/${eventRow.id}`;
    const successUrl = `${base}${eventPath}?checkout=success&session_id={CHECKOUT_SESSION_ID}`;
    const cancelUrl = `${base}${eventPath}?checkout=canceled`;

    const metadata = {
      payment_type: 'event_ticket',
      event_order_id: order.id,
      event_id: eventRow.id,
      restaurant_id: eventRow.merchantId,
      merchant_id: eventRow.merchantId,
      group_id: eventRow.groupId,
      user_id: dbUser?.id || '',
      guest_email: customerEmail || '',
      event_date: new Date(eventRow.startDatetime).toISOString(),
      refund_policy_version: EVENT_REFUND_POLICY_VERSION,
      refund_policy_acknowledged_at: refundPolicyAcknowledgedAt,
    };

    const session = await stripe.checkout.sessions.create({
      mode: 'payment',
      expires_at: Math.floor(Date.now() / 1000) + CHECKOUT_SESSION_TTL_MINUTES * 60,
      success_url: successUrl,
      cancel_url: cancelUrl,
      customer_email: customerEmail || undefined,
      line_items: [
        {
          quantity,
          price_data: {
            currency: price.currency,
            unit_amount: price.amountCents,
            product_data: {
              name: eventRow.name || 'Event Ticket',
              ...(eventRow.description ? { description: String(eventRow.description).slice(0, 500) } : {}),
            },
          },
        },
      ],
      metadata,
      payment_intent_data: {
        receipt_email: customerEmail || undefined,
        statement_descriptor_suffix: makeStatementDescriptorSuffix(eventRow),
        metadata,
      },
    });

    const [updatedOrder] = await database
      .update(eventOrder)
      .set({
        stripeCheckoutSessionId: session.id,
        stripePaymentIntentId: typeof session.payment_intent === 'string' ? session.payment_intent : null,
        stripeCustomerId: typeof session.customer === 'string' ? session.customer : null,
        updatedAt: nowIso(),
      })
      .where(eq(eventOrder.id, order.id))
      .returning();

    return {
      order: updatedOrder,
      checkoutUrl: session.url,
      checkoutSessionId: session.id,
      amountCents,
      currency: price.currency,
    };
  } catch (err) {
    await database
      .update(eventOrder)
      .set({
        status: 'payment_failed',
        metadata: {
          ...(order.metadata || {}),
          stripeCreateError: err.message,
        },
        updatedAt: nowIso(),
      })
      .where(eq(eventOrder.id, order.id));
    throw err;
  }
}

function makeStatementDescriptorSuffix(eventRow) {
  const merchantOrEvent = String(eventRow.name || 'EVENT')
    .replace(/[^A-Za-z0-9 ]/g, '')
    .trim()
    .slice(0, 13)
    .toUpperCase();
  return merchantOrEvent ? `${merchantOrEvent} EVENT`.slice(0, 22) : 'EVENT TICKET';
}

async function finalizeConfirmedEventOrder({
  database,
  order,
  paymentIntentId = null,
  latestChargeId = null,
  stripeCustomerId = null,
  source = 'unknown',
}) {
  if (order.status === 'paid' && order.rsvpId) {
    return order;
  }

  const [eventRow] = await database
    .select()
    .from(event)
    .where(eq(event.id, order.eventId))
    .limit(1);

  if (!eventRow) return order;

  const confirmedSeats = await getConfirmedSeatCount({ database, eventId: order.eventId });
  const remaining = eventRow.capacity > 0 ? eventRow.capacity - confirmedSeats : Infinity;

  if (remaining < order.quantity || eventRow.status !== 'published') {
    const [updated] = await database
      .update(eventOrder)
      .set({
        status: 'paid',
        stripePaymentIntentId: paymentIntentId || order.stripePaymentIntentId,
        stripeChargeId: latestChargeId || order.stripeChargeId,
        stripeCustomerId: stripeCustomerId || order.stripeCustomerId,
        metadata: {
          ...(order.metadata || {}),
          paidButUnconfirmedReason: eventRow.status !== 'published' ? 'event_not_published' : 'capacity_unavailable',
        },
        updatedAt: nowIso(),
      })
      .where(eq(eventOrder.id, order.id))
      .returning();
    return updated;
  }

  let rsvpId = order.rsvpId;
  let ticketCode = null;
  if (!rsvpId) {
    const [rsvp] = await database
      .insert(eventRsvp)
      .values({
        eventId: order.eventId,
        userId: order.userId,
        attendees: order.quantity,
        status: 'going',
        guestName: order.guestName,
        guestEmail: order.guestEmail,
        ticketCode: makeTicketCode(),
      })
      .returning();
    rsvpId = rsvp.id;
    ticketCode = rsvp.ticketCode;
  } else {
    const [existingRsvp] = await database
      .select({ ticketCode: eventRsvp.ticketCode })
      .from(eventRsvp)
      .where(eq(eventRsvp.id, rsvpId))
      .limit(1);
    ticketCode = existingRsvp?.ticketCode || makeTicketCode();
    await database
      .update(eventRsvp)
      .set({
        status: 'going',
        waitlistPosition: null,
        deletedAt: null,
        ticketCode,
        updatedAt: nowIso(),
      })
      .where(eq(eventRsvp.id, rsvpId));
  }

  // checkout.session.completed and payment_intent.succeeded both arrive for
  // every ticket (and Stripe may retry either). Only the delivery that links
  // the RSVP to a still-unlinked order wins; a loser removes its duplicate
  // RSVP and skips the confirmation email.
  const [updatedOrder] = await database
    .update(eventOrder)
    .set({
      rsvpId,
      status: 'paid',
      stripePaymentIntentId: paymentIntentId || order.stripePaymentIntentId,
      stripeChargeId: latestChargeId || order.stripeChargeId,
      stripeCustomerId: stripeCustomerId || order.stripeCustomerId,
      updatedAt: nowIso(),
    })
    .where(and(
      eq(eventOrder.id, order.id),
      order.rsvpId ? eq(eventOrder.rsvpId, order.rsvpId) : isNull(eventOrder.rsvpId),
    ))
    .returning();

  if (!updatedOrder) {
    if (!order.rsvpId) {
      await database.delete(eventRsvp).where(eq(eventRsvp.id, rsvpId));
    }
    const [current] = await database
      .select()
      .from(eventOrder)
      .where(eq(eventOrder.id, order.id))
      .limit(1);
    return current || order;
  }

  let guestCancellationToken = null;
  if (!order.userId && order.guestEmail) {
    const createdToken = await createGuestToken({
      database,
      eventId: order.eventId,
      eventOrderId: order.id,
      eventRsvpId: rsvpId,
      purpose: 'cancellation',
      expiresAt: new Date(eventRow.startDatetime).toISOString(),
      metadata: { createdVia: source },
    });
    guestCancellationToken = createdToken.rawToken;
  }

  await notifyEventRsvpConfirmed({
    database,
    order: updatedOrder,
    eventRow,
    cancellationToken: guestCancellationToken,
    ticketCode,
  });

  return updatedOrder;
}

export async function confirmPaidEventOrderFromPaymentIntent(paymentIntent, { database = defaultDb } = {}) {
  if (paymentIntent.metadata?.payment_type !== 'event_ticket') return null;

  const orderId = paymentIntent.metadata?.event_order_id;
  const [order] = await database
    .select()
    .from(eventOrder)
    .where(orderId ? eq(eventOrder.id, orderId) : eq(eventOrder.stripePaymentIntentId, paymentIntent.id))
    .limit(1);

  if (!order) {
    console.warn('🎟️  No event order found for payment intent:', paymentIntent.id);
    return null;
  }

  const latestCharge = typeof paymentIntent.latest_charge === 'string'
    ? paymentIntent.latest_charge
    : paymentIntent.latest_charge?.id || null;

  return finalizeConfirmedEventOrder({
    database,
    order,
    paymentIntentId: paymentIntent.id,
    latestChargeId: latestCharge,
    stripeCustomerId: typeof paymentIntent.customer === 'string' ? paymentIntent.customer : null,
    source: 'payment_intent.succeeded',
  });
}

export async function confirmPaidEventOrderFromCheckoutSession(session, { database = defaultDb } = {}) {
  if (session?.metadata?.payment_type !== 'event_ticket') return null;
  // Only confirm once money has moved. Delayed payment methods complete the
  // session as 'unpaid' and send checkout.session.async_payment_succeeded later.
  if (session.payment_status !== 'paid' && session.payment_status !== 'no_payment_required') {
    return null;
  }

  const orderId = session.metadata?.event_order_id;
  const [order] = await database
    .select()
    .from(eventOrder)
    .where(orderId ? eq(eventOrder.id, orderId) : eq(eventOrder.stripeCheckoutSessionId, session.id))
    .limit(1);

  if (!order) {
    console.warn('🎟️  No event order found for checkout session:', session.id);
    return null;
  }

  const paymentIntentId = typeof session.payment_intent === 'string'
    ? session.payment_intent
    : session.payment_intent?.id || null;
  const stripeCustomerId = typeof session.customer === 'string'
    ? session.customer
    : session.customer?.id || null;

  if (!order.stripeCheckoutSessionId) {
    await database
      .update(eventOrder)
      .set({ stripeCheckoutSessionId: session.id, updatedAt: nowIso() })
      .where(eq(eventOrder.id, order.id));
    order.stripeCheckoutSessionId = session.id;
  }

  return finalizeConfirmedEventOrder({
    database,
    order,
    paymentIntentId,
    stripeCustomerId,
    source: 'checkout.session.completed',
  });
}

export async function markPaidEventOrderFromSessionExpired(session, { database = defaultDb } = {}) {
  if (session?.metadata?.payment_type !== 'event_ticket') return null;

  const orderId = session.metadata?.event_order_id;
  const [order] = await database
    .select()
    .from(eventOrder)
    .where(orderId ? eq(eventOrder.id, orderId) : eq(eventOrder.stripeCheckoutSessionId, session.id))
    .limit(1);

  if (!order) return null;
  if (order.status === 'paid' || order.status === 'refunded' || order.status === 'partially_refunded') {
    return order;
  }

  const [updated] = await database
    .update(eventOrder)
    .set({
      status: 'payment_failed',
      metadata: {
        ...(order.metadata || {}),
        checkoutSessionExpiredAt: nowIso(),
      },
      updatedAt: nowIso(),
    })
    .where(eq(eventOrder.id, order.id))
    .returning();

  return updated || null;
}

// Build the calendar block for the n8n webhook payload. The .ics body is
// emitted inline as base64 so the workflow can attach it directly without
// needing to call back into our API (which removes the need for a public
// URL during local dev and for the HMAC download token altogether).
/** Merchant display name for ICS ORGANIZER + email copy. */
export async function getMerchantName({ database = defaultDb, merchantId }) {
  if (!merchantId) return null;
  const [row] = await database
    .select({ name: merchant.name })
    .from(merchant)
    .where(eq(merchant.id, merchantId))
    .limit(1);
  return row?.name || null;
}

function buildCalendarPayload({ eventRow, rsvp, order = null, method, organizerName = null }) {
  if (!rsvp?.id) return null;
  const base = serverBaseUrl().replace(/\/$/, '');
  const eventUrl = eventRow.slug ? `${base}/e/${eventRow.slug}` : `${base}/events/${eventRow.id}`;
  const filename = `vivaspot-${eventRow.slug || eventRow.id}.ics`;
  let icsBase64 = null;
  try {
    const icsBody = buildEventIcs({ event: eventRow, rsvp, order, method, eventUrl, organizerName });
    icsBase64 = Buffer.from(icsBody, 'utf8').toString('base64');
  } catch (err) {
    console.warn('🗓️  Failed to build .ics body for webhook payload:', err.message);
    return null;
  }
  return {
    method,
    uid: buildEventIcsUid({ eventId: eventRow.id, rsvpId: rsvp.id }),
    filename,
    icsBase64,
  };
}

async function notifyEventRsvpConfirmed({ database = defaultDb, order, eventRow, cancellationToken = null, ticketCode = null }) {
  const recipientEmail = order.guestEmail;
  if (!recipientEmail) return;

  const cancellationUrl = cancellationToken
    ? `${serverBaseUrl()}/events/${eventRow.id}/cancel?token=${encodeURIComponent(cancellationToken)}`
    : null;

  const merchantName = await getMerchantName({ database, merchantId: eventRow.merchantId });

  const calendar = buildCalendarPayload({
    eventRow,
    rsvp: order.rsvpId
      ? { id: order.rsvpId, guestName: order.guestName, guestEmail: order.guestEmail }
      : null,
    order,
    method: 'REQUEST',
    organizerName: merchantName,
  });

  const ticket = ticketCode
    ? {
        code: ticketCode,
        checkinUrl: buildCheckinUrl(eventRow.id, ticketCode),
        qrPngUrl: buildTicketQrPngUrl(ticketCode),
      }
    : null;

  await sendNotificationWebhook({
    template: 'event_rsvp_confirmation',
    eventType: 'event.rsvp_confirmed',
    entityType: 'event_order',
    entityId: order.id,
    recipient: {
      email: recipientEmail,
      name: order.guestName || null,
      userId: order.userId || null,
    },
    data: {
      event: {
        id: eventRow.id,
        slug: eventRow.slug,
        name: eventRow.name,
        startDatetime: eventRow.startDatetime,
        endDatetime: eventRow.endDatetime,
        location: eventRow.location,
      },
      order: {
        id: order.id,
        rsvpId: order.rsvpId,
        quantity: order.quantity,
        amountCents: order.amountCents,
        currency: order.currency,
        pricingBasis: order.pricingBasis,
      },
      eventUrl: eventRow.slug ? `${serverBaseUrl()}/e/${eventRow.slug}` : `${serverBaseUrl()}/events/${eventRow.id}`,
      cancellationUrl,
      refundPolicyVersion: order.refundPolicyVersion,
      refundDeadlines: buildRefundDeadlines(eventRow.startDatetime),
      merchantName,
      ticket,
      calendar,
    },
    metadata: {
      channel: 'email',
      source: 'eventPaymentService.confirmPaidEventOrderFromPaymentIntent',
    },
  });
}

async function notifyEventRsvpCancelled({ database = defaultDb, order, eventRow, refund = null, refundQuote = null, credit = null, rsvp = null }) {
  const recipientEmail = order?.guestEmail || rsvp?.guestEmail;
  if (!recipientEmail) return;

  const merchantName = await getMerchantName({ database, merchantId: eventRow.merchantId });

  const rsvpForCalendar = rsvp
    ? rsvp
    : order?.rsvpId
      ? { id: order.rsvpId, guestName: order.guestName, guestEmail: order.guestEmail }
      : null;
  const calendar = buildCalendarPayload({
    eventRow,
    rsvp: rsvpForCalendar,
    order,
    method: 'CANCEL',
    organizerName: merchantName,
  });

  await sendNotificationWebhook({
    template: 'event_rsvp_cancelled',
    eventType: 'event.rsvp_cancelled',
    entityType: order ? 'event_order' : 'event_rsvp',
    entityId: order?.id || rsvp?.id,
    recipient: {
      email: recipientEmail,
      name: order?.guestName || rsvp?.guestName || null,
      userId: order?.userId || rsvp?.userId || null,
    },
    data: {
      event: {
        id: eventRow.id,
        slug: eventRow.slug,
        name: eventRow.name,
        startDatetime: eventRow.startDatetime,
        location: eventRow.location,
      },
      order: order ? {
        id: order.id,
        rsvpId: order.rsvpId,
        quantity: order.quantity,
        amountCents: order.amountCents,
        refundedAmountCents: Number(order.refundedAmountCents || 0) + Number(refund?.amountCents || 0),
        currency: order.currency,
      } : null,
      refund: refund ? {
        id: refund.id,
        amountCents: refund.amountCents,
        status: refund.status,
        policyWindow: refund.policyWindow,
      } : null,
      credit: credit ? {
        id: credit.id,
        amountCents: credit.amountCents,
        currency: credit.currency,
        expiresAt: credit.expiresAt,
        merchantId: credit.merchantId,
      } : null,
      refundQuote,
      calendar,
    },
    metadata: {
      channel: 'email',
      source: 'eventPaymentService.cancelRsvpWithRefund',
    },
  });
}

export async function markPaidEventOrderPaymentFailed(paymentIntent, { database = defaultDb } = {}) {
  if (paymentIntent.metadata?.payment_type !== 'event_ticket') return null;

  const orderId = paymentIntent.metadata?.event_order_id;
  const [updated] = await database
    .update(eventOrder)
    .set({
      status: 'payment_failed',
      updatedAt: nowIso(),
      metadata: {
        paymentIntentStatus: paymentIntent.status,
        lastPaymentError: paymentIntent.last_payment_error?.message || null,
      },
    })
    .where(orderId ? eq(eventOrder.id, orderId) : eq(eventOrder.stripePaymentIntentId, paymentIntent.id))
    .returning();

  return updated || null;
}

export async function createEventRefundForOrder({
  database = defaultDb,
  order,
  eventRow,
  amountCents,
  policyWindow,
  reason,
  requestedByUserId = null,
  requestedByRole = null,
  metadata = null,
}) {
  if (amountCents <= 0) {
    const [refundRow] = await database
      .insert(eventRefund)
      .values({
        eventOrderId: order.id,
        eventRsvpId: order.rsvpId,
        eventId: order.eventId,
        amountCents: 0,
        currency: order.currency,
        reason,
        policyWindow,
        refundPolicyVersion: order.refundPolicyVersion || EVENT_REFUND_POLICY_VERSION,
        status: 'declined',
        requestedByUserId,
        requestedByRole,
        metadata,
        processedAt: nowIso(),
      })
      .returning();
    return refundRow;
  }

  // Record the refund before asking Stripe for it. If the Stripe call fails
  // (outage, network error, misconfiguration) the row stays 'pending' with no
  // stripeRefundId and the daily cron retries it (retryPendingEventRefunds),
  // so a cancellation that has already been committed is never left unpaid.
  const [pendingRow] = await database
    .insert(eventRefund)
    .values({
      eventOrderId: order.id,
      eventRsvpId: order.rsvpId,
      eventId: order.eventId,
      amountCents,
      currency: order.currency,
      reason,
      policyWindow,
      refundPolicyVersion: order.refundPolicyVersion || EVENT_REFUND_POLICY_VERSION,
      status: 'pending',
      requestedByUserId,
      requestedByRole,
      metadata,
    })
    .returning();

  // Same order + same already-refunded amount → same key, so a duplicate
  // request (double click, concurrent cancel, retry) can never refund twice.
  const idempotencyKey = `event-order-refund:${order.id}:${Number(order.refundedAmountCents || 0)}`;
  try {
    const stripeRefund = await requestStripeRefund({ order, refundRow: pendingRow, idempotencyKey });
    return await applyStripeRefundResult({ database, refundRow: pendingRow, order, stripeRefund });
  } catch (err) {
    console.error('💳  Stripe refund request failed; queued for retry:', {
      eventOrderId: order.id,
      eventRefundId: pendingRow.id,
      error: err?.message,
    });
    const [queuedRow] = await database
      .update(eventRefund)
      .set({
        failureReason: `Refund request failed, will retry: ${String(err?.message || err).slice(0, 500)}`,
        updatedAt: nowIso(),
      })
      .where(eq(eventRefund.id, pendingRow.id))
      .returning();
    return queuedRow || pendingRow;
  }
}

async function requestStripeRefund({ order, refundRow, idempotencyKey }) {
  if (!stripe) {
    const error = new Error('Stripe is not configured');
    error.status = 503;
    throw error;
  }

  const refundArgs = {
    amount: refundRow.amountCents,
    reason: 'requested_by_customer',
    metadata: {
      payment_type: 'event_ticket',
      event_order_id: order.id,
      event_refund_id: refundRow.id,
      event_id: order.eventId,
      refund_policy_version: refundRow.refundPolicyVersion,
      policy_window: refundRow.policyWindow,
    },
  };
  if (order.stripeChargeId) refundArgs.charge = order.stripeChargeId;
  else refundArgs.payment_intent = order.stripePaymentIntentId;

  return stripe.refunds.create(refundArgs, { idempotencyKey });
}

async function applyStripeRefundResult({ database, refundRow, order, stripeRefund }) {
  const refundStatus = stripeRefund.status === 'succeeded'
    ? 'succeeded'
    : stripeRefund.status === 'failed' || stripeRefund.status === 'canceled'
      ? 'failed'
      : 'pending';
  const [updatedRow] = await database
    .update(eventRefund)
    .set({
      status: refundStatus,
      stripeRefundId: stripeRefund.id,
      stripeChargeId: stripeRefund.charge || order.stripeChargeId || null,
      failureReason: stripeRefund.failure_reason || null,
      processedAt: nowIso(),
      updatedAt: nowIso(),
    })
    .where(eq(eventRefund.id, refundRow.id))
    .returning();

  if (refundStatus === 'succeeded') {
    const refundedTotal = Number(order.refundedAmountCents || 0) + refundRow.amountCents;
    await database
      .update(eventOrder)
      .set({
        refundedAmountCents: refundedTotal,
        status: refundedTotal >= order.amountCents ? 'refunded' : 'partially_refunded',
        cancelledAt: order.cancelledAt || nowIso(),
        updatedAt: nowIso(),
      })
      .where(eq(eventOrder.id, order.id));
  }

  return updatedRow || refundRow;
}

export const EVENT_REFUND_MAX_RETRY_ATTEMPTS = 5;

/**
 * Retries refunds whose Stripe request never went through (status 'pending',
 * no stripeRefundId). Run from the daily cron. Before re-requesting, it looks
 * for a Stripe refund already tagged with this row's id, so a request that
 * succeeded at Stripe but whose response was lost is never refunded twice.
 */
export async function retryPendingEventRefunds({ database = defaultDb, olderThanMinutes = 10, now = new Date() } = {}) {
  const cutoff = new Date(now.getTime() - olderThanMinutes * 60 * 1000).toISOString();
  const rows = await database
    .select()
    .from(eventRefund)
    .where(and(
      eq(eventRefund.status, 'pending'),
      isNull(eventRefund.stripeRefundId),
      sql`${eventRefund.amountCents} > 0`,
      sql`${eventRefund.updatedAt} < ${cutoff}`,
    ));

  const summary = { processed: rows.length, succeeded: 0, pending: 0, failed: 0, errors: 0 };
  for (const row of rows) {
    // Claim the row so overlapping cron runs don't both retry it.
    const [claimed] = await database
      .update(eventRefund)
      .set({ updatedAt: nowIso() })
      .where(and(
        eq(eventRefund.id, row.id),
        eq(eventRefund.status, 'pending'),
        isNull(eventRefund.stripeRefundId),
        eq(eventRefund.updatedAt, row.updatedAt),
      ))
      .returning();
    if (!claimed) continue;

    const attempts = Number(row.metadata?.retryAttempts || 0) + 1;
    try {
      const [order] = await database
        .select()
        .from(eventOrder)
        .where(eq(eventOrder.id, row.eventOrderId))
        .limit(1);
      if (!order) throw new Error('Event order not found');
      if (!stripe) throw new Error('Stripe is not configured');

      const listArgs = order.stripeChargeId
        ? { charge: order.stripeChargeId, limit: 100 }
        : { payment_intent: order.stripePaymentIntentId, limit: 100 };
      const existing = await stripe.refunds.list(listArgs);
      let stripeRefund = (existing?.data || []).find((r) => r?.metadata?.event_refund_id === row.id
        && r.status !== 'failed' && r.status !== 'canceled');
      if (!stripeRefund) {
        stripeRefund = await requestStripeRefund({
          order,
          refundRow: row,
          idempotencyKey: `event-refund-retry:${row.id}:${attempts}`,
        });
      }
      const updated = await applyStripeRefundResult({ database, refundRow: row, order, stripeRefund });
      summary[updated.status === 'succeeded' ? 'succeeded' : updated.status === 'failed' ? 'failed' : 'pending'] += 1;
    } catch (err) {
      const giveUp = attempts >= EVENT_REFUND_MAX_RETRY_ATTEMPTS;
      console.error(`💳  Refund retry ${attempts} failed for event_refund ${row.id}${giveUp ? ' — giving up, needs manual refund' : ''}:`, err?.message);
      await database
        .update(eventRefund)
        .set({
          status: giveUp ? 'failed' : 'pending',
          failureReason: `${giveUp ? 'Refund retries exhausted' : 'Refund retry failed'}: ${String(err?.message || err).slice(0, 500)}`,
          metadata: { ...(row.metadata || {}), retryAttempts: attempts },
          updatedAt: nowIso(),
        })
        .where(eq(eventRefund.id, row.id));
      summary.errors += 1;
      if (giveUp) summary.failed += 1;
    }
  }
  return summary;
}

export const EVENT_CREDIT_VALIDITY_MONTHS = 12;

/**
 * Issues an event credit in lieu of (or in addition to) a cash refund.
 * Credits are same-merchant only, valid 12 months, no cash value.
 * Idempotent per source order via the unique constraint — a double-cancel
 * can never mint two credits for the same order.
 */
export async function issueEventCreditForOrder({
  database = defaultDb,
  order,
  policyWindow,
  amountCents,
  metadata = null,
}) {
  if (!order || amountCents <= 0) return null;

  const expires = new Date();
  expires.setMonth(expires.getMonth() + EVENT_CREDIT_VALIDITY_MONTHS);

  const [creditRow] = await database
    .insert(eventCredit)
    .values({
      userId: order.userId || null,
      guestEmail: order.guestEmail || null,
      merchantId: order.merchantId,
      groupId: order.groupId || null,
      sourceEventOrderId: order.id,
      sourceEventId: order.eventId || null,
      amountCents,
      currency: order.currency || 'usd',
      status: 'active',
      policyWindow,
      refundPolicyVersion: order.refundPolicyVersion || EVENT_REFUND_POLICY_VERSION,
      expiresAt: expires.toISOString(),
      metadata,
    })
    .onConflictDoNothing({ target: eventCredit.sourceEventOrderId })
    .returning();

  return creditRow || null;
}

export async function cancelRsvpWithRefund({
  database = defaultDb,
  rsvp,
  eventRow,
  order = null,
  requestedByUserId = null,
  requestedByRole = 'customer',
  reason = 'customer_cancelled',
  compensation = 'cash',
}) {
  const wasConfirmed = rsvp.status === 'going' || rsvp.status === 'checked_in';
  const now = nowIso();
  // Conditional claim: only one concurrent cancel can flip a live RSVP, so
  // only one of them goes on to refund / issue a credit.
  const [claimedRsvp] = await database
    .update(eventRsvp)
    .set({ status: 'cancelled', deletedAt: now, updatedAt: now })
    .where(and(eq(eventRsvp.id, rsvp.id), isNull(eventRsvp.deletedAt)))
    .returning();
  if (!claimedRsvp) {
    const error = new Error('This RSVP has already been cancelled');
    error.status = 409;
    error.code = 'RSVP_ALREADY_CANCELLED';
    throw error;
  }

  let refund = null;
  let refundQuote = null;
  let credit = null;

  if (order && order.status === 'paid') {
    refundQuote = reason === 'event_cancelled'
      ? {
          amountCents: order.amountCents - Number(order.refundedAmountCents || 0),
          policyWindow: 'merchant_event_cancelled_full_refund',
          refundPercent: 100,
          creditPercent: 0,
          creditAmountCents: 0,
          reason: 'Event cancelled by merchant',
        }
      : calculateRefundQuote(
          eventRow.startDatetime,
          order.amountCents - Number(order.refundedAmountCents || 0),
        );

    // The guest may swap the 50% cash refund for a 100% event credit in the
    // 3-7 day window. Inside 72 hours the 50% credit is issued automatically.
    const creditInsteadOfCash = compensation === 'credit'
      && refundQuote.refundPercent === 50
      && refundQuote.creditPercent === 100;
    const cashRefundCents = creditInsteadOfCash ? 0 : refundQuote.amountCents;
    const creditCents = creditInsteadOfCash || refundQuote.refundPercent === 0
      ? (refundQuote.creditAmountCents || 0)
      : 0;

    const [claimedOrder] = await database
      .update(eventOrder)
      .set({
        status: cashRefundCents > 0 ? order.status : 'cancelled',
        cancellationReason: reason,
        cancellationRequestedAt: now,
        cancelledAt: now,
        updatedAt: now,
      })
      .where(and(eq(eventOrder.id, order.id), eq(eventOrder.status, 'paid'), isNull(eventOrder.cancelledAt)))
      .returning();
    if (!claimedOrder) {
      const error = new Error('This order has already been cancelled');
      error.status = 409;
      error.code = 'ORDER_ALREADY_CANCELLED';
      throw error;
    }

    refund = await createEventRefundForOrder({
      database,
      order: { ...order, cancelledAt: now },
      eventRow,
      amountCents: cashRefundCents,
      policyWindow: refundQuote.policyWindow,
      reason,
      requestedByUserId,
      requestedByRole,
      metadata: {
        refundReason: refundQuote.reason,
        ...(creditInsteadOfCash ? { compensationChoice: 'credit' } : {}),
      },
    });

    credit = await issueEventCreditForOrder({
      database,
      order,
      policyWindow: refundQuote.policyWindow,
      amountCents: creditCents,
      metadata: { source: 'rsvp_cancellation', refundReason: refundQuote.reason },
    });
  } else if (order) {
    await database
      .update(eventOrder)
      .set({
        status: 'cancelled',
        cancellationReason: reason,
        cancellationRequestedAt: now,
        cancelledAt: now,
        updatedAt: now,
      })
      .where(eq(eventOrder.id, order.id));
  }

  if (wasConfirmed && reason !== 'event_cancelled') {
    await promoteFirstWaitlistedRsvp({ database, eventId: rsvp.eventId });
  }

  await notifyEventRsvpCancelled({
    database,
    order,
    eventRow,
    refund,
    refundQuote,
    credit,
    rsvp,
  });

  return {
    cancelled: true,
    refund,
    refundQuote,
    credit,
  };
}

export async function promoteFirstWaitlistedRsvp({ database = defaultDb, eventId }) {
  const [earliest] = await database
    .select()
    .from(eventRsvp)
    .where(and(eq(eventRsvp.eventId, eventId), eq(eventRsvp.status, 'waitlist'), isNull(eventRsvp.deletedAt)))
    .orderBy(asc(eventRsvp.waitlistPosition))
    .limit(1);

  if (!earliest) return null;

  const [updated] = await database
    .update(eventRsvp)
    .set({ status: 'going', waitlistPosition: null, updatedAt: nowIso() })
    .where(eq(eventRsvp.id, earliest.id))
    .returning();

  return updated;
}

export async function findEventOrderForRsvp({ database = defaultDb, rsvpId }) {
  const [order] = await database
    .select()
    .from(eventOrder)
    .where(eq(eventOrder.rsvpId, rsvpId))
    .limit(1);
  return order || null;
}

export async function findEventOrderByPaymentIntent({ database = defaultDb, paymentIntentId }) {
  const [order] = await database
    .select()
    .from(eventOrder)
    .where(eq(eventOrder.stripePaymentIntentId, paymentIntentId))
    .limit(1);
  return order || null;
}

export async function applyChargeRefundToEventOrder({ database = defaultDb, charge }) {
  if (!charge?.payment_intent) return null;
  const order = await findEventOrderByPaymentIntent({
    database,
    paymentIntentId: charge.payment_intent,
  });
  if (!order) return null;

  const refundedAmount = Number(charge.amount_refunded || 0);
  const status = refundedAmount >= order.amountCents ? 'refunded' : 'partially_refunded';
  const [updated] = await database
    .update(eventOrder)
    .set({
      refundedAmountCents: refundedAmount,
      status,
      stripeChargeId: charge.id,
      updatedAt: nowIso(),
    })
    .where(eq(eventOrder.id, order.id))
    .returning();

  return updated;
}
