import { createCipheriv, randomBytes, randomUUID } from "node:crypto";
import { env, sql } from "./account-helpers";
import { test } from "./fixtures";

// Synthetic marketplace shops, written straight into the local TEST database (sql() refuses any other).
// Their addresses begin with "e2e-m3b2-"; a spec that makes one hides it again at its end.

const DAY_KEYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"] as const;
/** Minutes since midnight and the weekday key in Kigali (UTC+2, no daylight saving). */
export function kigaliNow() {
  const shifted = new Date(Date.now() + 2 * 3600_000);
  return { minutes: shifted.getUTCHours() * 60 + shifted.getUTCMinutes(), day: DAY_KEYS[shifted.getUTCDay()]! };
}

/**
 * The running server reads the real clock, so the cutoff checks set the cutoff itself: "00:00" for
 * "after cutoff" and "23:59" for "before cutoff", with shops open 00:00 to 23:59. That holds at
 * any minute except around Kigali midnight (23:58 to 00:01). A run that hits that window waits
 * for 00:02 (at most 4 minutes), with the test's time limit extended by the wait.
 */
export async function awayFromKigaliMidnight() {
  const waitMinutes = () => {
    const { minutes } = kigaliNow();
    return minutes < 2 ? 2 - minutes : minutes >= 23 * 60 + 58 ? 24 * 60 + 2 - minutes : 0;
  };
  const wait = waitMinutes();
  if (wait === 0) return;
  test.setTimeout(test.info().timeout + (wait + 1) * 60_000);
  while (waitMinutes() > 0) await new Promise((resolve) => setTimeout(resolve, 15_000));
}

/** Open all day, every day; with `closedToday`, shut today and tomorrow (5 open days so parseHours accepts it, safe across midnight). */
export function weekHours(closedToday = false) {
  const open = { opens: "00:00", closes: "23:59" };
  const week: Record<string, unknown> = { timezone: "Africa/Kigali" };
  const todayIdx = DAY_KEYS.indexOf(kigaliNow().day);
  const closed = closedToday ? new Set([DAY_KEYS[todayIdx]!, DAY_KEYS[(todayIdx + 1) % 7]!]) : new Set<string>();
  for (const day of DAY_KEYS) week[day] = closed.has(day) ? null : open;
  return week;
}

/** The server's own field format (AES-256-GCM, "v1.<iv>.<ciphertext>.<tag>"), so staff can read the destination. */
function sealField(plain: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", Buffer.from(env.DATA_ENCRYPTION_KEY!, "base64"), iv);
  const ciphertext = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  return ["v1", iv.toString("base64url"), ciphertext.toString("base64url"), cipher.getAuthTag().toString("base64url")].join(".");
}

export type Shop = {
  id: string;
  name: string;
  slug: string;
  authUserId: string;
  locationId: string;
  productSlug: string;
  productTitle: string;
  priceRwf: number;
  bio: string;
  contactEmail: string;
  payoutSealed: string;
};

/**
 * An approved marketplace shop with one published product in stock at its own pickup point, a seller
 * who can sign in, and a payout account that is old enough to pay to but not yet verified by staff.
 */
export async function makeShop(label: string, opts: { visible?: boolean; paused?: boolean; priceRwf?: number } = {}): Promise<Shop> {
  const tag = randomUUID().slice(0, 6).toUpperCase();
  const id = randomUUID();
  const authUserId = randomUUID();
  const name = `${label} ${tag}`;
  const slug = `e2e-m3b2-${label.toLowerCase().replace(/[^a-z0-9]+/g, "-")}-${tag.toLowerCase()}`;
  const priceRwf = opts.priceRwf ?? 12_000;
  const bio = `${name} sells synthetic test goods from Kimironko.`;
  const contactEmail = `shop-${tag.toLowerCase()}@example.test`;
  const payoutSealed = sealField("+250788000" + String(100 + Math.floor(Math.random() * 900)));
  await sql(
    `INSERT INTO commerce.sellers (id, name, is_active, type, status, slug, visible_to_shoppers, is_paused, neighborhood, bio, contact_email,
       payout_method, payout_destination_encrypted, payout_destination_masked, payout_account_holder_name, payout_account_updated_at)
     VALUES ($1, $2, true, 'THIRD_PARTY', 'APPROVED', $3, $4, $5, 'Kimironko', $6, $7,
       'MTN_MOMO_RWA', $8, '•••• ••• 042', 'Synthetic Holder', now() - interval '3 days')`,
    [id, name, slug, opts.visible ?? true, opts.paused ?? false, bio, contactEmail, payoutSealed],
  );
  await sql(`INSERT INTO commerce.seller_memberships (seller_id, auth_user_id, email, display_name) VALUES ($1, $2, $3, 'Synthetic seller')`, [
    id, authUserId, `${authUserId}@example.test`,
  ]);
  const [location] = await sql<{ id: string }>(
    `INSERT INTO commerce.dispatch_locations (seller_id, label, address_text, lat, lng, hours, parcel_rules, is_active, approval_state, data_origin)
     VALUES ($1, 'Shop counter', 'KG 11 Ave, Kimironko (synthetic)', -1.945, 30.065, $2::jsonb, '{}', true, 'APPROVED', 'SYNTHETIC_DEMO') RETURNING id`,
    [id, JSON.stringify(weekHours())],
  );
  const productSlug = `e2e-m3b2-balm-${tag.toLowerCase()}`;
  const productTitle = `Shea Balm ${tag}`;
  const [product] = await sql<{ id: string }>(
    `INSERT INTO commerce.products (seller_id, category_id, slug, brand, title, description, data_origin, moderation_state, publish_state, published_at, content_reviewed_at)
     SELECT $1, c.id, $2, 'Synthetic Goods', $3, 'A synthetic test balm. Not a real product.', 'SYNTHETIC_DEMO', 'APPROVED', 'PUBLISHED', now(), now()
     FROM commerce.categories c WHERE c.slug = 'makeup' RETURNING id`,
    [id, productSlug, productTitle],
  );
  const [variant] = await sql<{ id: string }>(
    `INSERT INTO commerce.variants (product_id, sku, attributes, price_rwf, parcel_class, sort_order) VALUES ($1, $2, '{}', $3, 'STANDARD', 0) RETURNING id`,
    [product!.id, `E2E-${tag}`, priceRwf],
  );
  const [lot] = await sql<{ id: string }>(
    `INSERT INTO commerce.inventory_lots (variant_id, location_id, ownership, is_vendor_managed, batch_reference, quantity_on_hand, review_state, data_origin)
     VALUES ($1, $2, 'OWNED', true, $3, 40, 'VERIFIED', 'SYNTHETIC_DEMO') RETURNING id`,
    [variant!.id, location!.id, `E2E-${tag}`],
  );
  await sql(
    `INSERT INTO commerce.inventory_movements (lot_id, type, on_hand_delta, reserved_delta, committed_delta, reason, actor_type)
     VALUES ($1, 'RECEIPT', 40, 0, 0, 'Synthetic test stock', 'SYSTEM')`,
    [lot!.id],
  );
  return { id, name, slug, authUserId, locationId: location!.id, productSlug, productTitle, priceRwf, bio, contactEmail, payoutSealed };
}
