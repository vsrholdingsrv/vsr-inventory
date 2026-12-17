import { Router, Request, Response, NextFunction } from 'express';
import { Pool } from 'pg';
import { z } from 'zod';
import { randomBytes } from 'node:crypto';
import {
  createSession,
  hashPassword,
  hashToken,
  logAudit,
  newSessionToken,
  requireAuth,
  requireOwner,
  requirePlatformAdmin,
  verifyPassword,
  type AuthUser,
  type Role,
} from '../auth';
import { isPgUniqueViolation, isUuid } from '../db';
import { appUrl, mailConfigured, sendMail } from '../mailer';

/**
 * /api/auth — login, first-run owner setup, and owner user admin.
 *
 * There is no default password and no public sign-up. When the users
 * table is empty, POST /setup creates the first owner (once — after
 * that it always refuses). The owner then creates employee accounts.
 */

const credentialsSchema = z.object({
  email: z.string().trim().toLowerCase().email(),
  password: z.string().min(1),
});

const setupSchema = credentialsSchema.extend({
  name: z.string().trim().min(1),
  password: z.string().min(8, 'Password must be at least 8 characters'),
});

const createUserSchema = setupSchema.extend({
  role: z.enum(['owner', 'manager', 'employee']),
  storeId: z.string().uuid().optional(),
});

const patchUserSchema = z.object({
  name: z.string().trim().min(1).optional(),
  role: z.enum(['owner', 'manager', 'employee']).optional(),
  storeId: z.string().uuid().nullable().optional(),
  active: z.boolean().optional(),
  // Owner-set password reset (no email recovery yet): sets a new
  // password and signs that person out everywhere.
  password: z.string().min(8).optional(),
});

interface UserRow {
  id: string;
  email: string;
  name: string;
  role: Role;
  store_id: string | null;
  company_id: string | null;
  is_platform_admin?: boolean;
  active: boolean;
  created_at: string;
  last_login_at: string | null;
  store_name?: string | null;
}

function publicUser(row: UserRow): AuthUser & { active: boolean } {
  return {
    id: row.id,
    email: row.email,
    name: row.name,
    role: row.role,
    storeId: row.store_id,
    companyId: row.company_id,
    isPlatformAdmin: Boolean(row.is_platform_admin),
    active: row.active,
  };
}

const USER_COLS =
  'id, email, name, role, store_id, company_id, is_platform_admin, active, created_at, last_login_at';

/* Login throttling: 10 failures per email in 15 minutes, then a pause.
   In-memory is fine for the single Render instance this runs on. */
const LOGIN_FAIL_LIMIT = 10;
const LOGIN_FAIL_WINDOW_MS = 15 * 60 * 1000;
const loginFailures = new Map<string, { count: number; firstAt: number }>();

function loginThrottled(email: string): boolean {
  const entry = loginFailures.get(email);
  if (!entry) return false;
  if (Date.now() - entry.firstAt > LOGIN_FAIL_WINDOW_MS) {
    loginFailures.delete(email);
    return false;
  }
  return entry.count >= LOGIN_FAIL_LIMIT;
}

function recordLoginFailure(email: string): void {
  const now = Date.now();
  const entry = loginFailures.get(email);
  if (!entry || now - entry.firstAt > LOGIN_FAIL_WINDOW_MS) {
    loginFailures.set(email, { count: 1, firstAt: now });
  } else {
    entry.count += 1;
  }
}

export function authRouter(pool: Pool): Router {
  const router = Router();
  const auth = requireAuth(pool);

  /** Does the app still need its first owner account? (public) */
  router.get('/status', async (_req: Request, res: Response, next: NextFunction) => {
    try {
      const { rows } = await pool.query<{ n: string }>(
        `SELECT COUNT(*) AS n FROM users`,
      );
      res.json({ needsSetup: Number(rows[0]?.n ?? 0) === 0 });
    } catch (err) {
      next(err);
    }
  });

  /** One-time first-run owner creation. Refuses once any user exists. */
  router.post('/setup', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const parsed = setupSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'Invalid input' });
        return;
      }
      const { name, email, password } = parsed.data;
      const { rows: existing } = await pool.query<{ n: string }>(
        `SELECT COUNT(*) AS n FROM users`,
      );
      if (Number(existing[0]?.n ?? 0) > 0) {
        res.status(409).json({ error: 'Owner account already set up — sign in instead' });
        return;
      }
      const passwordHash = await hashPassword(password);
      // First run creates the first company; its owner runs the platform.
      const { rows: companies } = await pool.query<{ id: string }>(
        `SELECT id FROM companies ORDER BY created_at LIMIT 1`,
      );
      let companyId = companies[0]?.id;
      if (!companyId) {
        const { rows: created } = await pool.query<{ id: string }>(
          `INSERT INTO companies (name) VALUES ('My Company') RETURNING id`,
        );
        companyId = created[0].id;
      }
      const { rows } = await pool.query<UserRow>(
        `INSERT INTO users (email, name, password_hash, role, store_id, company_id, is_platform_admin)
         VALUES ($1, $2, $3, 'owner', NULL, $4, TRUE)
         RETURNING ${USER_COLS}`,
        [email, name, passwordHash, companyId],
      );
      const user = rows[0];
      const token = await createSession(pool, user.id);
      await logAudit(pool, {
        user: publicUser(user),
        action: 'auth.setup',
        detail: 'Owner account created (first run)',
      });
      res.status(201).json({ token, user: publicUser(user) });
    } catch (err) {
      next(err);
    }
  });

  router.post('/login', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const parsed = credentialsSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: 'Enter your email and password' });
        return;
      }
      const { email, password } = parsed.data;
      if (loginThrottled(email)) {
        res
          .status(429)
          .json({ error: 'Too many failed sign-ins. Wait a few minutes and try again.' });
        return;
      }
      const { rows } = await pool.query<UserRow & { password_hash: string }>(
        `SELECT ${USER_COLS}, password_hash
           FROM users WHERE email = $1`,
        [email],
      );
      const row = rows[0];
      // Same answer for unknown email and wrong password.
      if (!row || !(await verifyPassword(password, row.password_hash))) {
        recordLoginFailure(email);
        await logAudit(pool, {
          email,
          action: 'auth.login_failed',
          detail: 'Wrong email or password',
        });
        res.status(401).json({ error: 'Wrong email or password' });
        return;
      }
      if (!row.active) {
        res
          .status(403)
          .json({ error: 'This account has been turned off. Ask the owner.' });
        return;
      }
      loginFailures.delete(email);
      await pool.query(`UPDATE users SET last_login_at = now() WHERE id = $1`, [row.id]);
      const token = await createSession(pool, row.id);
      await logAudit(pool, { user: publicUser(row), action: 'auth.login' });
      res.json({ token, user: publicUser(row) });
    } catch (err) {
      next(err);
    }
  });

  router.post('/logout', auth, async (req: Request, res: Response, next: NextFunction) => {
    try {
      const header = req.header('authorization') ?? '';
      const token = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
      if (token) {
        await pool.query(`DELETE FROM sessions WHERE token_hash = $1`, [hashToken(token)]);
      }
      res.json({ ok: true });
    } catch (err) {
      next(err);
    }
  });

  router.get('/me', auth, (req: Request, res: Response) => {
    res.json({ user: req.user });
  });

  /* ------------------------------------------------------ owner user admin */

  router.get('/users', auth, requireOwner, async (req, res, next) => {
    try {
      const { rows } = await pool.query<UserRow>(
        `SELECT u.id, u.email, u.name, u.role, u.store_id, u.company_id,
                u.is_platform_admin, u.active,
                u.created_at, u.last_login_at, s.name AS store_name,
                EXISTS (
                  SELECT 1 FROM auth_tokens t
                   WHERE t.user_id = u.id AND t.purpose = 'invite'
                     AND t.used_at IS NULL AND t.expires_at > now()
                ) AS pending_invite
           FROM users u
           LEFT JOIN stores s ON s.id = u.store_id
          WHERE u.company_id = $1::uuid
          ORDER BY u.role, u.name`,
        [req.user?.companyId],
      );
      res.json(
        rows.map((r) => ({
          ...publicUser(r),
          storeName: r.store_name ?? null,
          createdAt: r.created_at,
          lastLoginAt: r.last_login_at,
          pendingInvite: Boolean(
            (r as UserRow & { pending_invite?: boolean }).pending_invite,
          ),
        })),
      );
    } catch (err) {
      next(err);
    }
  });

  router.post('/users', auth, requireOwner, async (req, res, next) => {
    try {
      const parsed = createUserSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'Invalid input' });
        return;
      }
      const { name, email, password, role, storeId } = parsed.data;
      if (role !== 'owner' && !storeId) {
        res
          .status(400)
          .json({ error: `A ${role} must be assigned to a store` });
        return;
      }
      if (role !== 'owner') {
        const { rows: storeRows } = await pool.query(
          `SELECT id FROM stores WHERE id = $1::uuid AND company_id = $2::uuid`,
          [storeId, req.user?.companyId],
        );
        if (storeRows.length === 0) {
          res.status(404).json({ error: 'Store not found' });
          return;
        }
      }
      const passwordHash = await hashPassword(password);
      const { rows } = await pool.query<UserRow>(
        `INSERT INTO users (email, name, password_hash, role, store_id, company_id)
         VALUES ($1, $2, $3, $4, $5, $6)
         RETURNING ${USER_COLS}`,
        [email, name, passwordHash, role, role === 'owner' ? null : storeId, req.user?.companyId],
      );
      await logAudit(pool, {
        user: req.user,
        action: 'user.created',
        detail: `Created ${role} account for ${email}`,
        storeId: role === 'owner' ? null : storeId,
      });
      res.status(201).json(publicUser(rows[0]));
    } catch (err) {
      if (isPgUniqueViolation(err)) {
        res.status(409).json({ error: 'That email already has an account' });
        return;
      }
      next(err);
    }
  });

  router.patch('/users/:id', auth, requireOwner, async (req, res, next) => {
    try {
      if (!isUuid(req.params.id)) {
        res.status(404).json({ error: 'User not found' });
        return;
      }
      const parsed = patchUserSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'Invalid input' });
        return;
      }
      const { rows: currentRows } = await pool.query<UserRow>(
        `SELECT ${USER_COLS}
           FROM users WHERE id = $1::uuid AND company_id = $2::uuid`,
        [req.params.id, req.user?.companyId],
      );
      const current = currentRows[0];
      if (!current) {
        res.status(404).json({ error: 'User not found' });
        return;
      }
      const nextRole = parsed.data.role ?? current.role;
      const nextActive = parsed.data.active ?? current.active;
      const nextStoreId =
        nextRole === 'owner'
          ? null
          : parsed.data.storeId !== undefined
            ? parsed.data.storeId
            : current.store_id;
      if (nextRole !== 'owner' && !nextStoreId) {
        res
          .status(400)
          .json({ error: `A ${nextRole} must be assigned to a store` });
        return;
      }
      if (current.id === req.user?.id && (!nextActive || nextRole !== 'owner')) {
        res
          .status(400)
          .json({ error: 'You cannot turn off or demote your own owner account' });
        return;
      }
      // Never leave the business with no active owner.
      if (current.role === 'owner' && current.active && (nextRole !== 'owner' || !nextActive)) {
        const { rows: owners } = await pool.query<{ n: string }>(
          `SELECT COUNT(*) AS n FROM users
            WHERE role = 'owner' AND active = TRUE AND id <> $1::uuid
              AND company_id = $2::uuid`,
          [current.id, current.company_id],
        );
        if (Number(owners[0]?.n ?? 0) === 0) {
          res.status(400).json({ error: 'There must always be at least one active owner' });
          return;
        }
      }
      const { rows } = await pool.query<UserRow>(
        `UPDATE users
            SET name = COALESCE($2, name), role = $3, store_id = $4, active = $5
          WHERE id = $1::uuid
          RETURNING ${USER_COLS}`,
        [current.id, parsed.data.name ?? null, nextRole, nextStoreId, nextActive],
      );
      // Turning an account off ends its live sessions immediately.
      if (!nextActive) {
        await pool.query(`DELETE FROM sessions WHERE user_id = $1`, [current.id]);
      }
      // Owner password reset: new password + sign out everywhere.
      if (parsed.data.password) {
        const passwordHash = await hashPassword(parsed.data.password);
        await pool.query(`UPDATE users SET password_hash = $2 WHERE id = $1`, [
          current.id,
          passwordHash,
        ]);
        await pool.query(`DELETE FROM sessions WHERE user_id = $1`, [current.id]);
        await logAudit(pool, {
          user: req.user,
          action: 'user.password_reset',
          detail: `Reset password for ${current.email}`,
          storeId: nextStoreId,
        });
      }
      await logAudit(pool, {
        user: req.user,
        action: 'user.updated',
        detail: `Updated ${current.email}: role ${nextRole}, active ${nextActive}`,
        storeId: nextStoreId,
      });
      res.json(publicUser(rows[0]));
    } catch (err) {
      next(err);
    }
  });

  /** Recent activity + security events (owner only). */
  router.get('/audit', auth, requireOwner, async (req, res, next) => {
    try {
      const { rows } = await pool.query(
        `SELECT a.id, a.user_email, a.action, a.detail, a.created_at,
                s.name AS store_name
           FROM audit_log a
           LEFT JOIN stores s ON s.id = a.store_id
          WHERE a.company_id = $1::uuid
          ORDER BY a.created_at DESC
          LIMIT 200`,
        [req.user?.companyId],
      );
      res.json(
        rows.map((r) => ({
          id: r.id,
          email: r.user_email,
          action: r.action,
          detail: r.detail,
          storeName: r.store_name ?? null,
          createdAt: r.created_at,
        })),
      );
    } catch (err) {
      next(err);
    }
  });

  /* ---------------------------------- password recovery + invites */

  const RESET_TTL_MS = 60 * 60 * 1000; // 1 hour
  const INVITE_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 days

  async function issueToken(
    userId: string,
    purpose: 'reset' | 'invite',
    ttlMs: number,
  ): Promise<string> {
    const token = newSessionToken();
    // A fresh link kills older unused links for the same purpose.
    await pool.query(
      `UPDATE auth_tokens SET used_at = now()
        WHERE user_id = $1 AND purpose = $2 AND used_at IS NULL`,
      [userId, purpose],
    );
    await pool.query(
      `INSERT INTO auth_tokens (user_id, purpose, token_hash, expires_at)
       VALUES ($1, $2, $3, $4)`,
      [userId, purpose, hashToken(token), new Date(Date.now() + ttlMs)],
    );
    return token;
  }

  async function findToken(token: string, purpose: 'reset' | 'invite') {
    const { rows } = await pool.query(
      `SELECT t.id, t.user_id, t.expires_at, t.used_at,
              u.email, u.name, u.role, u.store_id, u.active
         FROM auth_tokens t
         JOIN users u ON u.id = t.user_id
        WHERE t.token_hash = $1 AND t.purpose = $2`,
      [hashToken(token), purpose],
    );
    const row = rows[0];
    if (!row || row.used_at || new Date(row.expires_at) <= new Date()) {
      return null;
    }
    return row;
  }

  const forgotSchema = z.object({
    email: z.string().trim().toLowerCase().email(),
  });

  /**
   * Forgot password (public). Always the same answer, whether or not
   * the email has an account — no account enumeration. When mail is
   * not connected yet the link simply is not emailed; the owner can
   * still reset from the Users tab.
   */
  router.post('/forgot', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const parsed = forgotSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: 'Enter your email' });
        return;
      }
      const { email } = parsed.data;
      const { rows } = await pool.query<UserRow>(
        `SELECT ${USER_COLS}
           FROM users WHERE email = $1`,
        [email],
      );
      const user = rows[0];
      if (user && user.active) {
        const token = await issueToken(user.id, 'reset', RESET_TTL_MS);
        const link = `${appUrl()}/?reset=${token}`;
        const mail = await sendMail({
          to: email,
          subject: 'Reset your VSR Inventory password',
          text: `Hi ${user.name},\n\nReset your VSR Inventory password here (link works once, expires in 1 hour):\n${link}\n\nIf you did not ask for this, ignore this email.`,
        });
        await logAudit(pool, {
          email,
          action: 'auth.reset_requested',
          detail: mail.sent
            ? 'Password reset link emailed'
            : 'Password reset requested (no email provider connected — link not sent)',
        });
      }
      res.json({
        ok: true,
        message:
          'If that email has an account, a reset link is on its way. It works once and expires in 1 hour.',
        mailConfigured: mailConfigured(),
      });
    } catch (err) {
      next(err);
    }
  });

  const tokenPasswordSchema = z.object({
    token: z.string().min(10),
    password: z.string().min(8),
  });

  /** What a reset/invite link is for (public, token-gated). */
  router.post('/token-info', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const token = typeof req.body?.token === 'string' ? req.body.token : '';
      for (const purpose of ['reset', 'invite'] as const) {
        const row = await findToken(token, purpose);
        if (row) {
          res.json({ valid: true, purpose, email: row.email, name: row.name });
          return;
        }
      }
      res.json({ valid: false });
    } catch (err) {
      next(err);
    }
  });

  /** Set a new password from a reset link (public, single-use). */
  router.post('/reset', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const parsed = tokenPasswordSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: 'Password must be at least 8 characters' });
        return;
      }
      const row = await findToken(parsed.data.token, 'reset');
      if (!row) {
        res.status(400).json({
          error: 'This reset link is invalid or expired. Ask for a new one.',
        });
        return;
      }
      const passwordHash = await hashPassword(parsed.data.password);
      await pool.query(`UPDATE users SET password_hash = $2 WHERE id = $1`, [
        row.user_id,
        passwordHash,
      ]);
      await pool.query(`UPDATE auth_tokens SET used_at = now() WHERE id = $1`, [
        row.id,
      ]);
      await pool.query(`DELETE FROM sessions WHERE user_id = $1`, [row.user_id]);
      await logAudit(pool, {
        email: row.email,
        action: 'auth.password_reset_link',
        detail: 'Password reset via emailed link; signed out everywhere',
      });
      res.json({ ok: true });
    } catch (err) {
      next(err);
    }
  });

  const inviteSchema = z.object({
    name: z.string().trim().min(1),
    email: z.string().trim().toLowerCase().email(),
    role: z.enum(['owner', 'manager', 'employee']),
    storeId: z.string().uuid().optional(),
  });

  async function sendInvite(user: UserRow, req: Request) {
    const token = await issueToken(user.id, 'invite', INVITE_TTL_MS);
    const link = `${appUrl()}/?invite=${token}`;
    const mail = await sendMail({
      to: user.email,
      subject: 'You are invited to VSR Inventory',
      text: `Hi ${user.name},\n\nYou have been invited to VSR Inventory as ${user.role === 'owner' ? 'an owner' : `a ${user.role}`}. Set your password here (link works once, expires in 7 days):\n${link}`,
    });
    await logAudit(pool, {
      user: req.user,
      action: 'user.invited',
      detail: `Invited ${user.email} as ${user.role}${mail.sent ? ' (email sent)' : ' (link to share — no email provider connected)'}`,
      storeId: user.store_id,
    });
    return {
    inviteLink: link,
    emailSent: mail.sent,
    ...(mail.sent ? {} : { emailError: { reason: mail.reason ?? 'unreachable', ...(mail.detail ? { detail: mail.detail } : {}) } }),
  };
  }

  /** Invite a person (owner). They set their own password. */
  router.post('/users/invite', auth, requireOwner, async (req, res, next) => {
    try {
      const parsed = inviteSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'Invalid input' });
        return;
      }
      const { name, email, role, storeId } = parsed.data;
      if (role !== 'owner' && !storeId) {
        res.status(400).json({ error: `A ${role} must be assigned to a store` });
        return;
      }
      if (role !== 'owner') {
        const { rows: storeRows } = await pool.query(
          `SELECT id FROM stores WHERE id = $1::uuid AND company_id = $2::uuid`,
          [storeId, req.user?.companyId],
        );
        if (storeRows.length === 0) {
          res.status(404).json({ error: 'Store not found' });
          return;
        }
      }
      // Unusable random password until they accept the invite.
      const passwordHash = await hashPassword(randomBytes(32).toString('hex'));
      const { rows } = await pool.query<UserRow>(
        `INSERT INTO users (email, name, password_hash, role, store_id, company_id, active)
         VALUES ($1, $2, $3, $4, $5, $6, FALSE)
         RETURNING ${USER_COLS}`,
        [email, name, passwordHash, role, role === 'owner' ? null : storeId, req.user?.companyId],
      );
      const { inviteLink, emailSent, emailError } = await sendInvite(rows[0], req);
      res.status(201).json({ ...publicUser(rows[0]), inviteLink, emailSent, ...(emailError ? { emailError } : {}) });
    } catch (err) {
      if (isPgUniqueViolation(err)) {
        res.status(409).json({ error: 'That email already has an account' });
        return;
      }
      next(err);
    }
  });

  /** Fresh invite link for someone who has not accepted yet (owner). */
  router.post('/users/:id/resend-invite', auth, requireOwner, async (req, res, next) => {
    try {
      if (!isUuid(req.params.id)) {
        res.status(404).json({ error: 'User not found' });
        return;
      }
      const { rows } = await pool.query<UserRow>(
        `SELECT ${USER_COLS}
           FROM users WHERE id = $1::uuid AND company_id = $2::uuid`,
        [req.params.id, req.user?.companyId],
      );
      const user = rows[0];
      if (!user) {
        res.status(404).json({ error: 'User not found' });
        return;
      }
      if (user.active) {
        res.status(400).json({
          error: 'This person already accepted and can sign in. Use Reset password instead.',
        });
        return;
      }
      const { inviteLink, emailSent, emailError } = await sendInvite(user, req);
      res.json({ inviteLink, emailSent, ...(emailError ? { emailError } : {}) });
    } catch (err) {
      next(err);
    }
  });

  /** Accept an invite: choose a password, account activates, signed in. */
  router.post('/accept-invite', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const parsed = tokenPasswordSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: 'Password must be at least 8 characters' });
        return;
      }
      const row = await findToken(parsed.data.token, 'invite');
      if (!row) {
        res.status(400).json({
          error: 'This invite link is invalid or expired. Ask the owner for a new one.',
        });
        return;
      }
      const passwordHash = await hashPassword(parsed.data.password);
      const { rows } = await pool.query<UserRow>(
        `UPDATE users SET password_hash = $2, active = TRUE, last_login_at = now()
          WHERE id = $1
          RETURNING ${USER_COLS}`,
        [row.user_id, passwordHash],
      );
      await pool.query(`UPDATE auth_tokens SET used_at = now() WHERE id = $1`, [
        row.id,
      ]);
      const token = await createSession(pool, row.user_id);
      await logAudit(pool, {
        user: publicUser(rows[0]),
        action: 'user.invite_accepted',
        detail: `${row.email} accepted the invite and set a password`,
      });
      res.json({ token, user: publicUser(rows[0]) });
    } catch (err) {
      next(err);
    }
  });

  /* --------------------------------------- companies (platform admin) */

  /** All companies on the platform (platform admin only). */
  router.get('/companies', auth, requirePlatformAdmin, async (_req, res, next) => {
    try {
      const { rows } = await pool.query(
        `SELECT c.id, c.name, c.created_at,
                (SELECT COUNT(*)::INTEGER FROM stores s WHERE s.company_id = c.id) AS stores,
                (SELECT COUNT(*)::INTEGER FROM users u WHERE u.company_id = c.id) AS users
           FROM companies c
          ORDER BY c.created_at`,
      );
      res.json(
        rows.map((r) => ({
          id: r.id,
          name: r.name,
          createdAt: r.created_at,
          stores: r.stores,
          users: r.users,
        })),
      );
    } catch (err) {
      next(err);
    }
  });

  const createCompanySchema = z.object({
    companyName: z.string().trim().min(1),
    ownerName: z.string().trim().min(1),
    ownerEmail: z.string().trim().toLowerCase().email(),
  });

  /**
   * Create a company and invite its owner (platform admin only).
   * The new owner sets their own password from the invite link,
   * then adds their stores and people. No public sign-up.
   */
  router.post('/companies', auth, requirePlatformAdmin, async (req, res, next) => {
    try {
      const parsed = createCompanySchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'Invalid input' });
        return;
      }
      const { companyName, ownerName, ownerEmail } = parsed.data;
      const { rows: companies } = await pool.query<{ id: string; name: string }>(
        `INSERT INTO companies (name) VALUES ($1) RETURNING id, name`,
        [companyName],
      );
      const company = companies[0];
      const passwordHash = await hashPassword(randomBytes(32).toString('hex'));
      const { rows } = await pool.query<UserRow>(
        `INSERT INTO users (email, name, password_hash, role, store_id, company_id, active)
         VALUES ($1, $2, $3, 'owner', NULL, $4, FALSE)
         RETURNING ${USER_COLS}`,
        [ownerEmail, ownerName, passwordHash, company.id],
      );
      const { inviteLink, emailSent, emailError } = await sendInvite(rows[0], req);
      await logAudit(pool, {
        user: req.user,
        action: 'company.created',
        detail: `Created company ${companyName}, invited owner ${ownerEmail}`,
      });
      res.status(201).json({
        company,
        owner: publicUser(rows[0]),
        inviteLink,
        emailSent,
      ...(emailError ? { emailError } : {}),
      });
    } catch (err) {
      if (isPgUniqueViolation(err)) {
        res.status(409).json({ error: 'That email already has an account' });
        return;
      }
      next(err);
    }
  });

  return router;
}
