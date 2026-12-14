/**
 * auth.test.ts — login + owner/employee roles (v0.3.0).
 *
 * Runs the real auth router and middleware against an in-memory fake
 * pg Pool that answers the SQL the auth code actually sends.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import express, { type Express } from 'express';
import type { Pool } from 'pg';
import {
  canAccessStore,
  hashPassword,
  hashToken,
  newSessionToken,
  requireAuth,
  requireManagerOrOwner,
  requireOwner,
  requireRowStore,
  scopeEmployeeToStore,
  verifyPassword,
} from '../src/auth';
import { authRouter } from '../src/routes/auth';

const STORE_A = '4be72c43-e888-4845-8fa0-38fd718312cc';
const STORE_B = '43fa7f4e-51c2-4a7b-88fe-ca7f1a4af480';

describe('password hashing', () => {
  it('round-trips and rejects the wrong password', async () => {
    const stored = await hashPassword('correct horse battery');
    expect(stored.startsWith('scrypt$')).toBe(true);
    expect(stored).not.toContain('correct horse');
    await expect(verifyPassword('correct horse battery', stored)).resolves.toBe(true);
    await expect(verifyPassword('wrong password', stored)).resolves.toBe(false);
  });

  it('rejects malformed stored hashes instead of throwing', async () => {
    await expect(verifyPassword('x', 'not-a-hash')).resolves.toBe(false);
    await expect(verifyPassword('x', 'scrypt$a$b$c$d$e')).resolves.toBe(false);
    await expect(verifyPassword('x', '')).resolves.toBe(false);
  });

  it('salts every hash differently', async () => {
    const a = await hashPassword('same password');
    const b = await hashPassword('same password');
    expect(a).not.toBe(b);
  });
});

describe('session tokens', () => {
  it('are unique and only their hash is stored', () => {
    const t1 = newSessionToken();
    const t2 = newSessionToken();
    expect(t1).not.toBe(t2);
    expect(hashToken(t1)).toBe(hashToken(t1));
    expect(hashToken(t1)).not.toBe(t1);
    expect(hashToken(t1)).toMatch(/^[0-9a-f]{64}$/);
  });
});

/* ------------------------------------------------------- in-memory fake DB */

const COMPANY = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';

interface FakeUser {
  id: string;
  email: string;
  name: string;
  password_hash: string;
  role: 'owner' | 'manager' | 'employee';
  store_id: string | null;
  company_id: string;
  is_platform_admin: boolean;
  active: boolean;
  created_at: string;
  last_login_at: string | null;
}
interface FakeSession {
  user_id: string;
  token_hash: string;
  expires_at: Date;
}

const PROMO_OWN = '11111111-1111-4111-8111-111111111111';
const PROMO_OTHER = '22222222-2222-4222-8222-222222222222';

let userSeq = 0;
function fakeDb() {
  const users: FakeUser[] = [];
  const sessions: FakeSession[] = [];
  const authTokens: {
    id: string;
    user_id: string;
    purpose: string;
    token_hash: string;
    expires_at: Date;
    used_at: Date | null;
  }[] = [];
  const audit: Record<string, unknown>[] = [];
  const query = async (sql: string, params: unknown[] = []) => {
    const s = sql.replace(/\s+/g, ' ');
    if (s.includes('COUNT(*)') && s.includes("role = 'owner'")) {
      const n = users.filter(
        (u) => u.role === 'owner' && u.active && u.id !== params[0] && u.company_id === params[1],
      ).length;
      return { rows: [{ n: String(n) }] };
    }
    if (s.includes('COUNT(*) AS n FROM users')) {
      return { rows: [{ n: String(users.length) }] };
    }
    if (s.includes('FROM companies')) {
      return { rows: [{ id: COMPANY, name: 'VSR Holdings', created_at: new Date().toISOString(), stores: 2, users: users.length }] };
    }
    if (s.includes('INSERT INTO companies')) {
      return { rows: [{ id: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd', name: params[0] }] };
    }
    if (s.includes('INSERT INTO users')) {
      const isSetup = s.includes('is_platform_admin)');
      const isCompanyOwner = !isSetup && params.length === 4;
      const user: FakeUser = {
        id: `00000000-0000-4000-8000-${String(++userSeq).padStart(12, '0')}`,
        email: params[0] as string,
        name: params[1] as string,
        password_hash: params[2] as string,
        role: isSetup || isCompanyOwner ? 'owner' : (params[3] as FakeUser['role']),
        store_id: isSetup || isCompanyOwner ? null : ((params[4] as string | null) ?? null),
        company_id: (isSetup || isCompanyOwner ? params[3] : params[5]) as string,
        is_platform_admin: isSetup,
        active: !s.includes('FALSE'),
        created_at: new Date().toISOString(),
        last_login_at: null,
      };
      if (users.some((u) => u.email === user.email)) {
        const err = new Error('duplicate key') as Error & { code: string };
        err.code = '23505';
        throw err;
      }
      users.push(user);
      return { rows: [user] };
    }
    if (s.includes('INSERT INTO sessions')) {
      sessions.push({
        user_id: params[0] as string,
        token_hash: params[1] as string,
        expires_at: params[2] as Date,
      });
      return { rows: [] };
    }
    if (s.includes('FROM sessions s')) {
      const session = sessions.find((x) => x.token_hash === params[0]);
      const user = session && users.find((u) => u.id === session.user_id);
      if (!session || !user || !user.active || session.expires_at <= new Date()) {
        return { rows: [] };
      }
      return {
        rows: [
          {
            id: user.id,
            email: user.email,
            name: user.name,
            role: user.role,
            store_id: user.store_id,
            company_id: user.company_id,
            is_platform_admin: user.is_platform_admin,
          },
        ],
      };
    }
    if (s.includes('FROM users WHERE email = $1')) {
      return { rows: users.filter((u) => u.email === params[0]) };
    }
    if (s.includes('UPDATE users SET last_login_at')) {
      const user = users.find((u) => u.id === params[0]);
      if (user) user.last_login_at = new Date().toISOString();
      return { rows: [] };
    }
    if (s.includes('DELETE FROM sessions WHERE token_hash')) {
      const i = sessions.findIndex((x) => x.token_hash === params[0]);
      if (i >= 0) sessions.splice(i, 1);
      return { rows: [] };
    }
    if (s.includes('DELETE FROM sessions WHERE user_id')) {
      for (let i = sessions.length - 1; i >= 0; i--) {
        if (sessions[i].user_id === params[0]) sessions.splice(i, 1);
      }
      return { rows: [] };
    }
    if (s.includes('FROM users u')) {
      return {
        rows: users.filter((u) => u.company_id === params[0]).map((u) => ({
          ...u,
          store_name: u.store_id === STORE_A ? 'Home Store' : null,
          pending_invite: authTokens.some(
            (t) =>
              t.user_id === u.id &&
              t.purpose === 'invite' &&
              !t.used_at &&
              t.expires_at > new Date(),
          ),
        })),
      };
    }
    if (s.includes('FROM users WHERE id = $1::uuid')) {
      return { rows: users.filter((u) => u.id === params[0] && u.company_id === params[1]) };
    }
    if (s.includes('UPDATE users SET name = COALESCE')) {
      const user = users.find((u) => u.id === params[0]);
      if (!user) return { rows: [] };
      if (params[1] != null) user.name = params[1] as string;
      user.role = params[2] as FakeUser['role'];
      user.store_id = params[3] as string | null;
      user.active = params[4] as boolean;
      return { rows: [user] };
    }
    if (s.includes('SELECT id FROM stores WHERE id = $1::uuid')) {
      const inCompany = params.length < 2 || params[1] === COMPANY;
      return {
        rows:
          inCompany && [STORE_A, STORE_B].includes(params[0] as string)
            ? [{ id: params[0] }]
            : [],
      };
    }
    if (s.includes('INSERT INTO audit_log')) {
      audit.push({
        user_id: params[0],
        user_email: params[1],
        action: params[2],
        detail: params[3],
        store_id: params[4],
        created_at: new Date().toISOString(),
      });
      return { rows: [] };
    }
    if (s.includes('FROM audit_log')) {
      return {
        rows: [...audit].reverse().map((a, i) => ({
          id: `audit-${i}`,
          user_email: a.user_email,
          action: a.action,
          detail: a.detail,
          created_at: a.created_at,
          store_name: null,
        })),
      };
    }
    if (s.includes('active = TRUE')) {
      const user = users.find((u) => u.id === params[0]);
      if (!user) return { rows: [] };
      user.password_hash = params[1] as string;
      user.active = true;
      user.last_login_at = new Date().toISOString();
      return { rows: [user] };
    }
    if (s.includes('UPDATE auth_tokens SET used_at = now() WHERE user_id')) {
      for (const t of authTokens) {
        if (t.user_id === params[0] && t.purpose === params[1] && !t.used_at) {
          t.used_at = new Date();
        }
      }
      return { rows: [] };
    }
    if (s.includes('INSERT INTO auth_tokens')) {
      authTokens.push({
        id: `token-${authTokens.length + 1}`,
        user_id: params[0] as string,
        purpose: params[1] as string,
        token_hash: params[2] as string,
        expires_at: params[3] as Date,
        used_at: null,
      });
      return { rows: [] };
    }
    if (s.includes('FROM auth_tokens t')) {
      const t = authTokens.find(
        (x) => x.token_hash === params[0] && x.purpose === params[1],
      );
      if (!t) return { rows: [] };
      const user = users.find((u) => u.id === t.user_id);
      if (!user) return { rows: [] };
      return {
        rows: [
          {
            id: t.id,
            user_id: t.user_id,
            expires_at: t.expires_at,
            used_at: t.used_at,
            email: user.email,
            name: user.name,
            role: user.role,
            store_id: user.store_id,
            active: user.active,
          },
        ],
      };
    }
    if (s.includes('UPDATE auth_tokens SET used_at = now() WHERE id')) {
      const t = authTokens.find((x) => x.id === params[0]);
      if (t) t.used_at = new Date();
      return { rows: [] };
    }
    if (s.includes('UPDATE users SET password_hash')) {
      const user = users.find((u) => u.id === params[0]);
      if (user) user.password_hash = params[1] as string;
      return { rows: [] };
    }
    if (s.includes('FROM promotions t')) {
      return {
        rows:
          params[0] === PROMO_OWN
            ? [{ store_id: STORE_A, company_id: COMPANY }]
            : params[0] === PROMO_OTHER
              ? [{ store_id: STORE_B, company_id: COMPANY }]
              : [],
      };
    }
    if (s.includes('SELECT id FROM stores WHERE code = $1')) {
      return { rows: params[0] === 'STORE-001' ? [{ id: STORE_A }] : [] };
    }
    throw new Error(`fake db: unhandled SQL: ${s}`);
  };
  const pool = { query, connect: async () => { throw new Error('no client'); } } as unknown as Pool;
  return { pool, users, sessions, audit, authTokens };
}

/* ------------------------------------------------------------------ flow */

describe('login + roles flow', () => {
  let server: ReturnType<Express['listen']>;
  let base: string;
  let ownerToken = '';
  let employeeToken = '';
  let employeeId = '';

  const call = async (
    path: string,
    init: { method?: string; token?: string; body?: unknown } = {},
  ) => {
    const res = await fetch(`${base}${path}`, {
      method: init.method ?? 'GET',
      headers: {
        'Content-Type': 'application/json',
        ...(init.token ? { Authorization: `Bearer ${init.token}` } : {}),
      },
      body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
    });
    return { status: res.status, json: (await res.json()) as Record<string, unknown> };
  };

  beforeAll(async () => {
    const { pool } = fakeDb();
    const app = express();
    app.use(express.json());
    app.use('/api/auth', authRouter(pool));
    app.get('/api/thing', requireAuth(pool), scopeEmployeeToStore(pool), (req, res) => {
      res.json({ ok: true, role: req.user?.role });
    });
    app.get('/api/owner-thing', requireAuth(pool), requireOwner, (_req, res) => {
      res.json({ ok: true });
    });
    app.get(
      '/api/manager-thing',
      requireAuth(pool),
      requireManagerOrOwner,
      (_req, res) => {
        res.json({ ok: true });
      },
    );
    app.patch(
      '/api/promotions/:id',
      requireAuth(pool),
      requireRowStore(pool, 'promotions', { param: 'id' }),
      (_req, res) => {
        res.json({ ok: true });
      },
    );
    await new Promise<void>((resolve) => {
      server = app.listen(0, () => resolve());
    });
    const addr = server.address() as { port: number };
    base = `http://127.0.0.1:${addr.port}`;
  });

  afterAll(() => {
    server.close();
  });

  it('starts needing setup, then setup creates the owner exactly once', async () => {
    const status = await call('/api/auth/status');
    expect(status.json.needsSetup).toBe(true);

    const setup = await call('/api/auth/setup', {
      method: 'POST',
      body: { name: 'Rudra', email: 'Owner@Example.com', password: 'owner-pass-1' },
    });
    expect(setup.status).toBe(201);
    ownerToken = setup.json.token as string;
    expect(ownerToken.length).toBeGreaterThan(20);
    expect((setup.json.user as { role: string }).role).toBe('owner');

    const again = await call('/api/auth/setup', {
      method: 'POST',
      body: { name: 'Second', email: 'second@example.com', password: 'second-pass-1' },
    });
    expect(again.status).toBe(409);

    const status2 = await call('/api/auth/status');
    expect(status2.json.needsSetup).toBe(false);
  });

  it('rejects unauthenticated and bad-token requests', async () => {
    expect((await call('/api/thing')).status).toBe(401);
    expect((await call('/api/thing', { token: 'garbage' })).status).toBe(401);
    const ok = await call('/api/thing', { token: ownerToken });
    expect(ok.status).toBe(200);
    expect(ok.json.role).toBe('owner');
  });

  it('logs in with the right password only', async () => {
    const wrong = await call('/api/auth/login', {
      method: 'POST',
      body: { email: 'owner@example.com', password: 'nope-nope' },
    });
    expect(wrong.status).toBe(401);
    const unknown = await call('/api/auth/login', {
      method: 'POST',
      body: { email: 'ghost@example.com', password: 'whatever-1' },
    });
    expect(unknown.status).toBe(401);
    expect(unknown.json.error).toBe(wrong.json.error);

    const right = await call('/api/auth/login', {
      method: 'POST',
      body: { email: 'owner@example.com', password: 'owner-pass-1' },
    });
    expect(right.status).toBe(200);
    ownerToken = right.json.token as string;
  });

  it('owner creates an employee tied to one store', async () => {
    const noStore = await call('/api/auth/users', {
      method: 'POST',
      token: ownerToken,
      body: { name: 'Emp', email: 'emp@example.com', password: 'emp-pass-1', role: 'employee' },
    });
    expect(noStore.status).toBe(400);

    const created = await call('/api/auth/users', {
      method: 'POST',
      token: ownerToken,
      body: {
        name: 'Emp',
        email: 'emp@example.com',
        password: 'emp-pass-1',
        role: 'employee',
        storeId: STORE_A,
      },
    });
    expect(created.status).toBe(201);
    employeeId = created.json.id as string;
    expect(created.json.storeId).toBe(STORE_A);

    const dupe = await call('/api/auth/users', {
      method: 'POST',
      token: ownerToken,
      body: {
        name: 'Emp Two',
        email: 'emp@example.com',
        password: 'emp-pass-2',
        role: 'employee',
        storeId: STORE_A,
      },
    });
    expect(dupe.status).toBe(409);

    const login = await call('/api/auth/login', {
      method: 'POST',
      body: { email: 'emp@example.com', password: 'emp-pass-1' },
    });
    expect(login.status).toBe(200);
    employeeToken = login.json.token as string;
  });

  it('employee is blocked from owner routes and other stores', async () => {
    expect((await call('/api/owner-thing', { token: employeeToken })).status).toBe(403);
    expect((await call('/api/auth/users', { token: employeeToken })).status).toBe(403);
    expect(
      (await call(`/api/thing?storeId=${STORE_B}`, { token: employeeToken })).status,
    ).toBe(403);
    expect(
      (await call(`/api/thing?storeId=${STORE_A}`, { token: employeeToken })).status,
    ).toBe(200);
    // Owner is never store-scoped.
    expect(
      (await call(`/api/thing?storeId=${STORE_B}`, { token: ownerToken })).status,
    ).toBe(200);
  });

  it('owner cannot deactivate or demote themselves', async () => {
    const me = await call('/api/auth/me', { token: ownerToken });
    const ownerId = (me.json.user as { id: string }).id;
    const off = await call(`/api/auth/users/${ownerId}`, {
      method: 'PATCH',
      token: ownerToken,
      body: { active: false },
    });
    expect(off.status).toBe(400);
    const demote = await call(`/api/auth/users/${ownerId}`, {
      method: 'PATCH',
      token: ownerToken,
      body: { role: 'employee', storeId: STORE_A },
    });
    expect(demote.status).toBe(400);
  });

  it('deactivating an employee kills their session and login', async () => {
    const off = await call(`/api/auth/users/${employeeId}`, {
      method: 'PATCH',
      token: ownerToken,
      body: { active: false },
    });
    expect(off.status).toBe(200);
    expect((await call('/api/thing', { token: employeeToken })).status).toBe(401);
    const login = await call('/api/auth/login', {
      method: 'POST',
      body: { email: 'emp@example.com', password: 'emp-pass-1' },
    });
    expect(login.status).toBe(403);
  });

  it('manager role: store-bound, price-book gate yes, owner gate no', async () => {
    const noStore = await call('/api/auth/users', {
      method: 'POST',
      token: ownerToken,
      body: { name: 'Mgr', email: 'mgr@example.com', password: 'mgr-pass-1', role: 'manager' },
    });
    expect(noStore.status).toBe(400);

    const created = await call('/api/auth/users', {
      method: 'POST',
      token: ownerToken,
      body: {
        name: 'Mgr',
        email: 'mgr@example.com',
        password: 'mgr-pass-1',
        role: 'manager',
        storeId: STORE_A,
      },
    });
    expect(created.status).toBe(201);
    expect(created.json.role).toBe('manager');

    const login = await call('/api/auth/login', {
      method: 'POST',
      body: { email: 'mgr@example.com', password: 'mgr-pass-1' },
    });
    const mgrToken = login.json.token as string;
    expect((await call('/api/manager-thing', { token: mgrToken })).status).toBe(200);
    expect((await call('/api/owner-thing', { token: mgrToken })).status).toBe(403);
    // Still scoped to the one store.
    expect(
      (await call(`/api/thing?storeId=${STORE_B}`, { token: mgrToken })).status,
    ).toBe(403);
  });

  it('by-id isolation: another store row is forbidden, own store passes', async () => {
    const login = await call('/api/auth/login', {
      method: 'POST',
      body: { email: 'mgr@example.com', password: 'mgr-pass-1' },
    });
    const mgrToken = login.json.token as string;
    expect(
      (await call(`/api/promotions/${PROMO_OTHER}`, { method: 'PATCH', token: mgrToken, body: {} })).status,
    ).toBe(403);
    expect(
      (await call(`/api/promotions/${PROMO_OWN}`, { method: 'PATCH', token: mgrToken, body: {} })).status,
    ).toBe(200);
    // Owner reaches any store's row; a missing row passes to the handler.
    expect(
      (await call(`/api/promotions/${PROMO_OTHER}`, { method: 'PATCH', token: ownerToken, body: {} })).status,
    ).toBe(200);
  });

  it('owner password reset kills the session and the old password', async () => {
    const users = await call('/api/auth/users', { token: ownerToken });
    const mgr = (users.json as unknown as { id: string; email: string }[]).find(
      (u) => u.email === 'mgr@example.com',
    )!;
    const login = await call('/api/auth/login', {
      method: 'POST',
      body: { email: 'mgr@example.com', password: 'mgr-pass-1' },
    });
    const oldToken = login.json.token as string;
    expect((await call('/api/thing', { token: oldToken })).status).toBe(200);

    const reset = await call(`/api/auth/users/${mgr.id}`, {
      method: 'PATCH',
      token: ownerToken,
      body: { password: 'mgr-new-pass-2' },
    });
    expect(reset.status).toBe(200);
    expect((await call('/api/thing', { token: oldToken })).status).toBe(401);
    const oldLogin = await call('/api/auth/login', {
      method: 'POST',
      body: { email: 'mgr@example.com', password: 'mgr-pass-1' },
    });
    expect(oldLogin.status).toBe(401);
    const newLogin = await call('/api/auth/login', {
      method: 'POST',
      body: { email: 'mgr@example.com', password: 'mgr-new-pass-2' },
    });
    expect(newLogin.status).toBe(200);
  });

  it('audit log records sign-ins, user changes and resets (owner only)', async () => {
    const res = await call('/api/auth/audit', { token: ownerToken });
    expect(res.status).toBe(200);
    const actions = (res.json as unknown as { action: string }[]).map((a) => a.action);
    expect(actions).toContain('auth.setup');
    expect(actions).toContain('auth.login');
    expect(actions).toContain('auth.login_failed');
    expect(actions).toContain('user.created');
    expect(actions).toContain('user.password_reset');

    const mgrLogin = await call('/api/auth/login', {
      method: 'POST',
      body: { email: 'mgr@example.com', password: 'mgr-new-pass-2' },
    });
    expect(
      (await call('/api/auth/audit', { token: mgrLogin.json.token as string })).status,
    ).toBe(403);
  });

  it('logout ends the session', async () => {
    const login = await call('/api/auth/login', {
      method: 'POST',
      body: { email: 'owner@example.com', password: 'owner-pass-1' },
    });
    const token = login.json.token as string;
    expect((await call('/api/thing', { token })).status).toBe(200);
    await call('/api/auth/logout', { method: 'POST', token });
    expect((await call('/api/thing', { token })).status).toBe(401);
  });
});

/* ------------------------------------------- recovery + invites (v0.6.0) */

describe('password recovery + invites', () => {
  let server: ReturnType<Express['listen']>;
  let base: string;
  let ownerToken = '';
  const db = fakeDb();

  const call = async (
    path: string,
    init: { method?: string; token?: string; body?: unknown } = {},
  ) => {
    const res = await fetch(`${base}${path}`, {
      method: init.method ?? 'GET',
      headers: {
        'Content-Type': 'application/json',
        ...(init.token ? { Authorization: `Bearer ${init.token}` } : {}),
      },
      body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
    });
    return { status: res.status, json: (await res.json()) as Record<string, unknown> };
  };

  beforeAll(async () => {
    const app = express();
    app.use(express.json());
    app.use('/api/auth', authRouter(db.pool));
    await new Promise<void>((resolve) => {
      server = app.listen(0, () => resolve());
    });
    const addr = server.address() as { port: number };
    base = `http://127.0.0.1:${addr.port}`;
    const setup = await call('/api/auth/setup', {
      method: 'POST',
      body: { name: 'Owner', email: 'owner2@example.com', password: 'owner-pass-9' },
    });
    ownerToken = setup.json.token as string;
  });

  afterAll(() => server.close());

  it('invite creates a pending account; accept sets password and signs in', async () => {
    const invite = await call('/api/auth/users/invite', {
      method: 'POST',
      token: ownerToken,
      body: {
        name: 'Cashier',
        email: 'cashier@example.com',
        role: 'employee',
        storeId: STORE_A,
      },
    });
    expect(invite.status).toBe(201);
    expect(invite.json.emailSent).toBe(false); // no provider in tests
    const link = invite.json.inviteLink as string;
    expect(link).toContain('?invite=');
    const token = link.split('?invite=')[1];

    // Cannot sign in before accepting.
    const early = await call('/api/auth/login', {
      method: 'POST',
      body: { email: 'cashier@example.com', password: 'whatever-123' },
    });
    expect(early.status).toBe(401);

    const info = await call('/api/auth/token-info', {
      method: 'POST',
      body: { token },
    });
    expect(info.json).toMatchObject({
      valid: true,
      purpose: 'invite',
      email: 'cashier@example.com',
    });

    const accept = await call('/api/auth/accept-invite', {
      method: 'POST',
      body: { token, password: 'cashier-pass-1' },
    });
    expect(accept.status).toBe(200);
    expect(accept.json.token).toBeTruthy();

    // Link is single-use.
    const again = await call('/api/auth/accept-invite', {
      method: 'POST',
      body: { token, password: 'cashier-pass-2' },
    });
    expect(again.status).toBe(400);

    const login = await call('/api/auth/login', {
      method: 'POST',
      body: { email: 'cashier@example.com', password: 'cashier-pass-1' },
    });
    expect(login.status).toBe(200);
  });

  it('resend kills the old invite link; employees cannot invite', async () => {
    const invite = await call('/api/auth/users/invite', {
      method: 'POST',
      token: ownerToken,
      body: {
        name: 'Stocker',
        email: 'stocker@example.com',
        role: 'employee',
        storeId: STORE_A,
      },
    });
    const oldToken = (invite.json.inviteLink as string).split('?invite=')[1];
    const resend = await call(`/api/auth/users/${invite.json.id}/resend-invite`, {
      method: 'POST',
      token: ownerToken,
      body: {},
    });
    expect(resend.status).toBe(200);
    const oldInfo = await call('/api/auth/token-info', {
      method: 'POST',
      body: { token: oldToken },
    });
    expect(oldInfo.json.valid).toBe(false);

    const cashier = await call('/api/auth/login', {
      method: 'POST',
      body: { email: 'cashier@example.com', password: 'cashier-pass-1' },
    });
    const denied = await call('/api/auth/users/invite', {
      method: 'POST',
      token: cashier.json.token as string,
      body: {
        name: 'Nope',
        email: 'nope@example.com',
        role: 'employee',
        storeId: STORE_A,
      },
    });
    expect(denied.status).toBe(403);
  });

  it('forgot answers the same for known and unknown emails', async () => {
    const known = await call('/api/auth/forgot', {
      method: 'POST',
      body: { email: 'cashier@example.com' },
    });
    const unknown = await call('/api/auth/forgot', {
      method: 'POST',
      body: { email: 'ghost@example.com' },
    });
    expect(known.status).toBe(200);
    expect(unknown.status).toBe(200);
    expect(known.json.message).toBe(unknown.json.message);
    // Only the real account got a token.
    expect(
      db.authTokens.filter((t) => t.purpose === 'reset').length,
    ).toBe(1);
  });

  it('reset link sets a new password once and signs out everywhere', async () => {
    const cashier = db.users.find((u) => u.email === 'cashier@example.com')!;
    // Shape of the token the forgot call issued: hash only, ~1h expiry.
    const issued = db.authTokens.find(
      (t) => t.purpose === 'reset' && t.user_id === cashier.id,
    )!;
    expect(issued.token_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(issued.expires_at.getTime()).toBeGreaterThan(Date.now());
    expect(issued.expires_at.getTime()).toBeLessThan(Date.now() + 61 * 60 * 1000);

    // Seed a reset token with a known raw value (as the email would carry).
    const raw = newSessionToken();
    db.authTokens.push({
      id: 'token-seeded-reset',
      user_id: cashier.id,
      purpose: 'reset',
      token_hash: hashToken(raw),
      expires_at: new Date(Date.now() + 30 * 60 * 1000),
      used_at: null,
    });

    const before = await call('/api/auth/login', {
      method: 'POST',
      body: { email: 'cashier@example.com', password: 'cashier-pass-1' },
    });
    expect(before.status).toBe(200);

    const reset = await call('/api/auth/reset', {
      method: 'POST',
      body: { token: raw, password: 'cashier-new-pass' },
    });
    expect(reset.status).toBe(200);

    // Old session dead, old password dead, new password works.
    const me = await call('/api/auth/me', { token: before.json.token as string });
    expect(me.status).toBe(401);
    const oldLogin = await call('/api/auth/login', {
      method: 'POST',
      body: { email: 'cashier@example.com', password: 'cashier-pass-1' },
    });
    expect(oldLogin.status).toBe(401);
    const newLogin = await call('/api/auth/login', {
      method: 'POST',
      body: { email: 'cashier@example.com', password: 'cashier-new-pass' },
    });
    expect(newLogin.status).toBe(200);

    // Single-use.
    const reuse = await call('/api/auth/reset', {
      method: 'POST',
      body: { token: raw, password: 'cashier-third-pass' },
    });
    expect(reuse.status).toBe(400);

    const bad = await call('/api/auth/reset', {
      method: 'POST',
      body: { token: 'not-a-real-token-value', password: 'new-pass-123' },
    });
    expect(bad.status).toBe(400);
  });
});

/* ------------------------------------------------ tenancy (v0.8.0) */

describe('company tenancy isolation', () => {
  let server: ReturnType<Express['listen']>;
  let base: string;
  let adminToken = '';
  const db = fakeDb();

  const call = async (
    path: string,
    init: { method?: string; token?: string; body?: unknown } = {},
  ) => {
    const res = await fetch(`${base}${path}`, {
      method: init.method ?? 'GET',
      headers: {
        'Content-Type': 'application/json',
        ...(init.token ? { Authorization: `Bearer ${init.token}` } : {}),
      },
      body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
    });
    return { status: res.status, json: (await res.json()) as Record<string, any> };
  };

  beforeAll(async () => {
    const app = express();
    app.use(express.json());
    const auth = requireAuth(db.pool);
    const storeScope = scopeEmployeeToStore(db.pool);
    app.use('/api/auth', authRouter(db.pool));
    app.get('/api/thing', auth, storeScope, (_req, res) => res.json({ ok: true }));
    await new Promise<void>((resolve) => { server = app.listen(0, () => resolve()); });
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const setup = await call('/api/auth/setup', {
      method: 'POST',
      body: { name: 'Admin', email: 'admin@platform.example', password: 'admin-pass-1' },
    });
    adminToken = setup.json.token;
    expect(setup.json.user.isPlatformAdmin).toBe(true);
  });

  afterAll(() => server.close());

  it('platform admin creates a company and invites its owner', async () => {
    const created = await call('/api/auth/companies', {
      method: 'POST',
      token: adminToken,
      body: {
        companyName: 'Second Store Co',
        ownerName: 'Second Owner',
        ownerEmail: 'owner@second.example',
      },
    });
    expect(created.status).toBe(201);
    expect(created.json.company.name).toBe('Second Store Co');
    const inviteToken = (created.json.inviteLink as string).split('?invite=')[1];

    const accept = await call('/api/auth/accept-invite', {
      method: 'POST',
      body: { token: inviteToken, password: 'second-pass-1' },
    });
    expect(accept.status).toBe(200);
    expect(accept.json.user.isPlatformAdmin).toBe(false);
    const secondToken = accept.json.token as string;

    // The second owner sees only their own people — not the admin.
    const users = await call('/api/auth/users', { token: secondToken });
    expect(users.status).toBe(200);
    const emails = (users.json as { email: string }[]).map((u) => u.email);
    expect(emails).toEqual(['owner@second.example']);

    // The admin's user list does not include the second owner.
    const adminUsers = await call('/api/auth/users', { token: adminToken });
    const adminEmails = (adminUsers.json as { email: string }[]).map((u) => u.email);
    expect(adminEmails).toEqual(['admin@platform.example']);

    // A non-admin owner cannot create companies or list them.
    expect((await call('/api/auth/companies', { token: secondToken })).status).toBe(403);
    const denied = await call('/api/auth/companies', {
      method: 'POST',
      token: secondToken,
      body: { companyName: 'Nope', ownerName: 'N', ownerEmail: 'n@nope.example' },
    });
    expect(denied.status).toBe(403);
  });

  it('owner naming another company store is a 404, own store passes', async () => {
    // STORE_A belongs to the platform company in this fake.
    const own = await call(`/api/thing?storeId=${STORE_A}`, { token: adminToken });
    expect(own.status).toBe(200);

    const login = await call('/api/auth/login', {
      method: 'POST',
      body: { email: 'owner@second.example', password: 'second-pass-1' },
    });
    const other = await call(`/api/thing?storeId=${STORE_A}`, {
      token: login.json.token as string,
    });
    expect(other.status).toBe(404);
  });
});
