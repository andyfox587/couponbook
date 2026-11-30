import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import express from 'express';
import request from 'supertest';
import crypto from 'node:crypto';
import jwt from 'jsonwebtoken';
import { eq } from 'drizzle-orm';
import { getTestDb, closeTestDb, resetTestDb, seedHelpers } from '../../helpers/db.js';
import * as schema from '../../../drizzle/schema';

const HOOK_TIMEOUT_MS = 60000;
const TEST_TIMEOUT_MS = 30000;

const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const PUBLIC_PEM = publicKey.export({ type: 'spki', format: 'pem' });
const REGION = 'us-east-1';
const POOL_ID = 'us-east-1_SYNCTEST';
const CLIENT_ID = 'sync-test-client';
const ISSUER = `https://cognito-idp.${REGION}.amazonaws.com/${POOL_ID}`;

vi.mock('../../../server/src/db.js', async () => {
  const { getTestDb } = await import('../../helpers/db.js');
  const db = await getTestDb();
  return { db, pool: { query: vi.fn() } };
});

vi.mock('jwks-rsa', () => ({
  default: () => ({
    getSigningKey: (kid, cb) => cb(null, { getPublicKey: () => PUBLIC_PEM }),
  }),
}));

function idToken(claims) {
  return jwt.sign(
    { token_use: 'id', email_verified: true, ...claims },
    privateKey,
    { algorithm: 'RS256', keyid: 'kid-1', issuer: ISSUER, audience: CLIENT_ID, expiresIn: '5m' },
  );
}

describe('POST /api/v1/users/sync – linking by email', () => {
  let db;
  let app;

  beforeAll(async () => {
    process.env.AWS_REGION = REGION;
    process.env.COGNITO_USER_POOL_ID = POOL_ID;
    process.env.COGNITO_CLIENT_ID = CLIENT_ID;
    db = await getTestDb();
    const usersRouter = (await import('../../../server/src/routes/users.js')).default;
    app = express();
    app.use(express.json());
    app.use('/api/v1/users', usersRouter);
  }, HOOK_TIMEOUT_MS);

  afterAll(async () => {
    await closeTestDb();
  }, HOOK_TIMEOUT_MS);

  beforeEach(async () => {
    await resetTestDb();
  }, HOOK_TIMEOUT_MS);

  it('refuses to link an existing account when email_verified is not true', async () => {
    const existing = await seedHelpers.createUser(db, { cognitoSub: 'original-sub', email: 'owner@example.com' });

    const res = await request(app)
      .post('/api/v1/users/sync')
      .set('Authorization', `Bearer ${idToken({ sub: 'attacker-sub', email: 'owner@example.com', email_verified: false })}`);

    expect(res.status).toBe(403);
    expect(res.body.code).toBe('EMAIL_NOT_VERIFIED');
    const [row] = await db.select().from(schema.user).where(eq(schema.user.id, existing.id));
    expect(row.cognitoSub).toBe('original-sub');
  }, TEST_TIMEOUT_MS);

  it('links an existing account when the email is verified', async () => {
    const existing = await seedHelpers.createUser(db, { cognitoSub: 'old-sub', email: 'owner@example.com' });

    const res = await request(app)
      .post('/api/v1/users/sync')
      .set('Authorization', `Bearer ${idToken({ sub: 'new-sub', email: 'owner@example.com' })}`);

    expect(res.status).toBeLessThan(300);
    const [row] = await db.select().from(schema.user).where(eq(schema.user.id, existing.id));
    expect(row.cognitoSub).toBe('new-sub');
  }, TEST_TIMEOUT_MS);

  it('rejects ID tokens issued to another app client', async () => {
    const token = jwt.sign(
      { token_use: 'id', email_verified: true, sub: 's', email: 'x@example.com' },
      privateKey,
      { algorithm: 'RS256', keyid: 'kid-1', issuer: ISSUER, audience: 'other-client', expiresIn: '5m' },
    );

    const res = await request(app)
      .post('/api/v1/users/sync')
      .set('Authorization', `Bearer ${token}`);

    expect(res.status).toBeGreaterThanOrEqual(400);
    const rows = await db.select().from(schema.user).where(eq(schema.user.email, 'x@example.com'));
    expect(rows).toHaveLength(0);
  }, TEST_TIMEOUT_MS);
});
