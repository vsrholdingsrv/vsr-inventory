import { it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { testDatabase } from './database';
import { hashPassword as oldHash } from '../src/legacyAuth';
import { checkPassword } from '../src/auth';

it('migrates legacy accounts and preserves password, history, and later permission revocation', async () => {
  const { db } = await testDatabase();
  try {
    const sid = '20000000-0000-4000-8000-000000000001',
      uid = '10000000-0000-4000-8000-000000000001';
    await db.query(
      "INSERT INTO stores(id,code,name) VALUES($1,'OLD','Existing store')",
      [sid],
    );
    await db.query(
      "INSERT INTO users(id,email,name,password_hash,role,store_id) VALUES($1,'old@example.test','Existing manager',$2,'manager',$3)",
      [uid, await oldHash('Existing password 123!'), sid],
    );
    await db.exec(
      "DELETE FROM app_migrations WHERE name='legacy-accounts-v06'",
    );
    const schema = readFileSync(
      resolve(__dirname, '../src/db/schema.sql'),
      'utf8',
    ).replace('CREATE EXTENSION IF NOT EXISTS pgcrypto;', '');
    await db.exec(schema);
    const row = (
      await db.query<{ password_hash: string; role: string }>(
        'SELECT * FROM app_users WHERE id=$1',
        [uid],
      )
    ).rows[0];
    expect(row.role).toBe('manager');
    expect(
      await checkPassword('Existing password 123!', row.password_hash),
    ).toBe(true);
    expect(
      (await db.query('SELECT * FROM user_stores WHERE user_id=$1', [uid]))
        .rows,
    ).toHaveLength(1);
    await db.query('DELETE FROM user_stores WHERE user_id=$1', [uid]);
    await db.query('UPDATE app_users SET active=FALSE WHERE id=$1', [uid]);
    await db.exec(schema);
    expect(
      (await db.query('SELECT * FROM user_stores WHERE user_id=$1', [uid]))
        .rows,
    ).toHaveLength(0);
    expect(
      (
        await db.query<{ active: boolean }>(
          'SELECT active FROM app_users WHERE id=$1',
          [uid],
        )
      ).rows[0].active,
    ).toBe(false);
  } finally {
    await db.close();
  }
}, 30000);
