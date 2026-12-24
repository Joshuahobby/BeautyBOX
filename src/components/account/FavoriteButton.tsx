"use client";

import { usePathname } from "next/navigation";
import { useEffect, useState } from "react";
import { Heart } from "lucide-react";
import { useCart } from "@/components/cart/CartProvider";
import { Button } from "@/components/ui/Button";
import { api } from "@/lib/api-client";
import { signInHref } from "@/lib/shopper-account";
import { useAccount } from "./AccountProvider";
import { AccountError } from "./AccountError";

/** The product a guest wanted to keep, held in this tab only while they sign in. */
const PENDING = "bb_favorite_pending";

function takePending(productId: string): boolean {
  try {
    if (window.sessionStorage.getItem(PENDING) !== productId) return false;
    window.sessionStorage.removeItem(PENDING);
    return true;
  } catch {
    return false;
  }
}

/** "Save to favourites" on a product page. A guest signs in first and finds the product saved afterwards. */
export function FavoriteButton({ productId, title }: { productId: string; title: string }) {
  const { status } = useAccount();
  const { announce } = useCart();
  const pathname = usePathname();
  const [saved, setSaved] = useState<boolean | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);

  useEffect(() => {
    if (status !== "signed-in") return;
    let active = true;
    async function read() {
      try {
        if (takePending(productId)) {
          await api(`/account/favorites/${productId}`, { method: "PUT" });
          if (active) {
            setSaved(true);
            announce(`${title} is saved to your favourites.`);
          }
          return;
        }
        const { productIds } = await api<{ productIds: string[] }>("/account/favorites?view=ids");
        if (active) setSaved(productIds.includes(productId));
      } catch (e) {
        if (active) setError(e);
      }
    }
    void read();
    return () => {
      active = false;
    };
  }, [status, productId, title, announce]);

  if (status === "off") return null;

  async function toggle() {
    if (status !== "signed-in") {
      try {
        window.sessionStorage.setItem(PENDING, productId);
      } catch {
        // They can save it after signing in.
      }
      window.location.assign(signInHref(pathname));
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await api(`/account/favorites/${productId}`, { method: saved ? "DELETE" : "PUT" });
      setSaved(!saved);
      announce(saved ? `${title} is removed from your favourites.` : `${title} is saved to your favourites.`);
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <Button variant="secondary" full busy={busy} onClick={() => void toggle()}>
        <Heart size={18} aria-hidden="true" fill={saved ? "currentColor" : "none"} /> {saved ? "Remove from favourites" : "Save to favourites"}
      </Button>
      <AccountError error={error} next={pathname} />
    </>
  );
}
