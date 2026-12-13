import { createApp } from '../src/index';
import { hashPassword } from '../src/auth';
import { testDatabase } from './database';
async function main() {
  const { pool } = await testDatabase();
  const hash = await hashPassword('Local preview 123!');
  await pool.query(
    `INSERT INTO app_users(email,name,role,password_hash) VALUES('owner@example.test','Preview Owner','owner',$1),('employee@example.test','Preview Employee','employee',$1)`,
    [hash],
  );
  const stores = (
    await pool.query(
      `INSERT INTO stores(code,name) VALUES('ONE','Demo Commerce Store'),('TWO','Demo Lakeside Store') RETURNING id`,
    )
  ).rows;
  await pool.query(
    `INSERT INTO user_stores(user_id,store_id) SELECT id,$1 FROM app_users WHERE role='employee'`,
    [stores[0].id],
  );
  const products = (
    await pool.query(
      `INSERT INTO products(barcode,name,cost_cents,price_cents) VALUES('049000050103','Coca-Cola 20oz',110,199),('611269991000','Red Bull 8.4oz',185,329) RETURNING id,price_cents,cost_cents`,
    )
  ).rows;
  for (const store of stores)
    for (const p of products) {
      await pool.query(
        'INSERT INTO product_stores(store_id,product_id,price_cents,par_qty,reorder_point,location) VALUES($1,$2,$3,24,8,$4)',
        [store.id, p.id, p.price_cents, 'Cooler 1'],
      );
      await pool.query(
        `INSERT INTO movements(store_id,product_id,type,qty_delta,cost_cents) VALUES($1,$2,'receive',20,$3)`,
        [store.id, p.id, p.cost_cents],
      );
    }
  await pool.query(
    `INSERT INTO suppliers(name,email,contact,phone) VALUES('Demo Beverage Vendor','vendor@example.test','Demo contact','555-0100')`,
  );
  createApp(pool, async () => '<preview-only@example.test>').listen(
    4000,
    '127.0.0.1',
    () =>
      console.log(
        'Isolated test API ready on 127.0.0.1:4000 (fake mail adapter).',
      ),
  );
}
main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
