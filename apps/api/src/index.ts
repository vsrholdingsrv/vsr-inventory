import 'dotenv/config';
import express, { NextFunction, Request, Response } from 'express';
import cors from 'cors';
import type { Pool } from 'pg';
import { checkoutRouter } from './routes/checkout';
import { pool, requireDatabaseUrl } from './db';
import { migrateDatabase } from './db/migrate';
import { seedIfEmpty } from './seed';
import { productsRouter } from './routes/products';
import { leadsRouter } from './routes/leads';
import { storesRouter } from './routes/stores';
import { movementsRouter } from './routes/movements';
import { commanderRouter } from './routes/commander';
import { invoicesRouter } from './routes/invoices';
import { dashboardRouter } from './routes/dashboard';
import { promotionsRouter } from './routes/promotions';
import { fuelRouter } from './routes/fuel';
import { lotteryRouter } from './routes/lottery';
import { orderingRouter } from './routes/ordering';
import { dailyCloseRouter } from './routes/dailyClose';
import { billingRouter } from './routes/billing';
import { authRouter } from './routes/auth';
import { reportsRouter } from './routes/reports';
import { importsRouter } from './routes/imports';
import {
  ownerOnlyWrites,
  requireAuth,
  requireManagerOrOwner,
  requireOwner,
  scopeEmployeeToStore,
} from './auth';

export function createApp(pool: Pool) {
const app = express();
app.disable('x-powered-by');
app.use((_req, res, next) => { res.setHeader('X-Content-Type-Options','nosniff'); res.setHeader('X-Frame-Options','DENY'); res.setHeader('Referrer-Policy','no-referrer'); next(); });

const allowedOrigins = new Set([
  'https://vsr-inventory-1.onrender.com',
  'https://vsrholdingsrv.github.io',
  ...(process.env.CORS_ORIGINS?.split(',').map((o) => o.trim()).filter(Boolean) ?? []),
]);
app.use(
  cors({
    origin(origin, callback) {
      if (!origin || allowedOrigins.has(origin) || /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin)) {
        callback(null, true);
      } else {
        callback(null, false);
      }
    },
  }),
);
app.use(express.json({ limit: '25mb' }) /* full-res scan photos arrive base64-encoded */);

app.get('/health', (_req: Request, res: Response) => {
  res.json({ status: 'ok', service: 'vsr-inventory-api', version: '0.8.10', build: (process.env.RENDER_GIT_COMMIT||process.env.GIT_COMMIT||'unknown').slice(0,7), reader: process.env.OPENAI_API_KEY ? "openai" : process.env.GOOGLE_VISION_API_KEY ? "vision" : "none", openaiConfigured: Boolean(process.env.OPENAI_API_KEY), visionConfigured: Boolean(process.env.GOOGLE_VISION_API_KEY), commanderMode: 'simulated' });

// Readiness: proves the database answers, unlike /health.
app.get('/health/ready', async (_req: Request, res: Response) => {
  try {
    await pool.query('SELECT 1');
    res.json({ status: 'ready', database: 'ok' });
  } catch {
    res.status(503).json({ status: 'not_ready', database: 'unavailable' });
  }
});
});

// Login + roles (v0.3.0): /api/auth carries its own gates (status,
// setup and login are public; user admin is owner-only inside the
// router). Every other /api route needs a live session; employees are
// scoped to their own store; billing, store writes and price-book
// management are owner-only.
const auth = requireAuth(pool);
const storeScope = scopeEmployeeToStore(pool);
// Price-book pull/import/push is manager-or-owner work (v0.3.1);
// ringing sales is not. Restock-all is a bulk demo op, same gate.
const managerPaths =
  (paths: string[]) =>
  (req: Request, res: Response, next: NextFunction) => {
    if (req.method === 'POST' && paths.includes(req.path)) {
      requireManagerOrOwner(req, res, next);
      return;
    }
    next();
  };

app.use('/api/auth', authRouter(pool));
app.use('/api/checkout', auth, storeScope, checkoutRouter(pool));
app.use('/api/leads', leadsRouter(pool));
app.use('/api/products', auth, storeScope, managerPaths(['/restock-all']), productsRouter(pool));
app.use('/api/stores', auth, storeScope, ownerOnlyWrites, storesRouter(pool));
app.use('/api/movements', auth, storeScope, movementsRouter(pool));
app.use('/api/commander', auth, storeScope, managerPaths(['/price-book/import', '/price-book/push']), commanderRouter(pool));
app.use('/api/invoices', auth, storeScope, invoicesRouter(pool));
app.use('/api/dashboard', auth, storeScope, dashboardRouter(pool));
app.use('/api/promotions', auth, storeScope, promotionsRouter(pool));
app.use('/api/fuel', auth, storeScope, fuelRouter(pool));
app.use('/api/lottery', auth, storeScope, lotteryRouter(pool));
app.use('/api/ordering', auth, storeScope, orderingRouter(pool));
app.use('/api/daily-closes', auth, storeScope, dailyCloseRouter(pool));
app.use('/api/billing', auth, requireOwner, billingRouter(pool));
app.use('/api/reports', auth, storeScope, reportsRouter(pool));
app.use('/api/imports', auth, storeScope, importsRouter(pool));

// 404 for unknown API routes.
app.use('/api', (_req: Request, res: Response) => {
  res.status(404).json({ error: 'Not found' });
});

// Central error handler: never leak stack traces to clients.
// An oversized body (entity.too.large) gets an honest 413, not a 500:
// before v0.1.13 a request over the body limit came back as "Internal
// server error", which is how a too-large invoice photo presented in
// the app (proven live 2026-11-30).
app.use((err: Error, _req: Request, res: Response, _next: NextFunction) => {
  const status=(err as {status?:number}).status;
  if(status && status>=400 && status<500){res.status(status).json({error:err.message});return;}
  if((err as {code?:string}).code==='23514') {res.status(409).json({error:'Stock or company mismatch; reload and check the selected store.'});return;}
  const bodyErr = err as Error & { type?: string };
  if (bodyErr.type === 'entity.too.large') {
    res.status(413).json({
      error: 'That photo is too large to send. Try a closer shot of just the invoice, or a smaller photo.',
    });
    return;
  }
  // eslint-disable-next-line no-console
  console.error('[api] error', err);
  res.status(500).json({ error: 'Internal server error' });
});

return app;
}
export const app = createApp(pool);

const PORT = Number(process.env.PORT ?? 3000);

if (require.main === module) {
  requireDatabaseUrl();
  (async () => {
    // Self-setup for fresh databases (e.g. Render Free, no shell):
    // create the tables, then seed the demo catalog only if empty.
    // Set AUTO_SETUP=false to skip this. Failures are logged, not fatal —
    // /health must still answer so a bad DB never takes the service down.
    if (process.env.AUTO_SETUP !== 'false') {
      try {
        await migrateDatabase(pool);
        const seeded = await seedIfEmpty(pool);
        // eslint-disable-next-line no-console
        console.log(`[api] startup setup done (seeded demo data: ${seeded})`);
      } catch (err) {
        // eslint-disable-next-line no-console
        console.error('[api] startup setup failed (continuing)', err);
      }
    }
    app.listen(PORT, () => {
      // eslint-disable-next-line no-console
      console.log(`[api] vsr-inventory-api listening on :${PORT} (commander: simulated)`);
    });
  })();
}
