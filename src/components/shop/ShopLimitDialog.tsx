"use client";

import { useState } from "react";
import { usePathname } from "next/navigation";
import { AlertDialog } from "radix-ui";
import { Store } from "lucide-react";
import { Button, ButtonLink } from "@/components/ui/Button";
import { useCart } from "@/components/cart/CartProvider";
import type { CartMarketplace } from "@/lib/types";
import { bagShopNames, isOverShopLimit, marketplaceBag, shopLimitCopy } from "./marketplace";
import styles from "./Shop.module.css";

/**
 * The recovery dialog for a bag with goods from more marketplace shops than one delivery
 * collects from (spec §7.2, DR-190): it names the shops in the bag and sends the shopper to the
 * cart, where a shop can be saved for later or removed. Nothing is undone or removed here.
 */
export function ShopLimitDialog({
  open,
  onOpenChange,
  bag,
  shopNames,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  bag: CartMarketplace;
  shopNames: readonly string[];
}) {
  const copy = shopLimitCopy(bag);
  return (
    <AlertDialog.Root open={open} onOpenChange={onOpenChange}>
      <AlertDialog.Portal>
        <AlertDialog.Overlay className={styles.dialogOverlay} />
        <AlertDialog.Content
          className={styles.dialog}
          onEscapeKeyDown={(event) => {
            // Escape closes this dialog only, not the side cart that may be open behind it.
            event.stopPropagation();
          }}
        >
          <AlertDialog.Title className={styles.dialogTitle}>{copy.title}</AlertDialog.Title>
          <AlertDialog.Description className={styles.dialogText}>{copy.body}</AlertDialog.Description>
          {shopNames.length > 0 ? (
            <>
              <p className={styles.dialogText}>Shops in your bag now:</p>
              <ul className={styles.dialogList}>
                {shopNames.map((name) => (
                  <li key={name}>
                    <Store size={16} aria-hidden="true" />
                    <span>{name}</span>
                  </li>
                ))}
              </ul>
            </>
          ) : null}
          <div className={styles.dialogActions}>
            <AlertDialog.Cancel asChild>
              <Button variant="secondary">Keep shopping</Button>
            </AlertDialog.Cancel>
            <ButtonLink href="/cart" onClick={() => onOpenChange(false)}>
              Review your cart
            </ButtonLink>
          </div>
        </AlertDialog.Content>
      </AlertDialog.Portal>
    </AlertDialog.Root>
  );
}

/**
 * Opens the shop-limit dialog at the moment an added item takes the bag over the limit, wherever
 * on the site the item was added. It is mounted only while the marketplace is open. The cart page
 * shows the same facts in the page itself, so the dialog stays closed there, and a bag that was
 * already over the limit when the page loaded does not interrupt the shopper.
 */
export function ShopLimitWatcher() {
  const { cart } = useCart();
  const pathname = usePathname();
  const bag = marketplaceBag(cart);
  const over = isOverShopLimit(bag);
  const count = bag?.thirdPartyShopCount ?? 0;
  const [seen, setSeen] = useState<{ loaded: boolean; count: number }>({ loaded: false, count: 0 });
  const [open, setOpen] = useState(false);

  // Derived during render (no effect): compare this bag with the one seen last time.
  const loaded = cart !== null;
  if (seen.loaded !== loaded || seen.count !== count) {
    setSeen({ loaded, count });
    if (seen.loaded && loaded && over && count > seen.count && pathname !== "/cart") setOpen(true);
  }
  if (!over && open) setOpen(false);

  if (!bag || !cart || !open) return null;
  return <ShopLimitDialog open onOpenChange={setOpen} bag={bag} shopNames={bagShopNames(cart.lines)} />;
}
