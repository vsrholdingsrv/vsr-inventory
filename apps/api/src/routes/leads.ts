import { Router, Request, Response, NextFunction } from 'express';
import { Pool } from 'pg';
import { z } from 'zod';
import { requireAuth, requirePlatformAdmin } from '../auth';
import { sendMail } from '../mailer';

/**
 * leads.ts — website contact form (v0.8.1).
 *
 * The public website POSTs here directly; no email app needed on the
 * visitor's device. Submissions are stored and read by the platform
 * admin in the app (Leads tab). A honeypot field + per-IP throttle
 * keep bots out.
 */

const leadSchema = z.object({
  name: z.string().trim().min(1).max(200),
  store: z.string().trim().max(200).optional().default(''),
  email: z.string().trim().max(200).optional().default(''),
  phone: z.string().trim().max(50).optional().default(''),
  message: z.string().trim().min(1).max(5000),
  // Honeypot: real visitors never fill this; bots do.
  website: z.string().max(200).optional().default(''),
});

const submissions = new Map<string, { count: number; firstAt: number }>();
const LIMIT = 5;
const WINDOW_MS = 60 * 60 * 1000;

function throttled(ip: string): boolean {
  const entry = submissions.get(ip);
  if (!entry || Date.now() - entry.firstAt > WINDOW_MS) return false;
  return entry.count >= LIMIT;
}

function record(ip: string): void {
  const entry = submissions.get(ip);
  if (!entry || Date.now() - entry.firstAt > WINDOW_MS) {
    submissions.set(ip, { count: 1, firstAt: Date.now() });
  } else {
    entry.count += 1;
  }
}

export function leadsRouter(pool: Pool): Router {
  const router = Router();

  /** Public: website contact form. */
  router.post('/', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const parsed = leadSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: 'Please fill in your name and message.' });
        return;
      }
      const { name, store, email, phone, message, website } = parsed.data;
      if (website) {
        // Bot honeypot: pretend success, store nothing.
        res.status(201).json({ ok: true });
        return;
      }
      const ip = req.ip ?? 'unknown';
      if (throttled(ip)) {
        res.status(429).json({ error: 'Too many messages — please call us instead.' });
        return;
      }
      const saved = await pool.query(
        `INSERT INTO leads (name, store, email, phone, message)
         VALUES ($1, $2, $3, $4, $5) RETURNING id`,
        [name, store || null, email || null, phone || null, message],
      );
      record(ip);
      // Notify the owner; never fail the visitor's submission if mail
      // is not configured yet (Resend pending) or the provider refuses.
      void sendMail({
        to: process.env.LEADS_NOTIFY_EMAIL ?? 'vsrholdingsrv@gmail.com',
        subject: `New VSR Inventory website enquiry — ${name}`,
        text: [
          `Name: ${name}`,
          `Store: ${store || '(not given)'}`,
          `Email: ${email || '(not given)'}`,
          `Phone: ${phone || '(not given)'}`,
          '',
          message,
          '',
          'Reply to the sender directly; all enquiries are in the app Leads tab.',
        ].join('\n'),
      }).then(result => {
        // Correlate provider acceptance without logging the sender, recipient or message.
        console.info('[lead-notification]', saved.rows[0]?.id, result.sent ? 'accepted' : result.reason);
      });
      res.status(201).json({ ok: true });
    } catch (err) {
      next(err);
    }
  });

  /** Platform admin: read submissions in the app. */
  router.get('/', requireAuth(pool), requirePlatformAdmin, async (_req, res, next) => {
    try {
      const { rows } = await pool.query(
        `SELECT id, name, store, email, phone, message, created_at
           FROM leads ORDER BY created_at DESC LIMIT 200`,
      );
      res.json(rows);
    } catch (err) {
      next(err);
    }
  });

  return router;
}
