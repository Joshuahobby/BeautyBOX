"use client";

import Link from "next/link";
import { useState } from "react";
import { AccountError } from "@/components/account/AccountError";
import { useAccount } from "@/components/account/AccountProvider";
import { focusSoon } from "@/components/account/CodeField";
import { DeleteAccountDialog } from "@/components/account/DeleteAccountDialog";
import { Outcome } from "@/components/account/Outcome";
import { SignOutError } from "@/components/account/SignOutError";
import styles from "@/components/account/Account.module.css";
import { Button, ButtonLink } from "@/components/ui/Button";
import { Money } from "@/components/ui/Money";
import { TextField } from "@/components/ui/TextField";
import { api, ApiError } from "@/lib/api-client";
import { productImage } from "@/lib/product-imagery";
import { messages } from "@/messages";
import type { PublicProduct } from "@/modules/catalog/catalog";
import type { SavedAddress } from "@/modules/customers/addresses";
import type { Profile } from "@/modules/customers/identity";
import { AddressBook } from "./AddressBook";

export function AccountView({
  profile,
  addresses,
  favorites,
  google,
}: {
  profile: Profile;
  addresses: SavedAddress[];
  favorites: PublicProduct[];
  google: boolean;
}) {
  return (
    <div className={styles.stack}>
      <h1 className={styles.title}>Your account</h1>
      <section className={styles.section} aria-labelledby="account-orders">
        <h2 id="account-orders" className={styles.heading}>
          Orders
        </h2>
        <p className={styles.lead}>Follow an order, order again or add an order from another device.</p>
        <div className={styles.actions}>
          <ButtonLink href="/orders">See your orders</ButtonLink>
        </div>
      </section>
      <Details profile={profile} google={google} />
      <AddressBook initial={addresses} />
      <SignOut email={profile.email} />
      <Favorites initial={favorites} />
    </div>
  );
}

function Details({ profile, google }: { profile: Profile; google: boolean }) {
  const [name, setName] = useState(profile.displayName ?? "");
  const [nameError, setNameError] = useState<string | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [saves, setSaves] = useState(0);
  const [busy, setBusy] = useState(false);

  async function save(event: React.FormEvent) {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    setNameError(null);
    setError(null);
    try {
      const saved = await api<Profile>("/account/profile", { method: "PATCH", body: { displayName: name.trim() || null } });
      setName(saved.displayName ?? "");
      setSaves((n) => n + 1);
    } catch (e) {
      const field = e instanceof ApiError ? e.fieldErrors.find((f) => f.field === "displayName") : undefined;
      if (field) setNameError(field.message);
      else setError(e);
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className={styles.section} aria-labelledby="account-details">
      <h2 id="account-details" className={styles.heading}>
        Your details
      </h2>
      <div className={styles.itemMain}>
        <strong>{profile.email}</strong>
        <p>You sign in with this address{google && profile.googleConnected ? ", or with Google" : ""}. It cannot be changed here.</p>
      </div>
      <form className={styles.form} onSubmit={save} noValidate>
        <TextField
          id="account-name" label="Your name" optional autoComplete="name" maxLength={80} value={name} error={nameError}
          onChange={(event) => {
            setName(event.target.value);
            setSaves(0);
          }}
        />
        {saves > 0 && !busy && !error && !nameError ? (
          <Outcome key={saves}>
            <p role="status" className="label-text">
              Your name is saved.
            </p>
          </Outcome>
        ) : null}
        <AccountError error={error} next="/account" />
        <div className={styles.actions}>
          <Button type="submit" variant="secondary" busy={busy} busyLabel="Saving">
            Save name
          </Button>
        </div>
      </form>
    </section>
  );
}

const FAVORITES_SHOWN = 10;

function Favorites({ initial }: { initial: PublicProduct[] }) {
  const [products, setProducts] = useState(initial);
  const [all, setAll] = useState(initial.length <= FAVORITES_SHOWN);
  const shown = all ? products : products.slice(0, FAVORITES_SHOWN);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [status, setStatus] = useState("");

  async function remove(product: PublicProduct) {
    setBusy(product.id);
    setError(null);
    try {
      await api(`/account/favorites/${product.id}`, { method: "DELETE" });
      setProducts((now) => now.filter((item) => item.id !== product.id));
      setStatus(`${product.title} is removed from your favourites.`);
      focusSoon("account-favorites");
    } catch (e) {
      setError(e);
    } finally {
      setBusy(null);
    }
  }

  return (
    <section className={styles.section} aria-labelledby="account-favorites">
      <h2 id="account-favorites" tabIndex={-1} className={styles.heading}>
        Favourites
      </h2>
      <p role="status" className={status ? "label-text" : "visually-hidden"}>
        {status}
      </p>
      {products.length === 0 ? (
        <p className={styles.lead}>
          No favourites yet. Choose “Save to favourites” on a product page. <Link href="/shop">Shop products</Link>
        </p>
      ) : (
        <ul className={styles.list}>
          {shown.map((product) => {
            const image = productImage(product);
            const prices = product.variants.map((variant) => variant.priceRwf);
            const lowest = Math.min(...prices);
            return (
              <li key={product.id} className={styles.item}>
                {image ? <img className={styles.thumb} src={image.url} alt="" width={64} height={64} loading="lazy" /> : null}
                <div className={styles.itemMain}>
                  <h3 className={styles.itemTitle}>
                    <Link id={`favorite-${product.id}`} href={`/products/${product.slug}`}>
                      {product.title}
                    </Link>
                  </h3>
                  <p className="tabular">
                    {Math.max(...prices) === lowest ? null : "From "}
                    <Money amount={lowest} />
                    {product.variants.some((variant) => variant.isAvailable) ? null : ` · ${messages.product.outOfStock}`}
                  </p>
                </div>
                <Button variant="quiet" busy={busy === product.id} disabled={busy !== null} onClick={() => void remove(product)}>
                  Remove<span className="visually-hidden"> {product.title} from favourites</span>
                </Button>
              </li>
            );
          })}
        </ul>
      )}
      {products.length > shown.length ? (
        <Button
          variant="secondary"
          full
          onClick={() => {
            setAll(true);
            focusSoon(`favorite-${products[FAVORITES_SHOWN]!.id}`);
          }}
        >
          Show all favourites
        </Button>
      ) : null}
      <AccountError error={error} next="/account" />
    </section>
  );
}

function SignOut({ email }: { email: string }) {
  const { signOut } = useAccount();
  const [busy, setBusy] = useState<"here" | "everywhere" | null>(null);
  const [error, setError] = useState<unknown>(null);

  async function leave(scope?: "everywhere") {
    setBusy(scope ?? "here");
    setError(null);
    try {
      await signOut(scope);
    } catch (e) {
      setError(e);
      setBusy(null);
    }
  }

  return (
    <section className={styles.section} aria-labelledby="account-sign-out">
      <h2 id="account-sign-out" className={styles.heading}>
        Sign out
      </h2>
      <p className={styles.lead}>
        Your cart stays on this device. Orders in your account no longer open here until you sign in again, and order alerts on this
        device are turned off.
      </p>
      <div className={styles.actions}>
        <Button busy={busy === "here"} disabled={busy !== null} busyLabel="Signing out" onClick={() => void leave()}>
          Sign out
        </Button>
        <Button variant="secondary" busy={busy === "everywhere"} disabled={busy !== null} busyLabel="Signing out" onClick={() => void leave("everywhere")}>
          Sign out on all devices
        </Button>
        <DeleteAccountDialog email={email} />
      </div>
      <SignOutError error={error} />
    </section>
  );
}
