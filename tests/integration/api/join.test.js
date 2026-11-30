// Public merchant onboarding (/join): an existing account's sign-in state is
// never changed by this unauthenticated form.
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import express from 'express';
import request from 'supertest';
import { eq } from 'drizzle-orm';
import { getTestDb, closeTestDb, resetTestDb, seedHelpers } from '../../helpers/db.js';
import * as schema from '../../../server/src/schema.js';

const HOOK_TIMEOUT_MS = 60000;
const TEST_TIMEOUT_MS = 30000;

vi.mock('../../../server/src/db.js', async () => {
  const { getTestDb } = await import('../../helpers/db.js');
  const db = await getTestDb();
  return { db, pool: { query: vi.fn() } };
});

const cognitoSend = vi.fn();
vi.mock('@aws-sdk/client-cognito-identity-provider', () => {
  const command = (name) => class { constructor(input) { this.name = name; this.input = input; } };
  return {
    CognitoIdentityProviderClient: class { send(cmd) { return cognitoSend(cmd); } },
    AdminCreateUserCommand: command('AdminCreateUser'),
    AdminGetUserCommand: command('AdminGetUser'),
    AdminConfirmSignUpCommand: command('AdminConfirmSignUp'),
    AdminUpdateUserAttributesCommand: command('AdminUpdateUserAttributes'),
  };
});

function form(groupId, overrides = {}) {
  return {
    restaurant_name: 'Test Bistro',
    group_id: groupId,
    contact_name: 'Pat Owner',
    email: 'owner@example.com',
    coupon_type: 'percent',
    discount_value: '10',
    title: '10% off dinner',
    description: 'Ten percent off any dinner entree.',
    valid_from: '2026-12-01',
    expires_at: '2027-12-01',
    ...overrides,
  };
}

describe('POST /api/v1/join', () => {
  let db;
  let app;
  let ipCounter = 0;

  beforeAll(async () => {
    process.env.COGNITO_USER_POOL_ID = process.env.COGNITO_USER_POOL_ID || 'us-east-1_testpool';
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true }));
    db = await getTestDb();
    const joinRouter = (await import('../../../server/src/routes/join.js')).default;
    app = express();
    app.use(express.json());
    app.use('/api/v1/join', joinRouter);
  }, HOOK_TIMEOUT_MS);

  afterAll(async () => {
    await closeTestDb();
  }, HOOK_TIMEOUT_MS);

  beforeEach(async () => {
    cognitoSend.mockReset();
    await resetTestDb();
  }, HOOK_TIMEOUT_MS);

  const post = (body) => request(app)
    .post('/api/v1/join')
    .set('X-Real-IP', `10.0.0.${(ipCounter += 1)}`)
    .send(body);

  it('does not confirm or verify an existing unconfirmed account', async () => {
    const group = await seedHelpers.createFoodieGroup(db);
    cognitoSend.mockImplementation(async (cmd) => {
      if (cmd.name === 'AdminCreateUser') {
        const err = new Error('exists');
        err.name = 'UsernameExistsException';
        throw err;
      }
      if (cmd.name === 'AdminGetUser') {
        return {
          UserStatus: 'UNCONFIRMED',
          UserAttributes: [{ Name: 'sub', Value: 'existing-sub' }, { Name: 'email_verified', Value: 'false' }],
        };
      }
      throw new Error(`unexpected Cognito call ${cmd.name}`);
    });

    const res = await post(form(group.id));
    expect(res.status).toBe(201);
    expect(res.body.invited).toBe(false);
    const names = cognitoSend.mock.calls.map(([cmd]) => cmd.name);
    expect(names).toEqual(['AdminCreateUser', 'AdminGetUser']);

    const submissions = await db.select().from(schema.couponSubmission).where(eq(schema.couponSubmission.groupId, group.id));
    expect(submissions).toHaveLength(1);
    expect(submissions[0].state).toBe('pending');
  }, TEST_TIMEOUT_MS);

  it('invites a new account and queues the deal for approval', async () => {
    const group = await seedHelpers.createFoodieGroup(db);
    cognitoSend.mockResolvedValue({ User: { Attributes: [{ Name: 'sub', Value: 'new-sub' }] } });

    const res = await post(form(group.id, { email: 'new@example.com' }));
    expect(res.status).toBe(201);
    expect(res.body.invited).toBe(true);
    const [row] = await db.select().from(schema.user).where(eq(schema.user.cognitoSub, 'new-sub'));
    expect(row.email).toBe('new@example.com');
  }, TEST_TIMEOUT_MS);
});
