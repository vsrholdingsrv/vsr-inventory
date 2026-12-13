import { PGlite } from '@electric-sql/pglite';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { Pool } from 'pg';
export async function testDatabase() {
  const db = new PGlite();
  const schema = readFileSync(
    resolve(__dirname, '../src/db/schema.sql'),
    'utf8',
  ).replace('CREATE EXTENSION IF NOT EXISTS pgcrypto;', '');
  await db.exec(schema);
  await db.exec(schema);
  let tail = Promise.resolve();
  const pool = {
    query: (sql: string, params?: unknown[]) => db.query(sql, params),
    connect: async () => {
      const previous = tail;
      let release!: () => void;
      tail = new Promise<void>((r) => {
        release = r;
      });
      await previous;
      return {
        query: (sql: string, params?: unknown[]) => db.query(sql, params),
        release,
      };
    },
  } as unknown as Pool;
  return { db, pool };
}
