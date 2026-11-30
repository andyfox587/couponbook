// db.js must never fall back to an unencrypted database connection in production.
import { describe, it, expect, vi, afterEach } from 'vitest';

const ENV_KEYS = ['NODE_ENV', 'VERCEL_ENV', 'PG_CA_CERT', 'PG_SSL_CA', 'PG_CA_FILE', 'PG_SSL_ALLOW_NO_CA', 'DATABASE_URL', 'DB_HOST'];

function withEnv(overrides, fn) {
  const saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  for (const k of ENV_KEYS) delete process.env[k];
  Object.assign(process.env, overrides);
  return fn().finally(() => {
    for (const k of ENV_KEYS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  });
}

async function importDbWithNoCaFiles() {
  vi.resetModules();
  vi.doMock('dotenv/config', () => ({}));
  vi.doMock('node:fs', async () => {
    const actual = await vi.importActual('node:fs');
    const fs = { ...actual, existsSync: () => false };
    return { ...fs, default: fs };
  });
  return import('../../../server/src/db.js');
}

describe('db.js TLS', () => {
  afterEach(() => {
    vi.doUnmock('node:fs');
    vi.doUnmock('dotenv/config');
    vi.resetModules();
  });

  it('refuses to start without a CA in production', async () => {
    await withEnv({ NODE_ENV: 'production', DB_HOST: 'db.example.com' }, async () => {
      await expect(importDbWithNoCaFiles()).rejects.toThrow(/refusing to connect without TLS/);
    });
  });

  it('refuses to start without a CA on a Vercel preview deployment', async () => {
    await withEnv({ NODE_ENV: 'test', VERCEL_ENV: 'preview', DB_HOST: 'db.example.com' }, async () => {
      await expect(importDbWithNoCaFiles()).rejects.toThrow(/refusing to connect without TLS/);
    });
  });

  it('still allows a local non-TLS connection outside production', async () => {
    await withEnv({ NODE_ENV: 'development', DB_HOST: 'localhost' }, async () => {
      const mod = await importDbWithNoCaFiles();
      expect(mod.pool).toBeDefined();
      await mod.pool.end();
    });
  });

  it('uses an inline CA in production', async () => {
    await withEnv({
      NODE_ENV: 'production',
      DB_HOST: 'db.example.com',
      PG_CA_CERT: '-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----',
    }, async () => {
      const mod = await importDbWithNoCaFiles();
      expect(mod.pool.options.ssl.rejectUnauthorized).toBe(true);
      await mod.pool.end();
    });
  });

  it('ignores PG_SSL_ALLOW_NO_CA in production', async () => {
    await withEnv({ NODE_ENV: 'production', DB_HOST: 'db.example.com', PG_SSL_ALLOW_NO_CA: '1' }, async () => {
      await expect(importDbWithNoCaFiles()).rejects.toThrow(/refusing to connect without TLS/);
    });
  });

  it('ignores PG_SSL_ALLOW_NO_CA on a Vercel preview deployment', async () => {
    await withEnv({ NODE_ENV: 'development', VERCEL_ENV: 'preview', DB_HOST: 'db.example.com', PG_SSL_ALLOW_NO_CA: '1' }, async () => {
      await expect(importDbWithNoCaFiles()).rejects.toThrow(/refusing to connect without TLS/);
    });
  });

  it('honours PG_SSL_ALLOW_NO_CA in development', async () => {
    await withEnv({ NODE_ENV: 'development', DB_HOST: 'db.example.com', PG_SSL_ALLOW_NO_CA: '1' }, async () => {
      const mod = await importDbWithNoCaFiles();
      expect(mod.pool.options.ssl.rejectUnauthorized).toBe(false);
      await mod.pool.end();
    });
  });

  it('connects with DATABASE_URL alone and strips ssl params from it', async () => {
    await withEnv({
      NODE_ENV: 'production',
      DATABASE_URL: 'postgres://u:p%40ss@db.example.com:5432/app?sslmode=require&application_name=web&sslrootcert=/x.pem',
      PG_CA_CERT: '-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----',
    }, async () => {
      const mod = await importDbWithNoCaFiles();
      const cs = mod.pool.options.connectionString;
      expect(cs).not.toMatch(/sslmode|sslrootcert/);
      expect(cs).toContain('application_name=web');
      expect(cs).toContain('u:p%40ss@db.example.com:5432/app');
      expect(mod.pool.options.ssl.rejectUnauthorized).toBe(true);
      await mod.pool.end();
    });
  });
});
