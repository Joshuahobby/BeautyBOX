import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { parseEnv } from "node:util";
import pg from "pg";
import type { BrowserContext } from "@playwright/test";
import { appOrigin } from "./helpers";

const env = parseEnv(readFileSync(".env.test", "utf8"));
export async function catalogueSql(query: string, values: string[]) {
  const url = new URL(env.MIGRATION_DATABASE_URL!);
  if (env.APP_ENV !== "test" || url.pathname !== "/beautybox_test" || !["localhost", "127.0.0.1"].includes(url.hostname))
    throw new Error("Local TEST only");
  const client = new pg.Client({ connectionString: url.href });
  await client.connect();
  try { await client.query(query, values); } finally { await client.end(); }
}

/** A new approved seller, signed in through the TEST-only cookie. */
export async function signInCatalogueSeller(context: BrowserContext) {
  const user = randomUUID();
  const shop = randomUUID();
  await catalogueSql(`INSERT INTO commerce.sellers (id,name,is_active,type,status,slug,commission_bps_override)
    VALUES ($1,'Synthetic catalogue',true,'THIRD_PARTY','APPROVED',$2,1000)`, [shop, "catalogue-" + shop.slice(0,8)]);
  await catalogueSql(`INSERT INTO commerce.seller_memberships (seller_id,auth_user_id,email,display_name)
    VALUES ($1,$2,$3,'Synthetic seller')`, [shop,user,user+"@example.test"]);
  await catalogueSql(`INSERT INTO commerce.dispatch_locations (seller_id,label,address_text,lat,lng,parcel_rules,is_active,approval_state,data_origin)
    VALUES ($1,'Test','Synthetic',-1.94,30.06,'{}',true,'APPROVED','SYNTHETIC_DEMO')`, [shop]);
  await context.addCookies([{ name: "bb_test_vendor", value: user + ":aal1", url: appOrigin(), httpOnly: true, sameSite: "Lax" }]);
}
