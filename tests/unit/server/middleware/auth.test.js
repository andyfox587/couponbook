// Auth middleware unit tests
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import auth, { checkCognitoClaims } from '../../../../server/src/middleware/auth.js';
import { createMockRequest, createMockResponse, createMockNext } from '../../../helpers/mocks.js';
import axios from 'axios';
import jwt from 'jsonwebtoken';

// Mock axios
vi.mock('axios');

// Mock jwk-to-pem
vi.mock('jwk-to-pem', () => ({
  default: vi.fn((jwk) => `pem-${jwk.kid}`),
}));

describe('Auth Middleware', () => {
  let req, res, next;

  beforeEach(() => {
    req = createMockRequest();
    res = createMockResponse();
    next = createMockNext();

    // Reset mocks
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('Token extraction', () => {
    it('should reject request without authorization header', async () => {
      req.headers.authorization = null;
      const middleware = auth();

      await middleware(req, res, next);

      expect(res.status).toHaveBeenCalledWith(401);
      expect(res.json).toHaveBeenCalledWith({ message: 'Token required' });
      expect(next).not.toHaveBeenCalled();
    });

    it('should reject request with empty authorization header', async () => {
      req.headers.authorization = '';
      const middleware = auth();

      await middleware(req, res, next);

      expect(res.status).toHaveBeenCalledWith(401);
      expect(res.json).toHaveBeenCalledWith({ message: 'Token required' });
      expect(next).not.toHaveBeenCalled();
    });

    it('should extract token from Bearer authorization header', async () => {
      const mockToken = 'valid-token-123';
      req.headers.authorization = `Bearer ${mockToken}`;

      // Mock JWKS response
      axios.get.mockResolvedValue({
        data: {
          keys: [
            {
              kid: 'test-kid',
              kty: 'RSA',
              use: 'sig',
              alg: 'RS256',
              n: 'test-n',
              e: 'AQAB',
            },
          ],
        },
      });

      // Mock jwt.decode to return a valid header
      vi.spyOn(jwt, 'decode').mockReturnValue({
        header: { kid: 'test-kid' },
        payload: { sub: 'test-sub' },
      });

      // Mock jwt.verify to succeed
      vi.spyOn(jwt, 'verify').mockImplementation((token, pem, options, callback) => {
        callback(null, { sub: 'test-sub', token_use: 'access', client_id: 'test-client' });
      });

      // Mock environment variables
      process.env.COGNITO_USER_POOL_ID = 'us-east-1_TEST';
      process.env.AWS_REGION = 'us-east-1';

      const middleware = auth();
      await middleware(req, res, next);

      // Should call next() on success
      expect(next).toHaveBeenCalled();
      expect(req.user).toBeDefined();
    });
  });

  describe('Token validation', () => {
    it('should reject malformed token', async () => {
      req.headers.authorization = 'Bearer invalid-token';

      vi.spyOn(jwt, 'decode').mockReturnValue(null);

      const middleware = auth();
      await middleware(req, res, next);

      expect(res.status).toHaveBeenCalledWith(401);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({ message: expect.stringContaining('malformed') })
      );
      expect(next).not.toHaveBeenCalled();
    });

    it('should reject token with unknown kid', async () => {
      req.headers.authorization = 'Bearer valid-token';

      vi.spyOn(jwt, 'decode').mockReturnValue({
        header: { kid: 'unknown-kid' },
        payload: {},
      });

      axios.get.mockResolvedValue({
        data: { keys: [] },
      });

      process.env.COGNITO_USER_POOL_ID = 'us-east-1_TEST';
      process.env.AWS_REGION = 'us-east-1';

      const middleware = auth();
      await middleware(req, res, next);

      expect(res.status).toHaveBeenCalledWith(401);
      expect(next).not.toHaveBeenCalled();
    });

    it('should reject invalid token signature', async () => {
      req.headers.authorization = 'Bearer invalid-signature-token';

      vi.spyOn(jwt, 'decode').mockReturnValue({
        header: { kid: 'test-kid' },
        payload: {},
      });

      axios.get.mockResolvedValue({
        data: {
          keys: [
            {
              kid: 'test-kid',
              kty: 'RSA',
              use: 'sig',
              alg: 'RS256',
              n: 'test-n',
              e: 'AQAB',
            },
          ],
        },
      });

      vi.spyOn(jwt, 'verify').mockImplementation((token, pem, options, callback) => {
        callback(new Error('Invalid signature'), null);
      });

      process.env.COGNITO_USER_POOL_ID = 'us-east-1_TEST';
      process.env.AWS_REGION = 'us-east-1';

      const middleware = auth();
      await middleware(req, res, next);

      expect(res.status).toHaveBeenCalledWith(401);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({ message: expect.stringContaining('Invalid signature') })
      );
      expect(next).not.toHaveBeenCalled();
    });
  });

  describe('JWKS caching', () => {
    it('should cache JWKS after first fetch', async () => {
      // Reset modules to clear any cached state
      vi.resetModules();
      
      req.headers.authorization = 'Bearer token-1';

      axios.get.mockResolvedValue({
        data: {
          keys: [
            {
              kid: 'test-kid',
              kty: 'RSA',
              use: 'sig',
              alg: 'RS256',
              n: 'test-n',
              e: 'AQAB',
            },
          ],
        },
      });

      vi.spyOn(jwt, 'decode').mockReturnValue({
        header: { kid: 'test-kid' },
        payload: {},
      });

      vi.spyOn(jwt, 'verify').mockImplementation((token, pem, options, callback) => {
        callback(null, { sub: 'test-sub' });
      });

      process.env.COGNITO_USER_POOL_ID = 'us-east-1_TEST';
      process.env.AWS_REGION = 'us-east-1';

      // Re-import auth middleware to get fresh instance
      const authModule = await import('../../../../server/src/middleware/auth.js');
      const middleware = authModule.default();

      // First call
      await middleware(req, res, next);
      expect(axios.get).toHaveBeenCalledTimes(1);

      // Reset mocks for second call (but keep the cache in the module)
      vi.clearAllMocks();
      res = createMockResponse();
      next = createMockNext();
      req = createMockRequest({ authorization: 'Bearer token-2' });

      // Second call should use cache (no axios.get call)
      await middleware(req, res, next);
      expect(axios.get).toHaveBeenCalledTimes(0); // Should not fetch again
    });
  });

  describe('Verification options and Cognito claims', () => {
    afterEach(() => {
      delete process.env.COGNITO_CLIENT_ID;
    });

    it('pins the RS256 algorithm when verifying', async () => {
      req.headers.authorization = 'Bearer some-token';
      axios.get.mockResolvedValue({
        data: { keys: [{ kid: 'test-kid', kty: 'RSA', use: 'sig', alg: 'RS256', n: 'n', e: 'AQAB' }] },
      });
      vi.spyOn(jwt, 'decode').mockReturnValue({ header: { kid: 'test-kid' }, payload: {} });
      const verifySpy = vi.spyOn(jwt, 'verify').mockImplementation((token, pem, options, callback) => {
        callback(null, { sub: 's', token_use: 'access', client_id: 'c' });
      });

      await auth()(req, res, next);

      expect(verifySpy.mock.calls[0][2]).toEqual(expect.objectContaining({ algorithms: ['RS256'] }));
    });

    it('rejects tokens that are neither access nor ID tokens', () => {
      expect(checkCognitoClaims({ sub: 's' })).toMatch(/token_use/);
      expect(checkCognitoClaims({ sub: 's', token_use: 'refresh' })).toMatch(/token_use/);
    });

    it('checks client_id on access tokens and aud on ID tokens', () => {
      process.env.COGNITO_CLIENT_ID = 'client-a, client-b';
      expect(checkCognitoClaims({ token_use: 'access', client_id: 'client-a' })).toBeNull();
      expect(checkCognitoClaims({ token_use: 'id', aud: 'client-b' })).toBeNull();
      expect(checkCognitoClaims({ token_use: 'access', client_id: 'other' })).toMatch(/not issued/);
      expect(checkCognitoClaims({ token_use: 'id', aud: 'other' })).toMatch(/not issued/);
      // An ID token's aud must not be satisfied by a client_id claim and vice versa.
      expect(checkCognitoClaims({ token_use: 'id', client_id: 'client-a' })).toMatch(/not issued/);
    });

    it('skips the app client check when COGNITO_CLIENT_ID is not configured', () => {
      delete process.env.COGNITO_CLIENT_ID;
      expect(checkCognitoClaims({ token_use: 'access', client_id: 'anything' })).toBeNull();
    });

    it('returns 401 when the token was issued to another app client', async () => {
      process.env.COGNITO_CLIENT_ID = 'our-client';
      req.headers.authorization = 'Bearer some-token';
      axios.get.mockResolvedValue({
        data: { keys: [{ kid: 'test-kid', kty: 'RSA', use: 'sig', alg: 'RS256', n: 'n', e: 'AQAB' }] },
      });
      vi.spyOn(jwt, 'decode').mockReturnValue({ header: { kid: 'test-kid' }, payload: {} });
      const verifySpy = vi.spyOn(jwt, 'verify').mockImplementation((token, pem, options, callback) => {
        callback(null, { sub: 's', token_use: 'access', client_id: 'someone-else' });
      });

      await auth()(req, res, next);

      expect(verifySpy).toHaveBeenCalled();
      expect(res.status).toHaveBeenCalledWith(401);
      expect(next).not.toHaveBeenCalled();
    });
  });
});


