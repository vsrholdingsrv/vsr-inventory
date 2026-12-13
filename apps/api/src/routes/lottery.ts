import { Router, Request, Response, NextFunction } from 'express';
import { Pool } from 'pg';
import { z } from 'zod';
import { isPgForeignKeyViolation, withTransaction } from '../db';

const gameSchema = z.object({
  gameNumber: z.string().min(1).max(40),
  name: z.string().min(1).max(120),
  ticketPriceCents: z.number().int().positive(),
  ticketsPerPack: z.number().int().positive(),
});

const packSchema = z.object({
  storeId: z.string().uuid(),
  gameId: z.string().uuid(),
  packNumber: z.string().min(1).max(40),
});

const sellSchema = z.object({
  tickets: z.number().int().positive(),
});

export function lotteryRouter(pool: Pool): Router {
  const router = Router();

  // GET /api/lottery/games — the games this service knows about.
  router.get(
    '/games',
    async (_req: Request, res: Response, next: NextFunction) => {
      try {
        const { rows } = await pool.query(
          `SELECT * FROM lottery_games ORDER BY game_number`,
        );
        res.json(rows);
      } catch (err) {
        next(err);
      }
    },
  );

  // POST /api/lottery/games — register a game (ticket price + pack size).
  router.post(
    '/games',
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const body = gameSchema.parse(req.body);
        const { rows } = await pool.query(
          `INSERT INTO lottery_games (game_number, name, ticket_price_cents, tickets_per_pack)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (game_number) DO NOTHING RETURNING *`,
          [
            body.gameNumber,
            body.name,
            body.ticketPriceCents,
            body.ticketsPerPack,
          ],
        );
        if (rows.length === 0) {
          res
            .status(409)
            .json({ error: `Game ${body.gameNumber} already exists` });
          return;
        }
        res.status(201).json(rows[0]);
      } catch (err) {
        if (err instanceof z.ZodError) {
          res.status(400).json({ error: 'Invalid game', details: err.issues });
          return;
        }
        next(err);
      }
    },
  );

  // GET /api/lottery/packs?storeId= — packs at a store with remaining tickets.
  router.get(
    '/packs',
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const storeId = String(req.query.storeId ?? '');
        if (!storeId) {
          res.status(400).json({ error: 'storeId is required' });
          return;
        }
        const { rows } = await pool.query(
          `SELECT p.*, g.game_number, g.name AS game_name,
                g.ticket_price_cents, g.tickets_per_pack,
                (g.tickets_per_pack - p.tickets_sold) AS tickets_remaining,
                (g.tickets_per_pack - p.tickets_sold) * g.ticket_price_cents AS remaining_value_cents,
                p.tickets_sold * g.ticket_price_cents AS sold_value_cents
           FROM lottery_packs p
           JOIN lottery_games g ON g.id = p.game_id
          WHERE p.store_id = $1::uuid
          ORDER BY p.status, p.activated_at DESC`,
          [storeId],
        );
        res.json(rows);
      } catch (err) {
        next(err);
      }
    },
  );

  // POST /api/lottery/packs — activate a pack at a store.
  router.post(
    '/packs',
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const body = packSchema.parse(req.body);
        const { rows } = await pool.query(
          `INSERT INTO lottery_packs (store_id, game_id, pack_number)
         VALUES ($1, $2, $3)
         ON CONFLICT (store_id, game_id, pack_number) DO NOTHING RETURNING *`,
          [body.storeId, body.gameId, body.packNumber],
        );
        if (rows.length === 0) {
          res
            .status(409)
            .json({ error: 'That pack is already active at this store' });
          return;
        }
        res.status(201).json(rows[0]);
      } catch (err) {
        if (err instanceof z.ZodError) {
          res.status(400).json({ error: 'Invalid pack', details: err.issues });
          return;
        }
        if (isPgForeignKeyViolation(err)) {
          res.status(404).json({ error: 'Store or game not found' });
          return;
        }
        next(err);
      }
    },
  );

  // POST /api/lottery/packs/:id/sell — record tickets sold from a pack.
  // Selling more than the pack holds is rejected, never silently capped.
  router.post(
    '/packs/:id/sell',
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const body = sellSchema.parse(req.body);
        const result = await withTransaction(async (client) => {
          const { rows } = await client.query(
            `SELECT p.*, g.tickets_per_pack, g.ticket_price_cents
             FROM lottery_packs p JOIN lottery_games g ON g.id = p.game_id
            WHERE p.id = $1::uuid`,
            [req.params.id],
          );
          if (rows.length === 0)
            throw Object.assign(new Error('Pack not found'), { status: 404 });
          const pack = rows[0];
          if (pack.status !== 'active') {
            throw Object.assign(
              new Error(`Pack is ${pack.status}, not active`),
              { status: 400 },
            );
          }
          const remaining =
            Number(pack.tickets_per_pack) - Number(pack.tickets_sold);
          if (body.tickets > remaining) {
            throw Object.assign(
              new Error(
                `Only ${remaining} tickets left in this pack, tried to sell ${body.tickets}`,
              ),
              { status: 400 },
            );
          }
          const { rows: updated } = await client.query(
            `UPDATE lottery_packs SET tickets_sold = tickets_sold + $1
            WHERE id = $2::uuid RETURNING *`,
            [body.tickets, req.params.id],
          );
          return {
            pack: updated[0],
            ticketsSold: Number(pack.tickets_sold) + body.tickets,
            soldValueCents:
              (Number(pack.tickets_sold) + body.tickets) *
              Number(pack.ticket_price_cents),
          };
        }, pool);
        res.json(result);
      } catch (err) {
        if (err instanceof z.ZodError) {
          res.status(400).json({ error: 'Invalid sale', details: err.issues });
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

  // POST /api/lottery/packs/:id/settle — close a pack. The settlement
  // value is what the sold tickets were worth; the owner reconciles it
  // against the cash drawer in the daily close.
  router.post(
    '/packs/:id/settle',
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const { rows } = await pool.query(
          `UPDATE lottery_packs SET status = 'settled', settled_at = now()
          WHERE id = $1::uuid AND status = 'active' RETURNING *`,
          [req.params.id],
        );
        if (rows.length === 0) {
          res.status(404).json({ error: 'Pack not found or not active' });
          return;
        }
        const { rows: valued } = await pool.query(
          `SELECT p.tickets_sold * g.ticket_price_cents AS sold_value_cents
           FROM lottery_packs p JOIN lottery_games g ON g.id = p.game_id
          WHERE p.id = $1::uuid`,
          [req.params.id],
        );
        res.json({
          pack: rows[0],
          soldValueCents: Number(valued[0]?.sold_value_cents ?? 0),
        });
      } catch (err) {
        next(err);
      }
    },
  );

  return router;
}
