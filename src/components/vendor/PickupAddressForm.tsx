"use client";

import { useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { MapPin } from "lucide-react";
import { Button } from "@/components/ui/Button";
import { Notice } from "@/components/ui/Notice";
import { TextField } from "@/components/ui/TextField";
import { api, ApiError, newIdempotencyKey } from "@/lib/api-client";
import type { VendorPickupAddress } from "@/modules/vendors/pickup-address";
import styles from "./Vendor.module.css";

// A seller moves the shop's pickup address (DR-213). Two steps on one screen: the new address, then the
// 6-digit code e-mailed for exactly that address. BeautyBOX then confirms it; until then the current
// address stays in use. Nothing here decides anything: the server checks every rule again.

const copy = {
  title: "Pickup address",
  lead: "Riders collect your orders from your pickup address and deliver across Kigali. To move it, we e-mail you a code to make sure it is you. BeautyBOX then checks the new address before it is used.",
  current: "Your pickup address now",
  newAddress: "New pickup address",
  send: "Send me a code",
  sending: "Sending the code",
  codeSent: (email: string | null) => `We sent a 6-digit code to ${email ?? "your e-mail address"}. It works for 10 minutes and only for the address below.`,
  code: "6-digit code",
  confirm: "Ask BeautyBOX to move it",
  confirming: "Sending your request",
  resend: "Send a new code",
  edit: "Change the address",
  waitingTitle: "Waiting for BeautyBOX to check your new address",
  waitingBody: "Your current address stays in use until BeautyBOX confirms the new one. We e-mail you when it is decided.",
  cancel: "Withdraw this request",
  cancelling: "Withdrawing",
  rejectedTitle: "BeautyBOX could not confirm your last request",
  approvedTitle: "Your last request was confirmed",
  failed: "Something went wrong. Please try again.",
  locationOff: "This phone cannot share its location. Type the map pin instead.",
  locationFailed: "We could not get your location. Type the map pin instead.",
} as const;

type Fields = { label: string; addressText: string; lat: string; lng: string };
const start = (state: VendorPickupAddress): Fields => ({
  label: state.current?.label ?? "", addressText: state.current?.addressText ?? "",
  lat: state.current ? String(state.current.lat) : "", lng: state.current ? String(state.current.lng) : "",
});
const asAddress = (fields: Fields) => ({
  label: fields.label.trim(), addressText: fields.addressText.trim(), lat: Number(fields.lat), lng: Number(fields.lng),
});

/** The first thing wrong with what was typed, in form order, or null. The server checks it all again. */
function problem(fields: Fields): { field: keyof Fields; message: string } | null {
  const address = asAddress(fields);
  if (address.label.length < 2) return { field: "label", message: "Give this place a name." };
  if (address.addressText.length < 5) return { field: "addressText", message: "Write the street or landmark." };
  if (fields.lat.trim() === "" || !Number.isFinite(address.lat) || address.lat < -2.9 || address.lat > -1.0) {
    return { field: "lat", message: "Enter a latitude in Rwanda, such as -1.9441." };
  }
  if (fields.lng.trim() === "" || !Number.isFinite(address.lng) || address.lng < 28.8 || address.lng > 31.0) {
    return { field: "lng", message: "Enter a longitude in Rwanda, such as 30.0619." };
  }
  return null;
}

export function PickupAddressForm({ sellerId, email, state }: { sellerId: string; email: string | null; state: VendorPickupAddress }) {
  const router = useRouter();
  const [fields, setFields] = useState<Fields>(start(state));
  const [stage, setStage] = useState<"edit" | "code">("edit");
  const [challenge, setChallenge] = useState<{ challengeId: string; expiresAt: number; version: number } | null>(null);
  const [otp, setOtp] = useState("");
  const [busy, setBusy] = useState<"code" | "confirm" | "cancel" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [codeError, setCodeError] = useState<string | null>(null);
  const [fieldError, setFieldError] = useState<{ field: keyof Fields; message: string } | null>(null);
  const [locating, setLocating] = useState(false);
  // One key per intent, so a retry after a dropped connection cannot make a second request.
  const retry = useRef<{ intent: string; key: string } | null>(null);
  const current = state.current;
  const pending = state.pending;
  const set = (field: keyof Fields) => (event: React.ChangeEvent<HTMLInputElement>) => {
    setFields((all) => ({ ...all, [field]: event.target.value }));
    setFieldError(null);
  };

  function useMyLocation() {
    if (!navigator.geolocation) return setError(copy.locationOff);
    setLocating(true);
    navigator.geolocation.getCurrentPosition(
      (position) => {
        setFields((all) => ({ ...all, lat: position.coords.latitude.toFixed(6), lng: position.coords.longitude.toFixed(6) }));
        setLocating(false);
      },
      () => {
        setLocating(false);
        setError(copy.locationFailed);
      },
      { enableHighAccuracy: true, timeout: 10_000 },
    );
  }

  async function askForCode(event?: React.FormEvent) {
    event?.preventDefault();
    if (!current) return;
    const found = problem(fields);
    setError(null);
    setCodeError(null);
    if (found) {
      setFieldError(found);
      document.getElementById(`pickup-${found.field}`)?.focus();
      return;
    }
    setBusy("code");
    try {
      const sent = await api<{ challengeId: string; expiresAt: string }>("/vendor/step-up", {
        method: "POST",
        body: { action: "VENDOR_PICKUP_ADDRESS", expectedSellerId: sellerId, expectedVersion: current.version, address: asAddress(fields) },
      });
      setChallenge({ challengeId: sent.challengeId, expiresAt: Date.parse(sent.expiresAt), version: current.version });
      setOtp("");
      setStage("code");
    } catch (cause) {
      setError(cause instanceof ApiError ? cause.message : copy.failed);
    } finally {
      setBusy(null);
    }
  }

  async function confirm(event: React.FormEvent) {
    event.preventDefault();
    if (!challenge || !current) return;
    if (Date.now() >= challenge.expiresAt) {
      setChallenge(null);
      setError("Your code has expired. Send a new one.");
      return;
    }
    if (!/^\d{6}$/.test(otp)) {
      setCodeError("Enter the 6 digits from the e-mail.");
      return;
    }
    setBusy("confirm");
    setError(null);
    setCodeError(null);
    const body = { expectedSellerId: sellerId, expectedVersion: challenge.version, address: asAddress(fields), stepUp: { challengeId: challenge.challengeId, code: otp } };
    const intent = JSON.stringify(body);
    if (retry.current?.intent !== intent) retry.current = { intent, key: newIdempotencyKey() };
    try {
      await api("/vendor/pickup-address", { method: "POST", idempotencyKey: retry.current.key, body });
      retry.current = null;
      setChallenge(null);
      setStage("edit");
      router.refresh();
    } catch (cause) {
      // A wrong or used-up code is fixed next to the field; anything else is shown above it.
      if (cause instanceof ApiError && cause.status === 401) setCodeError(cause.message);
      else setError(cause instanceof ApiError ? cause.message : copy.failed);
    } finally {
      setOtp("");
      setBusy(null);
    }
  }

  async function withdraw() {
    if (!pending) return;
    setBusy("cancel");
    setError(null);
    try {
      await api("/vendor/pickup-address/cancel", { method: "POST", body: { expectedSellerId: sellerId, changeId: pending.id, expectedVersion: pending.version } });
      router.refresh();
    } catch (cause) {
      setError(cause instanceof ApiError ? cause.message : copy.failed);
    } finally {
      setBusy(null);
    }
  }

  if (!current) return <Notice tone="warning" title="Your shop has no pickup address yet. Contact BeautyBOX support." />;

  return (
    <div className={styles.stack}>
      <p className={styles.lead}>{copy.lead}</p>

      <section className={styles.fieldset} aria-labelledby="pickup-now">
        <h2 id="pickup-now" className="section-title">{copy.current}</h2>
        <dl className={styles.facts}>
          <div><dt>Name</dt><dd>{current.label}</dd></div>
          <div><dt>Address</dt><dd>{current.addressText}</dd></div>
          <div><dt>Map pin</dt><dd>{current.lat}, {current.lng}</dd></div>
        </dl>
      </section>

      {error ? <Notice tone="danger" title={error} role="alert" /> : null}

      {pending ? (
        <Notice tone="info" title={copy.waitingTitle} role="status">
          <p>{copy.waitingBody}</p>
          <dl className={styles.facts}>
            <div><dt>Name</dt><dd>{pending.label}</dd></div>
            <div><dt>Address</dt><dd>{pending.addressText}</dd></div>
            <div><dt>Map pin</dt><dd>{pending.lat}, {pending.lng}</dd></div>
          </dl>
          <Button variant="secondary" onClick={() => void withdraw()} busy={busy === "cancel"} busyLabel={copy.cancelling}>
            {copy.cancel}
          </Button>
        </Notice>
      ) : (
        <>
          {state.lastDecision?.state === "REJECTED" ? (
            <Notice tone="warning" title={copy.rejectedTitle} role="status">
              {state.lastDecision.decisionNote ? <p>{state.lastDecision.decisionNote}</p> : null}
            </Notice>
          ) : null}

          {stage === "edit" ? (
            <form className={styles.stack} onSubmit={askForCode} noValidate aria-label={copy.newAddress}>
              <fieldset className={styles.fieldset}>
                <legend className={styles.legend}>{copy.newAddress}</legend>
                <TextField id="pickup-label" label="Name of this place" value={fields.label} onChange={set("label")} error={fieldError?.field === "label" ? fieldError.message : undefined} />
                <TextField id="pickup-addressText" label="Street or landmark" autoComplete="street-address" placeholder="CHIC Building, 2nd floor, shop 214" value={fields.addressText} onChange={set("addressText")} error={fieldError?.field === "addressText" ? fieldError.message : undefined} />
                <div className={styles.twoUp}>
                  <TextField id="pickup-lat" label="Map pin: latitude" inputMode="decimal" value={fields.lat} onChange={set("lat")} error={fieldError?.field === "lat" ? fieldError.message : undefined} help="Central Kigali is about -1.9441." />
                  <TextField id="pickup-lng" label="Map pin: longitude" inputMode="decimal" value={fields.lng} onChange={set("lng")} error={fieldError?.field === "lng" ? fieldError.message : undefined} help="Central Kigali is about 30.0619." />
                </div>
                <div>
                  <Button variant="secondary" onClick={useMyLocation} busy={locating} busyLabel="Finding your location">
                    <MapPin size={18} aria-hidden="true" /> Use my current location
                  </Button>
                </div>
              </fieldset>
              <div className={styles.actions}>
                <Button type="submit" busy={busy === "code"} busyLabel={copy.sending}>{copy.send}</Button>
              </div>
            </form>
          ) : (
            <form className={styles.stack} onSubmit={confirm} noValidate aria-label="Confirm with your code">
              <p>{copy.codeSent(email)}</p>
              <dl className={styles.facts}>
                <div><dt>Name</dt><dd>{fields.label.trim()}</dd></div>
                <div><dt>Address</dt><dd>{fields.addressText.trim()}</dd></div>
                <div><dt>Map pin</dt><dd>{fields.lat.trim()}, {fields.lng.trim()}</dd></div>
              </dl>
              <TextField
                id="pickup-code" label={copy.code} inputMode="numeric" autoComplete="one-time-code" maxLength={6}
                value={otp} disabled={busy !== null || !challenge} error={codeError ?? undefined}
                onChange={(event) => setOtp(event.target.value.replace(/\D/g, ""))}
              />
              <div className={styles.actions}>
                <Button type="submit" busy={busy === "confirm"} busyLabel={copy.confirming} disabled={!challenge}>{copy.confirm}</Button>
                <Button variant="secondary" onClick={() => void askForCode()} busy={busy === "code"} busyLabel={copy.sending} disabled={busy === "confirm"}>
                  {copy.resend}
                </Button>
                <Button variant="quiet" onClick={() => { setStage("edit"); setChallenge(null); setOtp(""); setCodeError(null); }} disabled={busy !== null}>
                  {copy.edit}
                </Button>
              </div>
            </form>
          )}
        </>
      )}
    </div>
  );
}
