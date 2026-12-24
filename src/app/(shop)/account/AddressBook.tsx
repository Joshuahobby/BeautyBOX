"use client";

import { useRef, useState } from "react";
import { LocateFixed, MapPin } from "lucide-react";
import { AccountError } from "@/components/account/AccountError";
import { focusSoon } from "@/components/account/CodeField";
import styles from "@/components/account/Account.module.css";
import { Button } from "@/components/ui/Button";
import { TextAreaField, TextField } from "@/components/ui/TextField";
import { api, ApiError, newIdempotencyKey } from "@/lib/api-client";
import { KIGALI_ZONES } from "@/lib/kigali-zones";
import { displayRwandaPhone, toCanonicalRwandaPhone } from "@/lib/phone-input";
import type { Point } from "@/lib/types";
import { messages } from "@/messages";
import type { SavedAddress } from "@/modules/customers/addresses";
import { DeliveryZonePicker } from "../checkout/LocationControls";

const MAX_ADDRESSES = 5;
const zoneAt = (point: Point | null) =>
  point ? (KIGALI_ZONES.find((zone) => Math.abs(zone.point.lat - point.lat) < 1e-5 && Math.abs(zone.point.lng - point.lng) < 1e-5) ?? null) : null;

/** The server's field names and the form's own inputs. */
const FIELD_IDS: Record<string, string> = {
  label: "address-label",
  "recipient.name": "address-name",
  "recipient.phone": "address-phone",
  "recipient.landmark": "address-landmark",
  "recipient.instructions": "address-instructions",
  destination: "address-locate",
};

function AddressForm({
  address,
  first,
  onSaved,
  onClose,
}: {
  address: SavedAddress | null;
  first: boolean;
  onSaved: (saved: SavedAddress) => void;
  onClose: () => void;
}) {
  const [label, setLabel] = useState(address?.label ?? (first ? "Home" : ""));
  const [name, setName] = useState(address?.recipient.name ?? "");
  const [phone, setPhone] = useState(address ? displayRwandaPhone(address.recipient.phone) : "");
  const [landmark, setLandmark] = useState(address?.recipient.landmark ?? "");
  const [instructions, setInstructions] = useState(address?.recipient.instructions ?? "");
  const [point, setPoint] = useState<Point | null>(address?.destination ?? null);
  const [where, setWhere] = useState(address ? "The saved location is kept. Choose another one below to change it." : "");
  const [locating, setLocating] = useState(false);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  const key = useRef<string | null>(null);
  const intent = useRef(0);

  function show(next: Record<string, string>) {
    setErrors(next);
    const id = Object.values(FIELD_IDS).find((field) => next[field]);
    if (id) window.requestAnimationFrame(() => document.getElementById(id)?.focus());
    return id !== undefined;
  }

  const clear = (id: string) => setErrors((before) => ({ ...before, [id]: "" }));

  /** A corrected field loses its error at once. */
  function edit(set: (value: string) => void, id: string, value: string) {
    set(value);
    clear(id);
  }

  function locate() {
    const mine = ++intent.current;
    if (!("geolocation" in navigator)) return setWhere(messages.checkout.locationUnavailable);
    setLocating(true);
    navigator.geolocation.getCurrentPosition(
      ({ coords }) => {
        if (mine !== intent.current) return;
        setLocating(false);
        setPoint({ lat: Math.round(coords.latitude * 1e6) / 1e6, lng: Math.round(coords.longitude * 1e6) / 1e6 });
        setWhere("Location set to where you are now.");
        clear("address-locate");
      },
      (failure) => {
        if (mine !== intent.current) return;
        setLocating(false);
        setWhere(failure.code === failure.PERMISSION_DENIED ? messages.checkout.locationDeclined : messages.checkout.locationUnavailable);
      },
      { enableHighAccuracy: true, timeout: 15_000, maximumAge: 60_000 },
    );
  }

  async function save(event: React.FormEvent) {
    event.preventDefault();
    if (busy) return;
    const canonical = toCanonicalRwandaPhone(phone);
    const missing: Record<string, string> = {};
    if (!label.trim()) missing["address-label"] = "Name this address, for example Home or Work.";
    if (!name.trim()) missing["address-name"] = messages.checkout.nameRequired;
    if (!canonical) missing["address-phone"] = messages.checkout.phoneInvalid;
    if (!point) missing["address-locate"] = "Choose the area, or use your current location.";
    if (show(missing)) return;
    setBusy(true);
    setError(null);
    key.current ??= newIdempotencyKey();
    try {
      const saved = await api<SavedAddress>(address ? `/account/addresses/${address.id}` : "/account/addresses", {
        method: address ? "PUT" : "POST",
        idempotencyKey: key.current,
        body: {
          label: label.trim(),
          recipient: {
            name: name.trim(),
            phone: canonical,
            ...(landmark.trim() ? { landmark: landmark.trim() } : {}),
            ...(instructions.trim() ? { instructions: instructions.trim() } : {}),
          },
          destination: point,
        },
      });
      onSaved(saved);
    } catch (e) {
      // Keep the key only when the request may not have arrived, so a retry never saves it twice.
      if (!(e instanceof ApiError) || (e.status !== 0 && e.status < 500)) key.current = null;
      const fields =
        e instanceof ApiError
          ? Object.fromEntries(e.fieldErrors.map((f) => [FIELD_IDS[f.field.startsWith("destination") ? "destination" : f.field], f.message]).filter(([id]) => id))
          : {};
      if (!show(fields as Record<string, string>)) setError(e);
      setBusy(false);
    }
  }

  return (
    <form className={styles.form} onSubmit={save} noValidate aria-label={address ? `Change ${address.label}` : "Add an address"}>
      <TextField id="address-label" label="Name of this address" placeholder="Home, Work, Mum" autoComplete="off" maxLength={40} value={label} onChange={(e) => edit(setLabel, "address-label", e.target.value)} error={errors["address-label"]} />
      <TextField id="address-name" label={messages.checkout.recipientName} autoComplete="name" maxLength={120} value={name} onChange={(e) => edit(setName, "address-name", e.target.value)} error={errors["address-name"]} />
      <TextField id="address-phone" label={messages.checkout.recipientPhone} type="tel" inputMode="tel" autoComplete="tel" placeholder="+250 7XX XXX XXX" value={phone} onChange={(e) => edit(setPhone, "address-phone", e.target.value)} error={errors["address-phone"]} />
      <div className={styles.panel}>
        <Button id="address-locate" variant="secondary" full busy={locating} busyLabel={messages.checkout.locating} onClick={locate} aria-describedby={errors["address-locate"] ? "address-locate-error" : undefined}>
          <LocateFixed size={18} aria-hidden="true" /> {messages.checkout.useMyLocation}
        </Button>
        {errors["address-locate"] ? (
          <p id="address-locate-error" role="alert" className="label-text u-danger u-w-500">
            {errors["address-locate"]}
          </p>
        ) : null}
        <p role="status" className="label-text">
          {where}
        </p>
      </div>
      <DeliveryZonePicker
        selectedZoneId={zoneAt(point)?.id ?? null}
        onSelectZone={(zone) => {
          intent.current++;
          setLocating(false);
          setPoint(zone.point);
          clear("address-locate");
          setWhere(`Area: ${zone.name}. This is approximate, so add a landmark for our rider.`);
        }}
      />
      <p className={styles.lead}>The delivery fee is calculated again at each checkout.</p>
      <TextField id="address-landmark" label={messages.checkout.landmark} optional placeholder={messages.checkout.landmarkPlaceholder} maxLength={240} value={landmark} onChange={(e) => edit(setLandmark, "address-landmark", e.target.value)} error={errors["address-landmark"]} />
      <TextAreaField id="address-instructions" label={messages.checkout.instructions} optional rows={3} maxLength={500} value={instructions} onChange={(e) => edit(setInstructions, "address-instructions", e.target.value)} error={errors["address-instructions"]} />
      <AccountError error={error} next="/account" />
      <div className={styles.actions}>
        <Button type="submit" busy={busy} busyLabel="Saving">
          Save address
        </Button>
        <Button variant="secondary" disabled={busy} onClick={onClose}>
          Cancel
        </Button>
      </div>
    </form>
  );
}

/** The default first, then the newest, as the server lists them. */
export function AddressBook({ initial }: { initial: SavedAddress[] }) {
  const [addresses, setAddresses] = useState(initial);
  const [editing, setEditing] = useState<string | "new" | null>(null);
  const [removing, setRemoving] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [status, setStatus] = useState("");
  const heading = useRef<HTMLHeadingElement>(null);

  async function readAgain() {
    setAddresses((await api<{ items: SavedAddress[] }>("/account/addresses")).items);
  }

  async function act(address: SavedAddress, run: () => Promise<string>) {
    setBusy(address.id);
    setError(null);
    setStatus("");
    try {
      const done = await run();
      await readAgain();
      setRemoving(null);
      setStatus(done);
      heading.current?.focus();
    } catch (e) {
      setError(e);
    } finally {
      setBusy(null);
    }
  }

  const remove = (address: SavedAddress) =>
    act(address, async () => {
      try {
        await api(`/account/addresses/${address.id}`, { method: "DELETE" });
      } catch (e) {
        // Gone already: an earlier try worked, or it was removed on another device.
        if (!(e instanceof ApiError && e.status === 404)) throw e;
        return `${address.label} was already removed.`;
      }
      return `${address.label} is removed.`;
    });

  const makeDefault = (address: SavedAddress) =>
    act(address, async () => {
      const { label, destination, recipient } = address;
      await api(`/account/addresses/${address.id}`, {
        method: "PUT",
        body: {
          label,
          destination,
          recipient: {
            name: recipient.name,
            phone: recipient.phone,
            ...(recipient.landmark ? { landmark: recipient.landmark } : {}),
            ...(recipient.instructions ? { instructions: recipient.instructions } : {}),
          },
          isDefault: true,
        },
      });
      return `${label} is now your default address.`;
    });

  const form = (address: SavedAddress | null) => (
    <AddressForm
      address={address}
      first={addresses.length === 0}
      onClose={() => {
        setEditing(null);
        focusSoon(address ? `change-${address.id}` : "add-address");
      }}
      onSaved={(saved) => {
        setEditing(null);
        setStatus(`${saved.label} is saved.`);
        heading.current?.focus();
        void readAgain().catch(setError);
      }}
    />
  );

  return (
    <section className={styles.section} aria-labelledby="account-addresses">
      <h2 id="account-addresses" ref={heading} tabIndex={-1} className={styles.heading}>
        Delivery addresses
      </h2>
      <p role="status" className={status ? "label-text" : "visually-hidden"}>
        {status}
      </p>
      {addresses.length === 0 && editing === null ? (
        <p className={styles.lead}>No saved address yet. Save one to fill in checkout with one tap.</p>
      ) : null}
      {addresses.length > 0 ? (
        <ul className={styles.list}>
          {addresses.map((address) => (
            <li key={address.id} className={styles.item}>
              {editing === address.id ? (
                <div className={styles.itemMain}>{form(address)}</div>
              ) : (
                <>
                  <div className={styles.itemMain}>
                    <h3 className={styles.itemTitle}>
                      {address.label}
                      {address.isDefault ? (
                        <span className={styles.badge}>
                          <MapPin size={14} aria-hidden="true" /> Default
                        </span>
                      ) : null}
                    </h3>
                    <p>
                      {address.recipient.name}, <span className="tabular">{displayRwandaPhone(address.recipient.phone)}</span>
                    </p>
                    <p>{[zoneAt(address.destination)?.name ?? "Exact location saved", address.recipient.landmark].filter(Boolean).join(" · ")}</p>
                  </div>
                  <div className={styles.itemActions}>
                    {removing === address.id ? (
                      <>
                        <Button id={`confirm-${address.id}`} busy={busy === address.id} busyLabel="Removing" onClick={() => void remove(address)}>
                          Yes, remove {address.label}
                        </Button>
                        <Button variant="secondary" disabled={busy !== null} onClick={() => {
                            setRemoving(null);
                            focusSoon(`remove-${address.id}`);
                          }}>
                          Keep it
                        </Button>
                      </>
                    ) : (
                      <>
                        {address.isDefault ? null : (
                          <Button variant="quiet" busy={busy === address.id} disabled={busy !== null} onClick={() => void makeDefault(address)}>
                            Make default<span className="visually-hidden">: {address.label}</span>
                          </Button>
                        )}
                        <Button id={`change-${address.id}`} variant="quiet" disabled={busy !== null} onClick={() => {
                            setEditing(address.id);
                            focusSoon("address-label");
                          }}>
                          Change<span className="visually-hidden"> {address.label}</span>
                        </Button>
                        <Button id={`remove-${address.id}`} variant="quiet" disabled={busy !== null} onClick={() => {
                            setRemoving(address.id);
                            focusSoon(`confirm-${address.id}`);
                          }}>
                          Remove<span className="visually-hidden"> {address.label}</span>
                        </Button>
                      </>
                    )}
                  </div>
                </>
              )}
            </li>
          ))}
        </ul>
      ) : null}
      <AccountError error={error} next="/account" />
      {editing === "new" ? (
        form(null)
      ) : editing === null ? (
        addresses.length < MAX_ADDRESSES ? (
          <div className={styles.actions}>
            <Button id="add-address" variant="secondary" onClick={() => {
              setEditing("new");
              focusSoon("address-label");
            }}>
              Add an address
            </Button>
          </div>
        ) : (
          <p className={styles.lead}>You can save {MAX_ADDRESSES} addresses. Remove one to add another.</p>
        )
      ) : null}
    </section>
  );
}
