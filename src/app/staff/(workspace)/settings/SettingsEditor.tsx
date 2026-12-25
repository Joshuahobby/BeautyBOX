"use client";

import { useRouter } from "next/navigation";
import { useRef, useState } from "react";
import { Button } from "@/components/ui/Button";
import { Notice } from "@/components/ui/Notice";
import { TextAreaField, TextField } from "@/components/ui/TextField";
import { api, ApiError, newIdempotencyKey } from "@/lib/api-client";
import type { SettingsView } from "@/modules/settings/admin";
import { deliveryFeeRwf } from "@/modules/delivery/tariff";
import styles from "@/components/staff/Staff.module.css";

const num = (v: string) => (/^\d+$/.test(v.trim()) ? Number(v.trim()) : NaN);
const dec = (v: string) => (v.trim() === "" ? NaN : Number(v.trim()));

/** Micros (1e-6) <-> a decimal amount in the billing currency, without floating point. */
function microsToAmount(micros: number | null): string {
  if (micros === null) return "";
  const whole = Math.floor(micros / 1_000_000);
  const frac = String(micros % 1_000_000).padStart(6, "0").replace(/0+$/, "");
  return frac ? `${whole}.${frac}` : String(whole);
}
function amountToMicros(v: string): number | null {
  const t = v.trim();
  if (t === "") return null;
  const m = /^(\d{1,9})(?:\.(\d{1,6}))?$/.exec(t);
  if (!m) return NaN;
  return Number(m[1]) * 1_000_000 + Number((m[2] ?? "").padEnd(6, "0"));
}

export type NezaProfileOption = { id: string; processor: string; currency: string };
export type NezaStatus = "READY" | "OFF" | "NO_PROFILE" | "NO_KEY" | "NO_ALLOWANCE";

/** Why the Neza chat button is or is not shown to shoppers, as saved now (DR-114). */
const NEZA_STATUS: Record<NezaStatus, { tone: "success" | "warning" | "info"; text: string }> = {
  READY: { tone: "success", text: "Neza is live: shoppers see the chat button on every shop page." },
  OFF: { tone: "info", text: "Neza is off: shoppers see no chat button." },
  NO_PROFILE: { tone: "warning", text: "Neza is on but hidden from shoppers: choose an AI profile and save." },
  NO_KEY: { tone: "warning", text: "Neza is on but hidden from shoppers: this profile's AI key is missing from the deployment settings." },
  NO_ALLOWANCE: { tone: "warning", text: "Neza is on but hidden from shoppers: set a monthly allowance above 0 and save." },
};

/** Fee preview with the exact server tariff function. */
function previewFee(base: number, includedMetres: number, perKm: number, rounding: number, km: number) {
  return deliveryFeeRwf(km * 1000, { baseRwf: base, includedMetres, extraRwfPerKm: perKm, roundingRwf: rounding });
}

export function SettingsEditor({
  settings,
  canEdit,
  nezaProfiles = [],
  nezaStatus,
}: {
  settings: SettingsView;
  canEdit: boolean;
  nezaProfiles?: NezaProfileOption[];
  nezaStatus?: NezaStatus;
}) {
  const router = useRouter();
  const t = settings.tariff;
  const [f, setF] = useState({
    originLabel: settings.originLabel ?? "",
    lat: settings.origin ? String(settings.origin.lat) : "",
    lng: settings.origin ? String(settings.origin.lng) : "",
    dispatchHours: settings.dispatchHours ?? "",
    originApproved: settings.originApproved,
    coverage: settings.coverageGeoJson ? JSON.stringify(settings.coverageGeoJson, null, 1) : "",
    baseRwf: t ? String(t.baseRwf) : "",
    includedMetres: t ? String(t.includedMetres) : "",
    extraRwfPerKm: t ? String(t.extraRwfPerKm) : "",
    roundingRwf: t ? String(t.roundingRwf) : "",
    tariffApproved: t?.approved ?? false,
    maxItems: settings.parcelLimits ? String(settings.parcelLimits.maxItems) : "",
    maxWeightGrams: settings.parcelLimits?.maxWeightGrams ? String(settings.parcelLimits.maxWeightGrams) : "",
    quoteTtlSeconds: String(settings.quoteTtlSeconds),
    supportPhone: settings.supportPhone ?? "",
    supportEmail: settings.supportEmail ?? "",
    deliveryPromise: settings.deliveryPromise ?? "",
    policiesApproved: settings.policiesApproved,
    checkoutEnabled: settings.checkoutEnabled,
    livePaymentsEnabled: settings.livePaymentsEnabled,
    pwaInstall: settings.pwaInstall ?? false,
    pwaBrowse: settings.pwaBrowse ?? false,
    pwaCart: settings.pwaCart ?? false,
    pwaRecovery: settings.pwaRecovery ?? false,
    pwaPush: settings.pwaPush ?? false,
    notificationsEnabled: settings.notificationsEnabled ?? false,
    nezaEnabled: settings.nezaEnabled ?? false,
    nezaProfile: settings.nezaProfile ?? "",
    nezaAllowance: microsToAmount(settings.nezaAllowanceMicros ?? null),
    nezaMarketplaceEnabled: settings.nezaMarketplaceEnabled ?? false,
    vendorSignupEnabled: settings.vendorSignupEnabled ?? false,
    vendorPushEnabled: settings.vendorPushEnabled ?? false,
    shopperAccountsEnabled: settings.shopperAccountsEnabled ?? false,
    returnRequestsEnabled: settings.returnRequestsEnabled ?? false,
    reviewsEnabled: settings.reviewsEnabled ?? false,
    reason: "",
  });
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [message, setMessage] = useState<{ tone: "success" | "danger"; text: string; conflict?: boolean } | null>(null);
  const [busy, setBusy] = useState(false);
  const key = useRef<string | null>(null);
  const set = <K extends keyof typeof f>(k: K, v: (typeof f)[K]) => setF((prev) => ({ ...prev, [k]: v }));

  const tariffOk = [f.baseRwf, f.includedMetres, f.extraRwfPerKm].every((v) => Number.isFinite(num(v))) && num(f.roundingRwf) >= 1;
  const previews = tariffOk ? [3, 5, 10].map((km) => `${km} km: RWF ${previewFee(num(f.baseRwf), num(f.includedMetres), num(f.extraRwfPerKm), num(f.roundingRwf), km).toLocaleString("en-US")}`) : [];

  function build(): Record<string, unknown> | null {
    const e: Record<string, string> = {};
    let coverage: unknown = null;
    try {
      coverage = JSON.parse(f.coverage);
    } catch {
      e.coverage = "Paste a valid GeoJSON Polygon.";
    }
    if (!Number.isFinite(dec(f.lat)) || !Number.isFinite(dec(f.lng))) e.lat = "Enter the pin latitude and longitude.";
    if (!f.originLabel.trim()) e.originLabel = "Required.";
    if (!tariffOk) e.baseRwf = "Enter whole RWF amounts and metres; rounding must be at least 1.";
    if (!Number.isFinite(num(f.maxItems)) || num(f.maxItems) < 1) e.maxItems = "Enter a whole number of items.";
    if (f.maxWeightGrams && !Number.isFinite(num(f.maxWeightGrams))) e.maxWeightGrams = "Enter grams as a whole number.";
    if (!Number.isFinite(num(f.quoteTtlSeconds))) e.quoteTtlSeconds = "Enter seconds (60-3600).";
    const allowance = amountToMicros(f.nezaAllowance);
    if (Number.isNaN(allowance)) e.nezaAllowanceMicros = "Enter an amount such as 25 or 12.50 (up to 6 decimals).";
    if (!f.reason.trim()) e.reason = "Give a reason for the change.";
    setErrors(e);
    if (Object.keys(e).length) return null;
    return {
      origin: { lat: dec(f.lat), lng: dec(f.lng) },
      originLabel: f.originLabel.trim(),
      supportPhone: f.supportPhone.trim() || null,
      supportEmail: f.supportEmail.trim() || null,
      dispatchHours: f.dispatchHours.trim() || null,
      deliveryPromise: f.deliveryPromise.trim() || null,
      coverageGeoJson: coverage,
      tariff: { baseRwf: num(f.baseRwf), includedMetres: num(f.includedMetres), extraRwfPerKm: num(f.extraRwfPerKm), roundingRwf: num(f.roundingRwf), approved: f.tariffApproved },
      checkoutEnabled: f.checkoutEnabled,
      livePaymentsEnabled: f.livePaymentsEnabled,
      pwaInstall: f.pwaInstall,
      pwaBrowse: f.pwaBrowse,
      pwaCart: f.pwaCart,
      pwaRecovery: f.pwaRecovery,
      pwaPush: f.pwaPush,
      notificationsEnabled: f.notificationsEnabled,
      nezaEnabled: f.nezaEnabled,
      nezaProfile: f.nezaProfile || null,
      // The billing currency always follows the selected profile.
      nezaCurrency: f.nezaProfile ? (profileOf(f.nezaProfile)?.currency ?? settings.nezaCurrency ?? null) : null,
      nezaAllowanceMicros: allowance,
      nezaMarketplaceEnabled: f.nezaMarketplaceEnabled,
      // The marketplace switch is not sent: it stays off until third-party listings are built.
      vendorSignupEnabled: f.vendorSignupEnabled,
      vendorPushEnabled: f.vendorPushEnabled,
      shopperAccountsEnabled: f.shopperAccountsEnabled,
      returnRequestsEnabled: f.returnRequestsEnabled,
      reviewsEnabled: f.reviewsEnabled,
      parcelLimits: { maxItems: num(f.maxItems), maxWeightGrams: f.maxWeightGrams ? num(f.maxWeightGrams) : null, allowedClasses: ["STANDARD"] },
      quoteTtlSeconds: num(f.quoteTtlSeconds),
      originApproved: f.originApproved,
      policiesApproved: f.policiesApproved,
    };
  }

  async function save(event: React.FormEvent) {
    event.preventDefault();
    const body = build();
    if (!body) return;
    setBusy(true);
    setMessage(null);
    key.current ??= newIdempotencyKey();
    try {
      await api("/staff/settings", { method: "PUT", idempotencyKey: key.current, body: { expectedVersion: settings.version, settings: body, reason: f.reason.trim() } });
      key.current = null;
      setMessage({ tone: "success", text: "Saved as a new settings version." });
      set("reason", "");
      router.refresh();
    } catch (e) {
      if (!(e instanceof ApiError) || e.status !== 0) key.current = null;
      if (e instanceof ApiError) {
        setMessage({ tone: "danger", text: e.message, conflict: e.code === "VERSION_CONFLICT" });
        if (e.fieldErrors.length) setErrors(Object.fromEntries(e.fieldErrors.map((x) => [x.field.replace(/^settings\./, "").replace(/^coverageGeoJson$/, "coverage"), x.message])));
      } else {
        setMessage({ tone: "danger", text: "Something went wrong." });
      }
    } finally {
      setBusy(false);
    }
  }

  // The stored profile stays selectable even if this environment no longer offers it.
  const profileOptions: NezaProfileOption[] =
    settings.nezaProfile && !nezaProfiles.some((p) => p.id === settings.nezaProfile)
      ? [...nezaProfiles, { id: settings.nezaProfile, processor: settings.nezaProfile, currency: settings.nezaCurrency ?? "" }]
      : nezaProfiles;
  function profileOf(id: string) {
    return profileOptions.find((p) => p.id === id);
  }
  const nezaCurrency = f.nezaProfile ? (profileOf(f.nezaProfile)?.currency ?? "") : "";

  const check = (k: "originApproved" | "tariffApproved" | "policiesApproved" | "checkoutEnabled" | "livePaymentsEnabled" | "notificationsEnabled" | "nezaEnabled" | "nezaMarketplaceEnabled" | "vendorSignupEnabled" | "vendorPushEnabled" | "shopperAccountsEnabled" | "returnRequestsEnabled" | "reviewsEnabled" | "pwaInstall" | "pwaBrowse" | "pwaCart" | "pwaRecovery" | "pwaPush", label: string) => (
    <label className={styles.row}>
      <input type="checkbox" checked={f[k]} disabled={!canEdit} onChange={(e) => set(k, e.target.checked)} /> {label}
    </label>
  );

  return (
    <form className={styles.formGrid} onSubmit={save} noValidate aria-label="Settings">
      <fieldset id="settings-dispatch" className={`${styles.formGrid} ${styles.fieldsetPanel}`} disabled={!canEdit}>
        <legend className="u-w-600">Dispatch point</legend>
        <TextField id="s-origin-label" label="Name" value={f.originLabel} onChange={(e) => set("originLabel", e.target.value)} error={errors.originLabel} />
        <div className={styles.row}>
          <TextField id="s-lat" label="Pin latitude" inputMode="decimal" value={f.lat} onChange={(e) => set("lat", e.target.value)} error={errors.lat ?? errors.origin} />
          <TextField id="s-lng" label="Pin longitude" inputMode="decimal" value={f.lng} onChange={(e) => set("lng", e.target.value)} />
        </div>
        <TextField id="s-hours" label="Dispatch hours" optional value={f.dispatchHours} onChange={(e) => set("dispatchHours", e.target.value)} help="For example: Mon-Sat 09:00-18:00" />
        {check("originApproved", "The pin and hours were verified on site (B03/B04).")}
      </fieldset>

      <fieldset id="settings-tariff" className={`${styles.formGrid} ${styles.fieldsetPanel}`} disabled={!canEdit}>
        <legend className="u-w-600">Delivery tariff and area</legend>
        <div className={styles.row}>
          <TextField id="s-base" label="Base fee (RWF)" inputMode="numeric" value={f.baseRwf} onChange={(e) => set("baseRwf", e.target.value)} error={errors.baseRwf ?? errors["tariff"]} />
          <TextField id="s-included" label="Included distance (metres)" inputMode="numeric" value={f.includedMetres} onChange={(e) => set("includedMetres", e.target.value)} />
          <TextField id="s-perkm" label="Each extra km (RWF)" inputMode="numeric" value={f.extraRwfPerKm} onChange={(e) => set("extraRwfPerKm", e.target.value)} />
          <TextField id="s-round" label="Round up to (RWF)" inputMode="numeric" value={f.roundingRwf} onChange={(e) => set("roundingRwf", e.target.value)} />
        </div>
        {previews.length ? <p className="label-text muted" aria-live="polite">Preview: {previews.join(" · ")}</p> : null}
        {check("tariffApproved", "This tariff is approved for customers (B05).")}
        <TextAreaField
          id="s-coverage"
          label="Delivery area (GeoJSON Polygon, longitude then latitude)"
          rows={6}
          value={f.coverage}
          onChange={(e) => set("coverage", e.target.value)}
          error={errors.coverage}
          help="One GeoJSON boundary without holes, inside Rwanda; up to 2,048 points. The complete Kigali boundary is available through the local configuration command."
        />
      </fieldset>

      <fieldset id="settings-parcels" className={`${styles.formGrid} ${styles.fieldsetPanel}`} disabled={!canEdit}>
        <legend className="u-w-600">Parcels and quotes</legend>
        <div className={styles.row}>
          <TextField id="s-items" label="Most items per delivery" inputMode="numeric" value={f.maxItems} onChange={(e) => set("maxItems", e.target.value)} error={errors.maxItems} />
          <TextField id="s-weight" label="Weight limit (grams)" optional inputMode="numeric" value={f.maxWeightGrams} onChange={(e) => set("maxWeightGrams", e.target.value)} error={errors.maxWeightGrams} help="Recorded only: products do not carry weights yet." />
          <TextField id="s-ttl" label="Quote valid for (seconds)" inputMode="numeric" value={f.quoteTtlSeconds} onChange={(e) => set("quoteTtlSeconds", e.target.value)} error={errors.quoteTtlSeconds} />
        </div>
      </fieldset>

      <fieldset id="settings-policies" className={`${styles.formGrid} ${styles.fieldsetPanel}`} disabled={!canEdit}>
        <legend className="u-w-600">Customer support and policies</legend>
        <div className={styles.row}>
          <TextField id="s-phone" label="Support phone" optional value={f.supportPhone} onChange={(e) => set("supportPhone", e.target.value)} error={errors.supportPhone} help="+2507XXXXXXXX" />
          <TextField id="s-email" label="Support email" optional value={f.supportEmail} onChange={(e) => set("supportEmail", e.target.value)} error={errors.supportEmail} />
        </div>
        <TextField id="s-promise" label="Delivery promise shown to customers" optional value={f.deliveryPromise} onChange={(e) => set("deliveryPromise", e.target.value)} />
        {check("policiesApproved", "Delivery, returns, terms and privacy texts are approved and published (B09).")}
      </fieldset>

      <fieldset id="settings-selling" className={`${styles.formGrid} ${styles.fieldsetPanel}`} disabled={!canEdit}>
        <legend className="u-w-600">Selling</legend>
        {check("checkoutEnabled", "Checkout open (untick to pause new payments)")}
        {check("livePaymentsEnabled", "Live payments (production only after every release gate passes)")}
        {check("notificationsEnabled", "Customer messages: send order confirmations, delivery updates and private links by e-mail (by SMS when e-mail is off). Seller verification codes and application e-mails also need this on, and go by e-mail only.")}
        {check("shopperAccountsEnabled", "Shopper accounts: sign in with an e-mailed code, order history, saved addresses and favourites. Guest checkout stays open. Needs customer messages by e-mail.")}
        {errors.shopperAccountsEnabled ? <p className="label-text" role="alert">{errors.shopperAccountsEnabled}</p> : null}
        {check("returnRequestsEnabled", "Return requests: shoppers ask for a return from their order page. Approve the returns text first. Switching off stops new requests; open ones stay until they are finished.")}
        {errors.returnRequestsEnabled ? <p className="label-text" role="alert">{errors.returnRequestsEnabled}</p> : null}
        {check("reviewsEnabled", "Verified reviews: shoppers rate and review what was delivered to them. Also needs shopper accounts, and the wording must be approved first.")}
      </fieldset>

      <fieldset id="settings-mobile" className={`${styles.formGrid} ${styles.fieldsetPanel}`} disabled={!canEdit}>
        <legend className="u-w-600">Mobile App</legend>
        <p>Enable each feature only after release approval. Turning off invitations does not uninstall the app.</p>
        {check("pwaInstall", "Invite shoppers to install BeautyBOX (wait 120 minutes after dismissal)")}
        {check("pwaBrowse", "Save recently viewed products for offline browsing")}
        {check("pwaCart", "Save and sync offline cart changes")}
        {check("pwaRecovery", "Resume interrupted payment checks")}
        {check("pwaPush", "Offer shoppers order alerts on compatible devices when Web Push is configured")}
      </fieldset>

      <fieldset id="settings-neza" className={`${styles.formGrid} ${styles.fieldsetPanel}`} disabled={!canEdit}>
        <legend className="u-w-600">Neza support chat (pilot)</legend>
        {nezaStatus ? <Notice tone={NEZA_STATUS[nezaStatus].tone} title={NEZA_STATUS[nezaStatus].text} role="status" /> : null}
        {check("nezaEnabled", "Show the Neza chat button on shop pages (it appears only with an AI profile and a monthly allowance)")}
        <div className={styles.formGrid}>
          <label htmlFor="s-neza-profile">AI profile</label>
          <select
            className={styles.selectField}
            id="s-neza-profile"
            value={f.nezaProfile}
            onChange={(e) => set("nezaProfile", e.target.value)}
            aria-describedby="s-neza-profile-help"
            aria-invalid={errors.nezaProfile ? true : undefined}
          >
            <option value="">None: Neza stays hidden</option>
            {profileOptions.map((p) => (
              <option key={p.id} value={p.id}>
                {p.processor} ({p.id})
              </option>
            ))}
          </select>
          <p id="s-neza-profile-help" className="label-text muted">
            Binds the processor, model, price schedule and the notice shoppers see. Only approved profiles are listed.
          </p>
          {errors.nezaProfile ? <p className="label-text" role="alert">{errors.nezaProfile}</p> : null}
        </div>
        <TextField
          id="s-neza-allowance"
          label={`Monthly allowance${nezaCurrency ? ` (${nezaCurrency})` : ""}`}
          optional
          inputMode="decimal"
          value={f.nezaAllowance}
          onChange={(e) => set("nezaAllowance", e.target.value)}
          error={errors.nezaAllowanceMicros ?? errors.nezaCurrency}
          help="Per UTC calendar month, in the profile's billing currency. Leave empty or enter 0 to hide Neza. When the month's allowance is used up, Neza points shoppers to the team until the next month."
        />
        {check("nezaMarketplaceEnabled", "Let Neza search shops, bundles and Kigali delivery estimates (still shows only shops visible to shoppers)")}
      </fieldset>

      <fieldset id="settings-sellers" className={`${styles.formGrid} ${styles.fieldsetPanel}`} disabled={!canEdit}>
        <legend className="u-w-600">Seller applications</legend>
        {check("vendorSignupEnabled", "Open seller applications on the Sell page (/sell)")}
        <p className="label-text muted">When this is off, new sellers cannot create an account. Sellers who already started an application can still sign in and finish it.</p>
        <label className={styles.row}>
          <input type="checkbox" checked={settings.marketplaceEnabled ?? false} disabled readOnly /> Seller products visible to shoppers
        </label>
        <p className="label-text muted">This stays off until seller listings are ready. It cannot be changed here yet.</p>
        {check("vendorPushEnabled", "Seller app notifications")}
        <p className="label-text muted">Lets sellers turn on alerts in the seller app on their phone. Alerts never show names, numbers or amounts. Keep this off until a test on a real phone has passed.</p>
      </fieldset>

      {canEdit ? (
        <>
          <TextAreaField id="s-reason" label="Reason for this change" rows={2} value={f.reason} onChange={(e) => set("reason", e.target.value)} error={errors.reason} />
          {message ? (
            <Notice
              tone={message.tone}
              title={message.text}
              role={message.tone === "danger" ? "alert" : "status"}
              actions={message.conflict ? <Button variant="secondary" onClick={() => router.refresh()}>Reload settings</Button> : null}
            />
          ) : null}
          <div className={styles.row}>
            <Button type="submit" busy={busy}>
              Save new version
            </Button>
          </div>
        </>
      ) : (
        <p className="muted">Only an administrator can change settings.</p>
      )}
    </form>
  );
}
