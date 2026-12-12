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
  hashPassword,
  hashToken,
  newSessionToken,
  requireAuth,
  requireOwner,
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

interface FakeUser {
  id: string;
  email: string;
  name: string;
  password_hash: string;
  role: 'owner' | 'employee';
  store_id: string | null;
  active: boolean;
  created_at: string;
  last_login_at: string | null;
}
interface FakeSession {
  user_id: string;
  token_hash: string;
  expires_at: Date;
}

let userSeq = 0;
function fakeDb() {
  const users: FakeUser[] = [];
  const sessions: FakeSession[] = [];
  const query = async (sql: string, params: unknown[] = []) => {
    const s = sql.replace(/\s+/g, ' ');
    if (s.includes('COUNT(*)') && s.includes("role = 'owner'")) {
      const n = users.filter(
        (u) => u.role === 'owner' && u.active && u.id !== params[0],
      ).length;
      return { rows: [{ n: String(n) }] };
    }
    if (s.includes('COUNT(*) AS n FROM users')) {
      return { rows: [{ n: String(users.length) }] };
    }
    if (s.includes('INSERT INTO users')) {
      const isSetup = params.length === 3;
      const user: FakeUser = {
        id: `00000000-0000-4000-8000-${String(++userSeq).padStart(12, '0')}`,
        email: params[0] as string,
        name: params[1] as string,
        password_hash: params[2] as string,
        role: isSetup ? 'owner' : (params[3] as 'owner' | 'employee'),
        store_id: isSetup ? null : ((params[4] as string | null) ?? null),
        active: true,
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
    if (s.includes('LEFT JOIN stores')) {
      return {
        rows: users.map((u) => ({
          ...u,
          store_name: u.store_id === STORE_A ? 'Home Store' : null,
        })),
      };
    }
    if (s.includes('FROM users WHERE id = $1::uuid')) {
      return { rows: users.filter((u) => u.id === params[0]) };
    }
    if (s.includes('UPDATE users SET name = COALESCE')) {
      const user = users.find((u) => u.id === params[0]);
      if (!user) return { rows: [] };
      if (params[1] != null) user.name = params[1] as string;
      user.role = params[2] as 'owner' | 'employee';
      user.store_id = params[3] as string | null;
      user.active = params[4] as boolean;
      return { rows: [user] };
    }
    if (s.includes('SELECT id FROM stores WHERE id = $1::uuid')) {
      return {
        rows: [STORE_A, STORE_B].includes(params[0] as string)
          ? [{ id: params[0] }]
          : [],
      };
    }
    if (s.includes('SELECT id FROM stores WHERE code = $1')) {
      return { rows: params[0] === 'STORE-001' ? [{ id: STORE_A }] : [] };
    }
    throw new Error(`fake db: unhandled SQL: ${s}`);
  };
  const pool = { query, connect: async () => { throw new Error('no client'); } } as unknown as Pool;
  return { pool, users, sessions };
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
