import 'dotenv/config';
import { pool } from './db';
import { hashPassword } from './auth';
import { migrateDatabase } from './db/migrate';
import { z } from 'zod';
async function main() {
  const email = z.string().email().parse(process.env.OWNER_EMAIL).toLowerCase();
  const password = z
    .string()
    .min(12)
    .max(200)
    .parse(process.env.OWNER_PASSWORD);
  await migrateDatabase(pool);
  // CLI-only bootstrap; never exposes account creation to an anonymous browser.
  const { rows } = await pool.query(
    `INSERT INTO app_users(email,name,role,password_hash)
 SELECT $1,$2,'owner',$3 WHERE NOT EXISTS(SELECT 1 FROM app_users WHERE role='owner') RETURNING id`,
    [email, process.env.OWNER_NAME ?? 'Owner', await hashPassword(password)],
  );
  if (!rows.length)
    throw new Error('An owner already exists. Use account management.');
  console.log('Owner created. Sign in through the web app.');
}
main()
  .catch((e) => {
    console.error(e.message);
    process.exitCode = 1;
  })
  .finally(() => pool.end());
