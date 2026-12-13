import { Request, Response, NextFunction } from 'express';
import { Pool } from 'pg';
import { fail, uuid } from './http';

// Employees operate inventory only at assigned stores. Everything else is owner-only.
export function employeeAllowed(
  method: string,
  path: string,
  body: Record<string, unknown> = {},
) {
  if (method === 'GET')
    return /^\/(stores(?:\/[^/]+)?|products(?:\/[^/]+)?|dashboard\/summary|movements|invoices(?:\/[^/]+)?)$/.test(
      path,
    );
  if (method === 'POST' && path === '/movements')
    return [
      'receive',
      'waste',
      'damage',
      'expired',
      'shrinkage',
      'return',
    ].includes(String(body.type));
  return (
    (method === 'POST' &&
      /^\/(movements\/cycle-counts|invoices\/(scan|text|manual)|invoices\/[^/]+\/confirm)$/.test(
        path,
      )) ||
    (method === 'PATCH' && /^\/invoices\/[^/]+\/lines\/[^/]+$/.test(path))
  );
}
export function storeAccess(pool: Pool) {
  return (req: Request, _res: Response, next: NextFunction) => {
    (async () => {
      const user = req.user!;
      const path = req.path.replace(/\/$/, '') || '/';
      if (
        user.role === 'employee' &&
        !employeeAllowed(req.method, path, req.body)
      )
        fail(403, 'Owner permission required');
      if (
        user.role === 'manager' &&
        /^\/(billing|stores|catalog|products|vendors)/.test(path) &&
        req.method !== 'GET'
      )
        fail(403, 'Owner permission required');
      const given = [
        req.get('X-Store-ID'),
        req.query.storeId,
        req.body?.storeId,
      ].filter((v) => v !== undefined);
      for (const sid of given) uuid(sid);
      if (new Set(given).size > 1)
        fail(400, 'Store selection does not match request');
      let sid = given[0] as string | undefined;
      const storePath = path.match(/^\/stores\/([^/]+)/);
      if (storePath) {
        const id = uuid(storePath[1]);
        // The Stores screen manages multiple stores; its explicit path is authoritative.
        sid = id;
      }
      const resources: [RegExp, string][] = [
        [/^\/invoices\/([a-f0-9-]{36})(?:\/|$)/i, 'invoice_scans'],
        [/^\/ordering\/purchase-orders\/([^/]+)/, 'purchase_orders'],
        [/^\/promotions\/([^/]+)/, 'promotions'],
        [/^\/fuel\/tanks\/([^/]+)/, 'fuel_tanks'],
        [/^\/lottery\/packs\/([^/]+)/, 'lottery_packs'],
      ];
      for (const [pattern, table] of resources) {
        const match = path.match(pattern);
        if (!match) continue;
        const { rows } = await pool.query(
          `SELECT store_id FROM ${table} WHERE id=$1`,
          [uuid(match[1])],
        );
        if (!rows[0]) fail(404, 'Record not found');
        if (sid && sid !== rows[0].store_id)
          fail(403, 'Record belongs to another store');
        sid = rows[0].store_id;
      }
      if (req.body?.tankId) {
        const { rows } = await pool.query(
          'SELECT store_id FROM fuel_tanks WHERE id=$1',
          [uuid(req.body.tankId)],
        );
        if (!rows[0]) fail(404, 'Tank not found');
        if (sid && sid !== rows[0].store_id)
          fail(403, 'Tank belongs to another store');
        sid = rows[0].store_id;
      }
      const billing = path.match(/^\/billing\/([a-f0-9-]{36})$/i);
      if (billing) {
        if (sid && sid !== billing[1]) fail(403, 'Store mismatch');
        sid = billing[1];
      }
      const requiresStore =
        /^\/(products|dashboard|movements|invoices|commander|promotions|fuel|lottery\/packs|ordering\/(purchase-orders|suggest)|daily-closes|sales|reports|imports)/.test(
          path,
        );
      if (!sid && requiresStore) fail(400, 'Select a store first');
      if (sid) {
        if (user.role !== 'owner' && !user.storeIds.includes(sid))
          fail(403, 'You do not have access to this store');
        if (
          !(await pool.query('SELECT id FROM stores WHERE id=$1', [sid]))
            .rows[0]
        )
          fail(404, 'Store not found');
        if (requiresStore) {
          req.query.storeId = sid;
          if (req.body && typeof req.body === 'object') req.body.storeId = sid;
        }
      }
      if (req.body && path === '/movements/cycle-counts') {
        delete req.body.expectedQty;
        req.body.countedBy = user.email;
      }
    })().then(() => next(), next);
  };
}
