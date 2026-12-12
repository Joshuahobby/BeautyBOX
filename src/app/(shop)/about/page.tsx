import type { Metadata } from "next";
import Link from "next/link";
import theme from "@/components/market/theme.module.css";
import { beautybox, businessContact } from "@/content/beautybox";
import { activeDepartments } from "@/content/marketplace";
import { loadMarket } from "@/modules/catalog/storefront";
import { serverEnv } from "@/server/env";
import { Hero, Rings, Shelves, Steps, type ShelfDept } from "./Story";
import styles from "./about.module.css";

export const metadata: Metadata = {
  title: "About BeautyBOX",
  description:
    "Meet BeautyBOX, a beauty and personal-care shop in Kigali with guest checkout and delivery totals shown before you pay.",
};

const STEPS = [
  {
    word: "Basket",
    title: "Fill your basket",
    body: "Browse by department or search for a product. Choose a shade or size when a product offers one.",
  },
  {
    word: "Pin",
    title: "Check out as a guest",
    body: "No account needed: just your name and phone number. Confirm your delivery pin and see the fee beside your products.",
  },
  {
    word: "Approve",
    title: "Approve on your phone",
    body: "Choose an available mobile-money network and approve the payment request on your phone. We never ask for your wallet PIN.",
  },
];

// The About page as a scroll story (scroll-craft): title, shelves, ordering, delivery,
// promises, and the shop. Brief: docs/design-explorations/about-story/BRIEF.md.
export default async function AboutPage() {
  const env = serverEnv();
  const items = await loadMarket().catch(() => []);
  const depts: ShelfDept[] = activeDepartments(items).map((d) => {
    const types = [
      ...new Set(items.filter((i) => i.dept === d.id).map((i) => i.type)),
    ].slice(0, 3);
    return {
      label: d.label,
      href: "/shop?category=" + d.categorySlug,
      img: d.img,
      tint: theme[d.tint] ?? "",
      types,
    };
  });
  // The rings show the straight-line distance bands, so they appear only where checkout
  // prices delivery by those bands.
  const bands = env.ROUTING_PROVIDER === "bands";

  return (
    <div className={styles.story}>
      <Hero
        headline={beautybox.headline}
        intro="Skincare, makeup, haircare and everyday essentials from our shop in Kigali, delivered to your door."
      />
      <Shelves
        heading="One shop, one basket"
        body="Our own stock and products from suppliers we work with, on one set of shelves. We handle the basket and the delivery, so you never coordinate with separate sellers."
        depts={depts}
      />
      <Steps heading="Ordering takes three steps" steps={STEPS} />
      {bands ? (
        <Rings shopLabel="Silverback Mall, Kicukiro" />
      ) : (
        <section className={styles.ringsPlain} aria-labelledby="about-delivery">
          <div className={styles.wrap}>
            <h2 id="about-delivery" className={styles.h2}>
              Delivered from our shop
            </h2>
            <p className={styles.lede}>{beautybox.locationBody}</p>
          </div>
        </section>
      )}
      <section className={styles.promises} aria-labelledby="about-promises">
        <div className={styles.wrap}>
          <h2 id="about-promises" className={styles.h2}>
            What you can count on
          </h2>
          <dl className={styles.ledger}>
            <div>
              <dt>Your total first</dt>
              <dd>
                Your products and the delivery fee are shown together before you
                pay, so there is no surprise.
              </dd>
            </div>
            <div>
              <dt>Your wallet PIN</dt>
              <dd>
                You approve payment on your own phone. BeautyBOX never asks for
                your PIN.
              </dd>
            </div>
            <div>
              <dt>Your order page</dt>
              <dd>
                A private page shows your order&rsquo;s progress once payment is
                verified. Keep the link to yourself.
              </dd>
            </div>
            <div>
              <dt>Returns</dt>
              <dd>
                Changed your mind? Contact us within seven days of delivery for
                an unused, unopened item in its original packaging. Opened
                cosmetics can&rsquo;t be returned for a change of mind.
              </dd>
            </div>
            <div>
              <dt>Help</dt>
              <dd>
                Call{" "}
                <a href={"tel:" + businessContact.phone.replace(/\s/g, "")}>
                  {businessContact.phone}
                </a>{" "}
                or email{" "}
                <a href={"mailto:" + businessContact.email}>
                  {businessContact.email}
                </a>
                , {businessContact.hours}.
              </dd>
            </div>
          </dl>
        </div>
      </section>
      <section className={styles.close} aria-labelledby="shop-location">
        <div className={styles.closeInner}>
          <h2 id="shop-location" className={styles.closeTitle}>
            {beautybox.locationHeading}
          </h2>
          <p className={styles.address}>{beautybox.location}</p>
          <p className={styles.closeLine}>
            Everything on our shelves is ready to order.{" "}
            <Link href="/shop">Explore the shop</Link>, read about{" "}
            <Link href="/help/delivery-returns">delivery and returns</Link>, or{" "}
            <Link href="/help">visit our help centre</Link>.
          </p>
        </div>
      </section>
    </div>
  );
}
