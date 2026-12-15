import { randomUUID } from "node:crypto";
import { testDatabase } from "./database";
import { hashPassword, createSession } from "../src/auth";
export async function fixture() {
  const database = await testDatabase(),
    q = database.pool.query.bind(database.pool);
  const ids = {
    company: randomUUID(),
    otherCompany: randomUUID(),
    store: randomUUID(),
    otherStore: randomUUID(),
    foreignStore: randomUUID(),
    product: randomUUID(),
    foreignProduct: randomUUID(),
    owner: randomUUID(),
    employee: randomUUID(),
    vendor: randomUUID(),
    foreignVendor: randomUUID(),
  };
  await q(
    "INSERT INTO companies(id,name) VALUES($1,'Audit Company'),($2,'Other Company')",
    [ids.company, ids.otherCompany],
  );
  await q(
    "INSERT INTO stores(id,code,name,company_id,is_home) VALUES($1,'AUDIT','Audit Test Store',$4,TRUE),($2,'SECOND','Second Audit Store',$4,FALSE),($3,'FOREIGN','Other Company Store',$5,FALSE)",
    [
      ids.store,
      ids.otherStore,
      ids.foreignStore,
      ids.company,
      ids.otherCompany,
    ],
  );
  await q(
    "INSERT INTO products(id,barcode,name,cost_cents,price_cents,company_id) VALUES($1,'049000050103','Audit Cola',100,199,$3),($2,'049000050103','Private Cola',200,299,$4)",
    [ids.product, ids.foreignProduct, ids.company, ids.otherCompany],
  );
  await q(
    "INSERT INTO product_stores(store_id,product_id,price_cents,par_qty) VALUES($1,$3,199,20),($2,$3,299,20),($4,$5,299,20)",
    [
      ids.store,
      ids.otherStore,
      ids.product,
      ids.foreignStore,
      ids.foreignProduct,
    ],
  );
  await q(
    "INSERT INTO movements(store_id,product_id,type,qty_delta,cost_cents) VALUES($1,$3,'receive',20,100),($2,$3,'receive',30,100),($4,$5,'receive',10,200)",
    [
      ids.store,
      ids.otherStore,
      ids.product,
      ids.foreignStore,
      ids.foreignProduct,
    ],
  );
  await q(
    "INSERT INTO suppliers(id,name,company_id) VALUES($1,'Audit Vendor',$3),($2,'Foreign Vendor',$4)",
    [ids.vendor, ids.foreignVendor, ids.company, ids.otherCompany],
  );
  await q(
    "INSERT INTO users(id,email,name,password_hash,role,store_id,company_id,is_platform_admin) VALUES($1,'owner@audit.test','Audit Owner',$4,'owner',NULL,$5,TRUE),($2,'employee@audit.test','Audit Employee',$4,'employee',$3,$5,FALSE)",
    [
      ids.owner,
      ids.employee,
      ids.store,
      await hashPassword("Isolated audit 123!"),
      ids.company,
    ],
  );
  return {
    ...database,
    ids,
    ownerToken: await createSession(database.pool, ids.owner),
    employeeToken: await createSession(database.pool, ids.employee),
  };
}
