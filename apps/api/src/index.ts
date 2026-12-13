import 'dotenv/config';
import express, { NextFunction, Request, Response } from 'express';
import cors from 'cors';
import { z } from 'zod';
import { authRouter, requireAuth, logAudit } from './auth';
import { storeAccess } from './access';
import { managementRouter, sendOrderEmail } from './routes/management';
import { importsRouter } from './routes/imports';
import { reportsRouter } from './routes/reports';
import { salesRouter } from './routes/sales';
import { Pool } from 'pg';
import { pool, requireDatabaseUrl } from './db';
import { migrateDatabase } from './db/migrate';
import { seedIfEmpty } from './seed';
import { productsRouter } from './routes/products';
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

export function createApp(database: Pool = pool, deliver = sendOrderEmail) {
  const app = express();

  app.use(
    cors({
      origin: (origin, done) => {
        const allowed = (
          process.env.WEB_ORIGINS ??
          'http://localhost:5173,http://127.0.0.1:5173'
        ).split(',');
        done(null, !origin || allowed.includes(origin));
      },
      credentials: true,
    }),
  );
  app.use(express.json({ limit: '10mb' }));

  app.get('/health', (_req: Request, res: Response) => {
    res.json({
      status: 'ok',
      service: 'vsr-inventory-api',
      commanderMode: 'simulated',
    });
  });

  app.use('/api', (_req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    next();
  });
  app.use('/api/auth', authRouter(database));
  app.use('/api', requireAuth(database), storeAccess(database));
  app.use('/api', (req, res, next) => {
    res.on('finish', () => {
      if (
        !['GET', 'HEAD', 'OPTIONS'].includes(req.method) &&
        res.statusCode < 400
      )
        void logAudit(database, {
          user: req.user,
          action: 'operation.completed',
          detail: `${req.method} ${req.path}`,
          storeId:
            typeof req.query.storeId === 'string' ? req.query.storeId : null,
        });
    });
    next();
  });
  app.use('/api', managementRouter(database, deliver));
  app.use('/api', salesRouter(database));
  app.use('/api/imports', importsRouter(database));
  app.use('/api/reports', reportsRouter(database));
  app.use('/api/products', productsRouter(database));
  app.use('/api/stores', storesRouter(database));
  app.use('/api/movements', movementsRouter(database));
  app.use('/api/commander', commanderRouter(database));
  app.use('/api/invoices', invoicesRouter(database));
  app.use('/api/dashboard', dashboardRouter(database));
  app.use('/api/promotions', promotionsRouter(database));
  app.use('/api/fuel', fuelRouter(database));
  app.use('/api/lottery', lotteryRouter(database));
  app.use('/api/ordering', orderingRouter(database));
  app.use('/api/daily-closes', dailyCloseRouter(database));
  app.use('/api/billing', billingRouter(database));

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
    if (err instanceof z.ZodError) {
      res.status(400).json({ error: 'Invalid input', details: err.issues });
      return;
    }
    const status = (err as Error & { status?: number }).status;
    if (
      status &&
      status >= 400 &&
      (status < 500 || status === 502 || status === 503)
    ) {
      res.status(status).json({ error: err.message });
      return;
    }
    const code = (err as Error & { code?: string }).code;
    if (code === '23505') {
      res.status(409).json({ error: 'This record already exists' });
      return;
    }
    if (code === '23503') {
      res
        .status(400)
        .json({ error: 'Referenced record does not exist or is still in use' });
      return;
    }
    if (code === '23514') {
      res
        .status(409)
        .json({ error: 'Invalid stock or quantity; reload and try again' });
      return;
    }
    if (code === '22P02') {
      res.status(400).json({ error: 'Invalid identifier' });
      return;
    }
    const bodyErr = err as Error & { type?: string };
    if (bodyErr.type === 'entity.too.large') {
      res.status(413).json({
        error:
          'That photo is too large to send. Try a closer shot of just the invoice, or a smaller photo.',
      });
      return;
    }
    // eslint-disable-next-line no-console
    console.error('[api] error', err);
    res.status(500).json({ error: 'Internal server error' });
  });

  return app;
}
export const app = createApp();

const PORT = Number(process.env.PORT ?? 4000);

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
      console.log(
        `[api] vsr-inventory-api listening on :${PORT} (commander: simulated)`,
      );
    });
  })();
}
