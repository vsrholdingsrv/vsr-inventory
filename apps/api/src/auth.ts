import { createHash, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import type { NextFunction, Request, RequestHandler, Response } from 'express';
import type { Pool } from 'pg';
import { resolveStoreId } from './db';

/**
 * Login + roles (v0.3.0).
 *
 * Passwords: scrypt (Node built-in, no native dependency to break on
 * Render) with a per-user salt, stored as `scrypt$N$r$p$salt$hash`.
 * Sessions: opaque 32-byte random bearer tokens; only the SHA-256 hash
 * is stored, so a leaked sessions row cannot be replayed as a login.
 * Roles: 'owner' (every store, user admin, billing, store settings)
 * and 'employee' (tied to one store, day-to-day operations there).
 */

export type Role = 'owner' | 'manager' | 'employee';

export interface AuthUser {
  id: string;
  email: string;
  name: string;
  role: Role;
  /** Employee's store; null for an owner (every store in the company). */
  storeId: string | null;
  /** Tenancy (v0.8.0): the company this user belongs to. */
  companyId: string | null;
  /** Platform admin (the operator): may create new companies. */
  isPlatformAdmin?: boolean;
}

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      user?: AuthUser;
    }
  }
}

/* ------------------------------------------------------------- passwords */

const scryptAsync = promisify(scrypt) as (
  password: string,
  salt: Buffer,
  keylen: number,
  options: { N: number; r: number; p: number },
) => Promise<Buffer>;

const SCRYPT = { N: 16384, r: 8, p: 1, keylen: 64 } as const;

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const hash = await scryptAsync(password, salt, SCRYPT.keylen, SCRYPT);
  return [
    'scrypt',
    SCRYPT.N,
    SCRYPT.r,
    SCRYPT.p,
    salt.toString('base64'),
    hash.toString('base64'),
  ].join('$');
}

export async function verifyPassword(
  password: string,
  stored: string,
): Promise<boolean> {
  const parts = stored.split('$');
  if (parts.length !== 6 || parts[0] !== 'scrypt') return false;
  const N = Number(parts[1]);
  const r = Number(parts[2]);
  const p = Number(parts[3]);
  if (!Number.isInteger(N) || !Number.isInteger(r) || !Number.isInteger(p)) {
    return false;
  }
  const salt = Buffer.from(parts[4], 'base64');
  const expected = Buffer.from(parts[5], 'base64');
  if (salt.length === 0 || expected.length === 0) return false;
  const actual = await scryptAsync(password, salt, expected.length, {
    N,
    r,
    p,
  });
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

/* -------------------------------------------------------------- sessions */

export const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days

export function newSessionToken(): string {
  return randomBytes(32).toString('base64url');
}

export function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

export async function createSession(
  pool: Pool,
  userId: string,
): Promise<string> {
  const token = newSessionToken();
  const expiresAt = new Date(Date.now() + SESSION_TTL_MS);
  await pool.query(
    `INSERT INTO sessions (user_id, token_hash, expires_at) VALUES ($1, $2, $3)`,
    [userId, hashToken(token), expiresAt],
  );
  return token;
}

/* ------------------------------------------------------------ middleware */

/** Reject the request unless it carries a live session for an active user. */
export function requireAuth(pool: Pool): RequestHandler {
  return async (req: Request, res: Response, next: NextFunction) => {
    try {
      const header = req.header('authorization') ?? '';
      const token = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
      if (!token) {
        res.status(401).json({ error: 'Not signed in' });
        return;
      }
      const { rows } = await pool.query(
        `SELECT u.id, u.email, u.name, u.role, u.store_id, u.company_id, u.is_platform_admin
           FROM sessions s
           JOIN users u ON u.id = s.user_id
          WHERE s.token_hash = $1
            AND s.expires_at > now()
            AND u.active = TRUE`,
        [hashToken(token)],
      );
      if (rows.length === 0) {
        res.status(401).json({ error: 'Session expired — sign in again' });
        return;
      }
      const row = rows[0] as {
        id: string;
        email: string;
        name: string;
        role: Role;
        store_id: string | null;
        company_id: string | null;
        is_platform_admin: boolean;
      };
      req.user = {
        id: row.id,
        email: row.email,
        name: row.name,
        role: row.role,
        storeId: row.store_id,
        companyId: row.company_id,
        isPlatformAdmin: Boolean(row.is_platform_admin),
      };
      next();
    } catch (err) {
      next(err);
    }
  };
}

/** Owner-only gate. Run after requireAuth. */
export function requireOwner(req: Request, res: Response, next: NextFunction) {
  if (req.user?.role !== 'owner') {
    res.status(403).json({ error: 'Owner access only' });
    return;
  }
  next();
}

/** Platform-admin gate (creates companies). Run after requireAuth. */
export function requirePlatformAdmin(
  req: Request,
  res: Response,
  next: NextFunction,
) {
  if (!req.user?.isPlatformAdmin) {
    res.status(403).json({ error: 'Platform admin access only' });
    return;
  }
  next();
}

/** Owner-only for writes; reads pass through (e.g. the stores list). */
export function ownerOnlyWrites(
  req: Request,
  res: Response,
  next: NextFunction,
) {
  if (req.method === 'GET' || req.method === 'HEAD') {
    next();
    return;
  }
  requireOwner(req, res, next);
}

/**
 * Employee store scoping: if the request names a store (query or body
 * `storeId`, UUID or code) and it is not the employee's own store,
 * reject it. Owners pass through. Requests that name no store pass —
 * the web app always sends the employee's store, and GET /api/stores
 * only ever returns that one store to an employee.
 */
export function scopeEmployeeToStore(pool: Pool): RequestHandler {
  return async (req: Request, res: Response, next: NextFunction) => {
    try {
      const user = req.user;
      if (!user) {
        next();
        return;
      }
      const named =
        (typeof req.query.storeId === 'string' && req.query.storeId) ||
        (req.body && typeof req.body.storeId === 'string' && req.body.storeId) ||
        null;
      if (!named) {
        if(user.role !== 'owner') {
          if(!user.storeId){res.status(403).json({error:'No store assigned'});return;}
          req.query.storeId=user.storeId;
          if(req.body && typeof req.body==='object')req.body.storeId=user.storeId;
        }
        next();
        return;
      }
      if(typeof req.query.storeId==='string' && typeof req.body?.storeId==='string' && req.query.storeId!==req.body.storeId){res.status(400).json({error:'Conflicting store selections'});return;}
      if (user.role === 'owner') {
        // Tenancy: an owner reaches every store in their company —
        // and no store outside it.
        const resolved = await resolveStoreId(pool, named, user.companyId);
        if (!resolved) {
          res.status(404).json({ error: 'Store not found' });
          return;
        }
        next();
        return;
      }
      const resolved = await resolveStoreId(pool, named);
      if (resolved !== user.storeId) {
        res
          .status(403)
          .json({ error: 'You can only work in your own store' });
        return;
      }
      next();
    } catch (err) {
      next(err);
    }
  };
}

/* ------------------------------------------- manager role + isolation */

/** Manager-or-owner gate (price book, promotions admin). After requireAuth. */
export function requireManagerOrOwner(
  req: Request,
  res: Response,
  next: NextFunction,
) {
  if (req.user?.role !== 'owner' && req.user?.role !== 'manager') {
    res.status(403).json({ error: 'Manager or owner access only' });
    return;
  }
  next();
}

/** Owners reach every store; managers/employees only their own. */
export function canAccessStore(req: Request, storeId: string | null): boolean {
  const user = req.user;
  if (!user) return false;
  if (user.role === 'owner') return true;
  return storeId !== null && user.storeId === storeId;
}

export type StoreOwnedTable =
  | 'promotions'
  | 'purchase_orders'
  | 'invoice_scans'
  | 'fuel_tanks'
  | 'lottery_packs';

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * By-id store isolation (v0.3.1): for routes that act on one row
 * (/promotions/:id, /purchase-orders/:id/receive, ...), load the
 * row's store and reject managers/employees from another store.
 * A missing row passes through so the handler returns its own 404.
 * `source` says where the row id lives: a URL param or a body field.
 */
export function requireRowStore(
  pool: Pool,
  table: StoreOwnedTable,
  source: { param: string } | { bodyField: string },
): RequestHandler {
  return async (req: Request, res: Response, next: NextFunction) => {
    try {
      if (!req.user) {
        next();
        return;
      }
      const id =
        'param' in source
          ? req.params[source.param]
          : (req.body?.[source.bodyField] as string | undefined);
      if (!id || !UUID_RE.test(id)) {
        next();
        return;
      }
      const { rows } = await pool.query<{
        store_id: string;
        company_id: string | null;
      }>(
        `SELECT t.store_id, s.company_id
           FROM ${table} t
           JOIN stores s ON s.id = t.store_id
          WHERE t.id = $1::uuid`,
        [id],
      );
      if (rows.length > 0) {
        if (req.user.role === 'owner') {
          if (rows[0].company_id !== req.user.companyId) {
            res.status(404).json({ error: 'Not found' });
            return;
          }
        } else if (!canAccessStore(req, rows[0].store_id)) {
          res
            .status(403)
            .json({ error: 'You can only work in your own store' });
          return;
        }
      }
      next();
    } catch (err) {
      next(err);
    }
  };
}

/* ------------------------------------------------------------ audit log */

/**
 * Record a security/money-relevant action. Never throws into the
 * request path — an audit failure must not break sign-in or sales.
 */
export async function logAudit(
  pool: Pool,
  entry: {
    user?: AuthUser | null;
    email?: string | null;
    action: string;
    detail?: string | null;
    storeId?: string | null;
  },
): Promise<void> {
  try {
    await pool.query(
      `INSERT INTO audit_log (user_id, user_email, action, detail, store_id, company_id)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [
        entry.user?.id ?? null,
        entry.email ?? entry.user?.email ?? null,
        entry.action,
        entry.detail ?? null,
        entry.storeId ?? entry.user?.storeId ?? null,
        entry.user?.companyId ?? null,
      ],
    );
  } catch (err) {
    // eslint-disable-next-line no-console
    console.error('[audit] failed to record', entry.action, err);
  }
}
