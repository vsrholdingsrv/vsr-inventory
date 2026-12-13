import { Router, Request, Response, NextFunction } from 'express';
import { Pool } from 'pg';
import { z } from 'zod';
import { isPgForeignKeyViolation, withTransaction } from '../db';

const tankSchema = z.object({
  storeId: z.string().uuid(),
  grade: z.string().min(1).max(40),
  capacityGallons: z.number().positive(),
  currentGallons: z.number().min(0).default(0),
});

const deliverySchema = z.object({
  storeId: z.string().uuid(),
  tankId: z.string().uuid(),
  bolNumber: z.string().max(60).nullable().optional(),
  supplier: z.string().max(120).nullable().optional(),
  gallons: z.number().positive(),
  costCents: z.number().int().min(0),
});

const readingSchema = z.object({
  tankId: z.string().uuid(),
  gallons: z.number().min(0),
  source: z.enum(['gauge', 'delivery', 'adjustment']).default('gauge'),
});

export function fuelRouter(pool: Pool): Router {
  const router = Router();

  // GET /api/fuel/tanks?storeId= — tanks with their latest gauge reading.
  router.get(
    '/tanks',
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const storeId = String(req.query.storeId ?? '');
        if (!storeId) {
          res.status(400).json({ error: 'storeId is required' });
          return;
        }
        const { rows } = await pool.query(
          `SELECT t.*,
                (SELECT gallons FROM fuel_readings r
                  WHERE r.tank_id = t.id ORDER BY r.recorded_at DESC LIMIT 1) AS last_reading_gallons,
                (SELECT recorded_at FROM fuel_readings r
                  WHERE r.tank_id = t.id ORDER BY r.recorded_at DESC LIMIT 1) AS last_reading_at
           FROM fuel_tanks t WHERE t.store_id = $1::uuid ORDER BY t.grade`,
          [storeId],
        );
        res.json(rows);
      } catch (err) {
        next(err);
      }
    },
  );

  // POST /api/fuel/tanks — add a tank (grade is unique per store).
  router.post(
    '/tanks',
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const body = tankSchema.parse(req.body);
        const { rows } = await pool.query(
          `INSERT INTO fuel_tanks (store_id, grade, capacity_gallons, current_gallons)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (store_id, grade) DO NOTHING
         RETURNING *`,
          [body.storeId, body.grade, body.capacityGallons, body.currentGallons],
        );
        if (rows.length === 0) {
          res
            .status(409)
            .json({
              error: `A ${body.grade} tank already exists at this store`,
            });
          return;
        }
        res.status(201).json(rows[0]);
      } catch (err) {
        if (err instanceof z.ZodError) {
          res.status(400).json({ error: 'Invalid tank', details: err.issues });
          return;
        }
        if (isPgForeignKeyViolation(err)) {
          res.status(404).json({ error: 'Store not found' });
          return;
        }
        next(err);
      }
    },
  );

  // POST /api/fuel/deliveries — record a fuel delivery (BOL) and add the
  // gallons to the tank. The delivery is the audit trail; the tank level
  // is derived from deliveries + readings, not typed in twice.
  router.post(
    '/deliveries',
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const body = deliverySchema.parse(req.body);
        const result = await withTransaction(async (client) => {
          const { rows: tanks } = await client.query(
            `SELECT id, current_gallons, capacity_gallons FROM fuel_tanks WHERE id = $1::uuid`,
            [body.tankId],
          );
          if (tanks.length === 0)
            throw Object.assign(new Error('Tank not found'), { status: 404 });
          const tank = tanks[0];
          const newLevel = Number(tank.current_gallons) + body.gallons;
          if (newLevel > Number(tank.capacity_gallons)) {
            throw Object.assign(
              new Error(
                `Delivery of ${body.gallons} gal would overfill the tank (capacity ${tank.capacity_gallons} gal, currently ${tank.current_gallons} gal)`,
              ),
              { status: 400 },
            );
          }
          const { rows } = await client.query(
            `INSERT INTO fuel_deliveries
             (store_id, tank_id, bol_number, supplier, gallons, cost_cents)
           VALUES ($1, $2, $3, $4, $5, $6) RETURNING *`,
            [
              body.storeId,
              body.tankId,
              body.bolNumber ?? null,
              body.supplier ?? null,
              body.gallons,
              body.costCents,
            ],
          );
          await client.query(
            `UPDATE fuel_tanks SET current_gallons = $1, updated_at = now() WHERE id = $2::uuid`,
            [newLevel, body.tankId],
          );
          await client.query(
            `INSERT INTO fuel_readings (tank_id, gallons, source) VALUES ($1, $2, 'delivery')`,
            [body.tankId, newLevel],
          );
          return { delivery: rows[0], newLevel };
        }, pool);
        res.status(201).json(result);
      } catch (err) {
        if (err instanceof z.ZodError) {
          res
            .status(400)
            .json({ error: 'Invalid delivery', details: err.issues });
          return;
        }
        const status = (err as { status?: unknown }).status;
        if (err instanceof Error && typeof status === 'number') {
          res.status(status).json({ error: err.message });
          return;
        }
        next(err);
      }
    },
  );

  // POST /api/fuel/readings — record a gauge reading. Returns the
  // variance against the book level (negative = shrinkage / loss).
  router.post(
    '/readings',
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const body = readingSchema.parse(req.body);
        const result = await withTransaction(async (client) => {
          const { rows: tanks } = await client.query(
            `SELECT id, current_gallons FROM fuel_tanks WHERE id = $1::uuid`,
            [body.tankId],
          );
          if (tanks.length === 0)
            throw Object.assign(new Error('Tank not found'), { status: 404 });
          const bookLevel = Number(tanks[0].current_gallons);
          const { rows } = await client.query(
            `INSERT INTO fuel_readings (tank_id, gallons, source) VALUES ($1, $2, $3) RETURNING *`,
            [body.tankId, body.gallons, body.source],
          );
          await client.query(
            `UPDATE fuel_tanks SET current_gallons = $1, updated_at = now() WHERE id = $2::uuid`,
            [body.gallons, body.tankId],
          );
          return {
            reading: rows[0],
            bookLevelGallons: bookLevel,
            varianceGallons: Math.round((body.gallons - bookLevel) * 100) / 100,
          };
        }, pool);
        res.status(201).json(result);
      } catch (err) {
        if (err instanceof z.ZodError) {
          res
            .status(400)
            .json({ error: 'Invalid reading', details: err.issues });
          return;
        }
        if (
          err instanceof Error &&
          (err as { status?: unknown }).status === 404
        ) {
          res.status(404).json({ error: err.message });
          return;
        }
        next(err);
      }
    },
  );

  // GET /api/fuel/tanks/:id/history — deliveries + readings for one tank.
  router.get(
    '/tanks/:id/history',
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const [deliveries, readings] = await Promise.all([
          pool.query(
            `SELECT * FROM fuel_deliveries WHERE tank_id = $1::uuid ORDER BY delivered_at DESC LIMIT 20`,
            [req.params.id],
          ),
          pool.query(
            `SELECT * FROM fuel_readings WHERE tank_id = $1::uuid ORDER BY recorded_at DESC LIMIT 20`,
            [req.params.id],
          ),
        ]);
        res.json({ deliveries: deliveries.rows, readings: readings.rows });
      } catch (err) {
        next(err);
      }
    },
  );

  return router;
}
