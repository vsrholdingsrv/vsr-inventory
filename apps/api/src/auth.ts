import {
  randomBytes,
  scrypt as scryptCallback,
  timingSafeEqual,
  createHash,
} from 'node:crypto';
import { promisify } from 'node:util';
import { Router, Request, Response, NextFunction } from 'express';
import { Pool } from 'pg';
import { z } from 'zod';
import { fail, route, uuid } from './http';

const scrypt = promisify(scryptCallback);
const digest = (value: string) =>
  createHash('sha256').update(value).digest('hex');
export async function hashPassword(password: string) {
  const salt = randomBytes(16).toString('hex');
  const key = (await scrypt(password, salt, 64)) as Buffer;
  return `${salt}:${key.toString('hex')}`;
}
export async function checkPassword(password: string, stored: string) {
  if (stored.startsWith('scrypt$'))
    return (await import('./legacyAuth')).verifyPassword(password, stored);
  const [salt, hex] = stored.split(':');
  const expected = Buffer.from(hex ?? '', 'hex');
  const actual = (await scrypt(password, salt || 'invalid', 64)) as Buffer;
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}
export interface User {
  id: string;
  name: string;
  email: string;
  role: 'owner' | 'manager' | 'employee';
  storeIds: string[];
  storeId?: string | null;
}
declare global {
  namespace Express {
    interface Request {
      user?: User;
      sessionToken?: string;
    }
  }
}
const passwordSchema = z.string().min(12).max(200);
const profileSchema = z.object({
  name: z.string().trim().min(1).max(120),
  email: z
    .string()
    .trim()
    .email()
    .max(200)
    .transform((v) => v.toLowerCase()),
  role: z.enum(['owner', 'manager', 'employee']),
  storeIds: z.array(z.string().uuid()).max(100).default([]),
});
const cookieOptions = () => ({
  httpOnly: true,
  secure: process.env.NODE_ENV === 'production',
  sameSite: (process.env.COOKIE_SAME_SITE === 'none' ? 'none' : 'lax') as
    | 'none'
    | 'lax',
  path: '/api',
  maxAge: 12 * 60 * 60 * 1000,
});
const csrf = (token: string) => digest(`csrf:${token}`);
export async function loadUser(pool: Pool, req: Request) {
  const token = req.headers.cookie
    ?.split(';')
    .map((v) => v.trim())
    .find((v) => v.startsWith('vsr_session='))
    ?.slice(12);
  if (!token || !/^[a-f0-9]{64}$/.test(token)) fail(401, 'Sign in required');
  const { rows } = await pool.query(
    `SELECT u.id,u.name,u.email,u.role, ARRAY(SELECT store_id::text FROM user_stores WHERE user_id=u.id) AS "storeIds"
 FROM app_sessions s JOIN app_users u ON u.id=s.user_id WHERE s.token_hash=$1 AND s.expires_at>now() AND u.active=TRUE`,
    [digest(token!)],
  );
  if (!rows[0]) fail(401, 'Session expired. Sign in again.');
  req.user = rows[0];
  req.sessionToken = token;
  if (
    !['GET', 'HEAD', 'OPTIONS'].includes(req.method) &&
    req.get('X-CSRF-Token') !== csrf(token!)
  )
    fail(403, 'Invalid request token');
}
export function requireAuth(pool: Pool) {
  return (req: Request, _res: Response, next: NextFunction) => {
    loadUser(pool, req).then(() => next(), next);
  };
}
export function ownerOnly(req: Request, _res: Response, next: NextFunction) {
  if (req.user?.role !== 'owner')
    return next(
      Object.assign(new Error('Owner permission required'), { status: 403 }),
    );
  next();
}

export function authRouter(pool: Pool) {
  const router = Router();
  router.use((req, res, next) => {
    res.on('finish', () => {
      if (req.method === 'GET') return;
      void import('./legacyAuth').then(({ logAudit }) =>
        logAudit(pool, {
          user: req.user,
          email:
            req.user?.email ??
            (typeof req.body?.email === 'string'
              ? req.body.email.slice(0, 200)
              : null),
          action:
            req.path === '/login'
              ? res.statusCode < 400
                ? 'auth.login'
                : 'auth.login_failed'
              : 'auth.change',
          detail: `${req.method} ${req.path} (${res.statusCode})`,
        }),
      );
    });
    next();
  });
  router.post(
    '/login',
    route(async (req, res) => {
      const { email, password } = z
        .object({
          email: z
            .string()
            .email()
            .max(200)
            .transform((v) => v.toLowerCase()),
          password: z.string().max(200),
        })
        .parse(req.body);
      const origin = req.get('Origin');
      const origins = (
        process.env.WEB_ORIGINS ?? 'http://localhost:5173,http://127.0.0.1:5173'
      ).split(',');
      if (origin && !origins.includes(origin)) fail(403, 'Origin not allowed');
      for (const key of [`ip:${req.ip}`, `email:${email}`]) {
        const { rows } = await pool.query(
          `INSERT INTO login_attempts(key,attempts) VALUES($1,1)
    ON CONFLICT(key) DO UPDATE SET attempts=CASE WHEN login_attempts.started_at<now()-interval '15 minutes' THEN 1 ELSE login_attempts.attempts+1 END,
    started_at=CASE WHEN login_attempts.started_at<now()-interval '15 minutes' THEN now() ELSE login_attempts.started_at END RETURNING attempts`,
          [digest(key)],
        );
        if (rows[0].attempts > 20)
          fail(429, 'Too many sign-in attempts. Try again in 15 minutes.');
      }
      const { rows } = await pool.query(
        'SELECT * FROM app_users WHERE email=$1 AND active=TRUE',
        [email],
      );
      const user = rows[0];
      const valid = await checkPassword(
        password,
        user?.password_hash ?? 'invalid:',
      );
      if (!user || !valid) fail(401, 'Email or password is incorrect');
      const token = randomBytes(32).toString('hex');
      await pool.query('DELETE FROM app_sessions WHERE expires_at<=now()');
      await pool.query(
        `INSERT INTO app_sessions(token_hash,user_id,expires_at) VALUES($1,$2,now()+interval '12 hours')`,
        [digest(token), user.id],
      );
      res.cookie('vsr_session', token, cookieOptions());
      res.json({ csrfToken: csrf(token) });
    }),
  );
  router.use(requireAuth(pool));
  router.get(
    '/me',
    route(async (req, res) =>
      res.json({ user: req.user, csrfToken: csrf(req.sessionToken!) }),
    ),
  );
  router.post(
    '/logout',
    route(async (req, res) => {
      await pool.query('DELETE FROM app_sessions WHERE token_hash=$1', [
        digest(req.sessionToken!),
      ]);
      const { maxAge, ...clearOptions } = cookieOptions();
      res.clearCookie('vsr_session', clearOptions);
      res.json({ ok: true });
    }),
  );
  router.post(
    '/password',
    route(async (req, res) => {
      const b = z
        .object({
          currentPassword: z.string().max(200),
          password: passwordSchema,
        })
        .parse(req.body);
      const { rows } = await pool.query(
        'SELECT password_hash FROM app_users WHERE id=$1',
        [req.user!.id],
      );
      if (!(await checkPassword(b.currentPassword, rows[0].password_hash)))
        fail(400, 'Current password is incorrect');
      await pool.query('UPDATE app_users SET password_hash=$1 WHERE id=$2', [
        await hashPassword(b.password),
        req.user!.id,
      ]);
      await pool.query(
        'DELETE FROM app_sessions WHERE user_id=$1 AND token_hash<>$2',
        [req.user!.id, digest(req.sessionToken!)],
      );
      res.json({ ok: true });
    }),
  );
  router.use(ownerOnly);
  router.get(
    '/audit',
    route(async (_req, res) => {
      const { rows } = await pool.query(
        `SELECT a.id,a.user_email AS email,a.action,a.detail,a.created_at AS "createdAt",s.name AS "storeName" FROM audit_log a LEFT JOIN stores s ON s.id=a.store_id ORDER BY a.created_at DESC LIMIT 200`,
      );
      res.json(rows);
    }),
  );
  router.get(
    '/users',
    route(async (_req, res) =>
      res.json(
        (
          await pool.query(
            `SELECT id,email,name,role,active,ARRAY(SELECT store_id::text FROM user_stores WHERE user_id=u.id) AS "storeIds" FROM app_users u ORDER BY name`,
          )
        ).rows,
      ),
    ),
  );
  router.post(
    '/users',
    route(async (req, res) => {
      const b = profileSchema
        .extend({ password: passwordSchema })
        .parse(req.body);
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const { rows } = await client.query(
          'INSERT INTO app_users(name,email,role,password_hash) VALUES($1,$2,$3,$4) RETURNING id',
          [b.name, b.email, b.role, await hashPassword(b.password)],
        );
        for (const sid of b.storeIds)
          await client.query(
            'INSERT INTO user_stores(user_id,store_id) VALUES($1,$2) ON CONFLICT DO NOTHING',
            [rows[0].id, sid],
          );
        await client.query('COMMIT');
        res.status(201).json({ id: rows[0].id });
      } catch (e) {
        await client.query('ROLLBACK');
        throw e;
      } finally {
        client.release();
      }
    }),
  );
  router.patch(
    '/users/:id',
    route(async (req, res) => {
      const id = uuid(req.params.id);
      if (id === req.user!.id)
        fail(
          400,
          'Use Change password for your own account; another owner must edit your permissions.',
        );
      const b = profileSchema
        .extend({ active: z.boolean(), password: passwordSchema.optional() })
        .parse(req.body);
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        await client.query(
          "SELECT id FROM app_users WHERE role='owner' ORDER BY id FOR UPDATE",
        );
        const { rows } = await client.query(
          'UPDATE app_users SET name=$1,email=$2,role=$3,active=$4 WHERE id=$5 RETURNING id',
          [b.name, b.email, b.role, b.active, id],
        );
        if (!rows[0]) fail(404, 'User not found');
        if (
          !(
            await client.query(
              "SELECT id FROM app_users WHERE role='owner' AND active=TRUE",
            )
          ).rows.length
        )
          fail(400, 'At least one active owner is required');
        if (b.password)
          await client.query(
            'UPDATE app_users SET password_hash=$1 WHERE id=$2',
            [await hashPassword(b.password), id],
          );
        await client.query('DELETE FROM user_stores WHERE user_id=$1', [id]);
        for (const sid of b.storeIds)
          await client.query(
            'INSERT INTO user_stores(user_id,store_id) VALUES($1,$2) ON CONFLICT DO NOTHING',
            [id, sid],
          );
        await client.query('DELETE FROM app_sessions WHERE user_id=$1', [id]);
        await client.query('COMMIT');
        res.json({ ok: true });
      } catch (e) {
        await client.query('ROLLBACK');
        throw e;
      } finally {
        client.release();
      }
    }),
  );
  return router;
}
export { logAudit, requireManagerOrOwner } from './legacyAuth';
export function requireRowStore(
  pool: Pool,
  table:
    | 'promotions'
    | 'purchase_orders'
    | 'invoice_scans'
    | 'fuel_tanks'
    | 'lottery_packs',
  source: { param: string } | { bodyField: string },
) {
  return route(async (req, _res, next) => {
    if (!req.user || req.user.role === 'owner') {
      next();
      return;
    }
    const id =
      'param' in source
        ? req.params[source.param]
        : req.body?.[source.bodyField];
    if (!id) {
      next();
      return;
    }
    const { rows } = await pool.query(
      'SELECT store_id FROM ' + table + ' WHERE id=$1',
      [uuid(id)],
    );
    if (rows[0] && !req.user.storeIds.includes(rows[0].store_id))
      fail(403, 'You do not have access to this store');
    next();
  });
}
