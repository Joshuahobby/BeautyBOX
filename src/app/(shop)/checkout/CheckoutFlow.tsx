"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useRef, useState } from "react";
import { LocateFixed } from "lucide-react";
import { Button, ButtonLink } from "@/components/ui/Button";
import { Money } from "@/components/ui/Money";
import { Notice } from "@/components/ui/Notice";
import { TextAreaField, TextField } from "@/components/ui/TextField";
import { useMobile } from "@/components/pwa/context";
import { hasMobile } from "@/pwa/config";
import {
  beginRecovery,
  checkConnection,
  fingerprint,
  stopRecovery,
} from "@/pwa/payment";
import { useCart } from "@/components/cart/CartProvider";
import {
  api,
  ApiError,
  ensureGuestSession,
  newIdempotencyKey,
} from "@/lib/api-client";
import {
  estimateDeliveryFee,
  type DeliveryEstimate,
} from "@/lib/delivery-estimate";
import {
  areaLocation,
  readDeliveryLocation,
  subscribeDeliveryLocation,
  writeDeliveryLocation,
  type SavedDeliveryLocation,
} from "@/lib/delivery-location";
import {
  KIGALI_ZONES,
  type KigaliZone,
  type KigaliZoneId,
} from "@/lib/kigali-zones";
import { bandLabelForFee } from "@/modules/delivery/bands";
import { displayRwandaPhone, toCanonicalRwandaPhone } from "@/lib/phone-input";
import type {
  Checkout,
  PaymentAttempt,
  PaymentMethodCode,
  PlaceSuggestion,
  Point,
  Quote,
} from "@/lib/types";
import { runViewTransition } from "@/lib/view-transition";
import { format, formatKigaliTime, messages } from "@/messages";
import { formatRwf } from "@/modules/shared/money";
import {
  bagProblemFrom,
  MARKETPLACE_EMAIL_HELP,
  needsRecipientEmail,
  recipientEmailIssue,
} from "@/components/shop/marketplace";
import {
  CheckoutSummary,
  ErrorSummary,
  PickupLegs,
  StepProgress,
  type FieldIssue,
  type StepKey,
} from "./parts";
import { DeliveryZonePicker } from "./LocationControls";
import { useAccount } from "@/components/account/AccountProvider";
import {
  BAG_PAYING,
  CheckoutAccountNote,
  CheckoutSignIn,
  ClosedOrder,
  savedAddressOf,
  SavedAddressChoices,
  savedPlaceLabel,
  SaveThisAddress,
  STILL_PAYING,
  TRY_AGAIN,
  useSavedAddresses,
} from "@/components/account/CheckoutAccount";
import { focusSoon } from "@/components/account/CodeField";
import { PaymentNote, useGuestWords } from "@/components/account/PaymentNote";
import type { SavedAddress } from "@/modules/customers/addresses";
import styles from "./checkout.module.css";

// A quick browser check; the server validates the address properly (DR-059). The field
// is optional (DR-100), so this only runs when the shopper typed something.
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

type Problem =
  | { kind: "outside" }
  | { kind: "route"; message: string }
  | { kind: "parcel"; message: string }
  // M3b-2: the bag itself cannot travel as one delivery (shops too far apart, too many shops,
  // or more than one bag holds). Only a marketplace bag can be refused this way.
  | { kind: "bag"; title: string; body: string }
  | { kind: "stock" }
  | { kind: "paused"; message: string }
  | { kind: "generic"; message: string };

function problemFrom(error: unknown, phase: "quote" | "pay"): Problem {
  if (!(error instanceof ApiError))
    return { kind: "generic", message: messages.errors.generic };
  if (error.code === "OUTSIDE_COVERAGE") return { kind: "outside" };
  if (error.code === "STOCK_CHANGED") return { kind: "stock" };
  if (
    error.code === "VALIDATION_ERROR" &&
    error.fieldErrors.some((f) => f.field === "parcel")
  ) {
    return { kind: "parcel", message: error.message };
  }
  if (error.code === "VALIDATION_ERROR") {
    const bag = bagProblemFrom(error.message);
    if (bag) return { kind: "bag", title: bag.title, body: bag.body };
  }
  if (error.code === "PROVIDER_UNAVAILABLE") {
    return phase === "quote"
      ? { kind: "route", message: error.message }
      : { kind: "paused", message: error.message };
  }
  return { kind: "generic", message: error.message };
}

function focusFirstInvalid(issues: FieldIssue[], fallback: HTMLElement | null) {
  window.requestAnimationFrame(() => {
    const first = issues[0] ? document.getElementById(issues[0].fieldId) : null;
    if (first) {
      const disclosure = first.closest("details");
      if (disclosure) disclosure.open = true;
      first.focus();
    } else fallback?.focus();
  });
}

function matchingZoneId(point: Point | null): KigaliZoneId | null {
  if (!point) return null;
  const hit = KIGALI_ZONES.find(
    (z) =>
      Math.abs(z.point.lat - point.lat) < 1e-5 &&
      Math.abs(z.point.lng - point.lng) < 1e-5,
  );
  return hit ? hit.id : null;
}

/** The location note for a pin that came from the saved delivery location (DR-093). */
function savedLocationMessage(
  saved: SavedDeliveryLocation,
  fromEarlierVisit: boolean,
): string {
  const origin = fromEarlierVisit ? ", from your saved delivery location" : "";
  if (saved.source === "area")
    return `Area selected: ${saved.label}${origin}. This uses an approximate neighbourhood location. Add your building or gate landmark so our rider can find you.`;
  const where =
    saved.source === "current" ? "your current location" : saved.label;
  return `Pin set to ${where}${origin}. Add a landmark so our rider can find you.`;
}

function samePoint(a: Point | null, b: Point | null): boolean {
  if (!a || !b) return false;
  return Math.abs(a.lat - b.lat) < 1e-7 && Math.abs(a.lng - b.lng) < 1e-7;
}

type CheckoutRecipientDraft = {
  name?: string;
  phone?: string;
  email?: string;
  landmark?: string;
  instructions?: string;
};

function readCheckoutDraft(checkoutId: string): CheckoutRecipientDraft | null {
  try {
    const raw = window.sessionStorage.getItem(
      `bb_checkout_draft_v1:${checkoutId}`,
    );
    if (!raw) return null;
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === "object"
      ? (parsed as CheckoutRecipientDraft)
      : null;
  } catch {
    return null;
  }
}

function writeCheckoutDraft(checkoutId: string, draft: CheckoutRecipientDraft) {
  try {
    window.sessionStorage.setItem(
      `bb_checkout_draft_v1:${checkoutId}`,
      JSON.stringify(draft),
    );
  } catch {}
}

export function CheckoutFlow({
  demoScenarios,
  googlePlaces = false,
  bandsPricing = false,
  placeSearch = true,
  saleFlowClosedReason = null,
}: {
  demoScenarios: { suffix: string; label: string }[] | null;
  googlePlaces?: boolean;
  bandsPricing?: boolean;
  placeSearch?: boolean;
  saleFlowClosedReason?: string | null;
}) {
  const router = useRouter();
  const { cart, pending, refresh: refreshCart } = useCart();
  const { config, lang, t, online } = useMobile();
  const mobile = hasMobile(config);
  const [uncertain, setUncertain] = useState(false);
  const [checkout, setCheckout] = useState<Checkout | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  // M4a (DR-200): the checkout answers 404 when its order no longer opens in this browser.
  const [closed, setClosed] = useState(false);
  // The cart, which this page reads anyway, says that a payment for the bag is still being checked.
  const [bagPaying, setBagPaying] = useState(false);
  const retried = useRef(false);
  /** "Try again" after a failed start: under way, or it changed nothing. */
  const [trying, setTrying] = useState<"busy" | "same" | null>(null);
  const { status: accountStatus, askAgain } = useAccount();
  const guestWords = useGuestWords();
  const savedAddresses = useSavedAddresses();
  // The form waits up to two seconds for the saved addresses, so that it does not move while the shopper
  // types. After that it opens without them and keeps their place.
  const [waited, setWaited] = useState(false);
  const [formOpen, setFormOpen] = useState(false);
  // The checkout for which the server holds delivery details. When they are gone the next time the page
  // asks, the account they belonged to has left this browser, perhaps in another tab. A new checkout has
  // none yet, and that says nothing.
  const detailsKept = useRef<string | null>(null);
  const [step, setStep] = useState<StepKey>("details");
  const [stepAnnouncement, setStepAnnouncement] = useState("");
  const headingRef = useRef<HTMLHeadingElement>(null);
  const summaryRef = useRef<HTMLDivElement>(null);
  // Last location intent wins across asynchronous Places and GPS responses.
  const pinIntent = useRef(0);
  const paySubmitLock = useRef(false);

  // Details & destination (Step 1)
  const [name, setName] = useState("");
  const [phone, setPhone] = useState("");
  const [email, setEmail] = useState("");
  const [destination, setDestination] = useState<Point | null>(null);
  const [placeLabel, setPlaceLabel] = useState<string | null>(null);
  const [landmark, setLandmark] = useState("");
  const [instructions, setInstructions] = useState("");
  const [query, setQuery] = useState("");
  const [composing, setComposing] = useState(false);
  const [places, setPlaces] = useState<PlaceSuggestion[] | null>(null);
  const [placesError, setPlacesError] = useState(false);
  const [locating, setLocating] = useState(false);
  const [resolvingPlace, setResolvingPlace] = useState(false);
  const [locationMessage, setLocationMessage] = useState<string | null>(null);
  const [detailsIssues, setDetailsIssues] = useState<FieldIssue[]>([]);

  // Quote & payment (Step 2)
  const [quote, setQuote] = useState<Quote | null>(null);
  const [previousFee, setPreviousFee] = useState<number | null>(null);
  const [quoting, setQuoting] = useState(false);
  const [problem, setProblem] = useState<Problem | null>(null);
  const [methods, setMethods] = useState<PaymentMethodCode[] | null>(null);
  const [methodsUnavailable, setMethodsUnavailable] = useState(false);
  const [method, setMethod] = useState<PaymentMethodCode | null>(null);
  const [payerPhone, setPayerPhone] = useState("");
  const [payIssues, setPayIssues] = useState<FieldIssue[]>([]);
  const [paying, setPaying] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const payKey = useRef<string | null>(null);
  const [now, setNow] = useState(() => Date.now());

  const goTo = useCallback((next: StepKey, onReady?: () => void) => {
    const announcement =
      next === "details"
        ? "Step 1 of 3: Your details"
        : next === "delivery"
          ? `Step 2 of 3: ${messages.checkout.locationHeading}`
          : `Step 3 of 3: ${messages.checkout.reviewHeading}`;
    runViewTransition(
      () => {
        setStep(next);
        setProblem(null);
        setStepAnnouncement(announcement);
      },
      () => {
        if (onReady) {
          onReady();
        } else {
          headingRef.current?.focus();
        }
      },
    );
  }, []);

  /** Removes everything this page holds about the delivery, and starts at the first step. */
  const startAgain = useCallback(() => {
    detailsKept.current = null;
    pinIntent.current++;
    payKey.current = null;
    for (const clear of [setName, setPhone, setEmail, setLandmark, setInstructions, setQuery, setPayerPhone])
      clear("");
    for (const clear of [setPlaceLabel, setLocationMessage, setNotice]) clear(null);
    setLocating(false);
    setResolvingPlace(false);
    setPlaces(null);
    setDestination(null);
    setQuote(null);
    setPreviousFee(null);
    setMethod(null);
    setDetailsIssues([]);
    setPayIssues([]);
    goTo("details");
  }, [goTo]);

  const load = useCallback(async () => {
    try {
      await ensureGuestSession();
      const currentCart = await refreshCart();
      if (!currentCart || !currentCart.checkoutId) {
        router.replace("/cart");
        return;
      }
      setBagPaying(currentCart.paymentPending);
      const current = await api<Checkout>(
        `/checkouts/${currentCart.checkoutId}`,
      );
      if (current.state === "PAYMENT_PENDING" && current.activeAttemptId) {
        router.replace(`/payment/${current.activeAttemptId}`);
        return;
      }
      if (current.state === "CONVERTED" && current.orderId) {
        router.replace(`/orders/${current.orderId}`);
        return;
      }
      const leftBehind = detailsKept.current === current.id && !current.recipient;
      if (leftBehind) startAgain();
      setCheckout(current);
      setLoadError(null);
      setClosed(false);
      if (current.recipient) {
        detailsKept.current = current.id;
        setName(current.recipient.name);
        setPhone(displayRwandaPhone(current.recipient.phone));
        setEmail(current.recipient.email ?? "");
        setPayerPhone((p) => p || displayRwandaPhone(current.recipient!.phone));
        setLandmark(current.recipient.landmark ?? "");
        setInstructions(current.recipient.instructions ?? "");
      } else if (!leftBehind) {
        const draft = mobile ? null : readCheckoutDraft(current.id);
        if (draft) {
          if (draft.name) setName(draft.name);
          if (draft.phone) {
            setPhone(draft.phone);
            setPayerPhone((p) => p || draft.phone || "");
          }
          if (draft.email) setEmail(draft.email);
          if (draft.landmark) setLandmark(draft.landmark);
          if (draft.instructions) setInstructions(draft.instructions);
        }
      }
      if (current.destination) {
        setDestination(current.destination);
        setPlaceLabel(
          KIGALI_ZONES.find(
            (zone) => zone.id === matchingZoneId(current.destination),
          )?.name ?? null,
        );
      } else {
        // Start from the location the shopper saved in the header, on the homepage or
        // a product page. It is still only a pin: the server quotes it on continue.
        const saved = readDeliveryLocation();
        if (saved) {
          setDestination(saved.point);
          setPlaceLabel(saved.label);
          setLocationMessage(savedLocationMessage(saved, true));
        }
      }
      if (current.quote) {
        setQuote({
          ...current.quote,
          checkoutId: current.id,
          checkoutRevision: current.revision,
          currency: "RWF",
        });
        setStep("payment");
      } else if (!leftBehind) {
        setStep("details");
      }
      // Without details there is no earlier try to explain: the next person starts afresh.
      if (current.lastAttempt?.state === "FAILED" && !current.quote && current.recipient) {
        setNotice(messages.payment.failedRecheck);
      }
    } catch (e) {
      setClosed(e instanceof ApiError && e.status === 404);
      setLoadError(e instanceof ApiError ? e.message : messages.errors.generic);
      return "failed";
    }
  }, [refreshCart, router, mobile, startAgain]);

  useEffect(() => {
    let active = true;
    void Promise.resolve().then(() => (active ? load() : null));
    return () => {
      active = false;
    };
  }, [load]);

  /** After a failed start: the notice goes away with its button, so the focus goes to the form. */
  async function retry() {
    retried.current = true;
    setTrying("busy");
    const failed = (await load()) === "failed";
    // Over either way: the button is needed again when a later load fails.
    setTrying(failed ? "same" : null);
    if (failed) focusSoon(TRY_AGAIN); // Otherwise the form opens, or another page.
  }
  const opened = checkout !== null && formOpen && !loadError;
  useEffect(() => {
    if (!opened || !retried.current) return;
    retried.current = false;
    headingRef.current?.focus();
  }, [opened]);

  useEffect(() => {
    void askAgain();
    const timer = window.setTimeout(() => setWaited(true), 2_000);
    return () => window.clearTimeout(timer);
  }, [askAgain]);

  useEffect(() => {
    if (!checkout || mobile) return;
    writeCheckoutDraft(checkout.id, {
      name,
      phone,
      email,
      landmark,
      instructions,
    });
  }, [checkout, name, phone, email, landmark, instructions, mobile]);

  useEffect(() => {
    const t = window.setInterval(() => setNow(Date.now()), 15_000);
    return () => window.clearInterval(t);
  }, []);

  // Place search: 300 ms debounce, IME-safe, stale responses cancelled.
  useEffect(() => {
    if (!placeSearch || composing) return;
    const q = query.trim();
    if (q.length < 2) return;
    const controller = new AbortController();
    const timer = window.setTimeout(async () => {
      try {
        const res = await api<{ items: PlaceSuggestion[] }>(
          `/places?q=${encodeURIComponent(q)}`,
          { signal: controller.signal },
        );
        setPlaces(res.items);
        setPlacesError(false);
      } catch (e) {
        if ((e as Error).name !== "AbortError") setPlacesError(true);
      }
    }, 300);
    return () => {
      controller.abort();
      window.clearTimeout(timer);
    };
  }, [query, composing, placeSearch]);

  useEffect(() => {
    if (step !== "payment" || methods !== null) return;
    api<{ methods: PaymentMethodCode[]; temporarilyUnavailable: boolean }>(
      "/payment-methods",
    )
      .then((res) => {
        setMethods(res.methods);
        setMethodsUnavailable(
          res.temporarilyUnavailable || res.methods.length === 0,
        );
        if (res.methods.length === 1) setMethod(res.methods[0]!);
      })
      .catch(() => {
        setMethods([]);
        setMethodsUnavailable(true);
      });
  }, [step, methods]);

  // The header's "Deliver to" picker stays on screen during checkout. A location chosen
  // there while the shopper is still on the delivery step moves the pin, like choosing
  // it here; the payment step's quote is never changed. Checkout's own choices are
  // saved too, so the header matches. `applyingSavedLocation` ignores those saves.
  const applyingSavedLocation = useRef(false);
  const savedLocationSync = useRef<{
    ready: boolean;
    step: StepKey;
    destination: Point | null;
    apply: (saved: SavedDeliveryLocation) => void;
  } | null>(null);

  function saveLocation(location: SavedDeliveryLocation) {
    applyingSavedLocation.current = true;
    try {
      writeDeliveryLocation(location);
    } finally {
      applyingSavedLocation.current = false;
    }
  }

  function applySavedLocation(saved: SavedDeliveryLocation) {
    pinIntent.current++;
    setResolvingPlace(false);
    setLocating(false);
    setDestination(saved.point);
    setPlaceLabel(saved.label);
    setQuote(null);
    setProblem(null);
    clearDetailsFieldError("use-my-location");
    setLocationMessage(savedLocationMessage(saved, false));
  }

  /** A checkout quote is the real fee: keep it on the matching saved location. */
  function rememberQuotedFee(point: Point | null, amountRwf: number) {
    const saved = readDeliveryLocation();
    if (!saved || saved.source === "area" || !samePoint(saved.point, point))
      return;
    saveLocation({
      ...saved,
      status: "DELIVERABLE",
      feeRwf: amountRwf,
      bandLabel: bandLabelForFee(amountRwf),
    });
  }

  useEffect(() => {
    savedLocationSync.current = {
      ready: checkout !== null,
      step,
      destination,
      apply: applySavedLocation,
    };
  });
  useEffect(
    () =>
      subscribeDeliveryLocation(() => {
        const sync = savedLocationSync.current;
        if (applyingSavedLocation.current || !sync?.ready) return;
        if (sync.step === "payment") return;
        const saved = readDeliveryLocation();
        if (saved && !samePoint(saved.point, sync.destination))
          sync.apply(saved);
      }),
    [],
  );

  function clearDetailsFieldError(fieldId: string) {
    setDetailsIssues((prev) =>
      prev.some((i) => i.fieldId === fieldId)
        ? prev.filter((i) => i.fieldId !== fieldId)
        : prev,
    );
  }

  function clearPayFieldError(fieldId: string) {
    setPayIssues((prev) =>
      prev.some((i) => i.fieldId === fieldId)
        ? prev.filter((i) => i.fieldId !== fieldId)
        : prev,
    );
  }

  function pickKigaliZone(zone: KigaliZone) {
    pinIntent.current++;
    setResolvingPlace(false);
    setLocating(false);
    setDestination(zone.point);
    setPlaceLabel(zone.name);
    setQuote(null);
    setProblem(null);
    clearDetailsFieldError("use-my-location");
    saveLocation(areaLocation(zone));
    setLocationMessage(
      `Area selected: ${zone.name}. This uses an approximate neighbourhood location. Add your building or gate landmark so our rider can find you.`,
    );
  }

  // A saved address only fills in the form: the server still checks the area and the fee. It is not
  // written to this device's delivery location, because the address belongs to the account.
  function pickSavedAddress(address: SavedAddress) {
    const { recipient, destination: point, label } = address;
    pinIntent.current++;
    setResolvingPlace(false);
    setLocating(false);
    setName(recipient.name);
    setPhone(displayRwandaPhone(recipient.phone));
    setLandmark(recipient.landmark ?? "");
    setInstructions(recipient.instructions ?? "");
    setDestination(point);
    setPlaceLabel(savedPlaceLabel(address));
    setQuote(null);
    setProblem(null);
    setDetailsIssues([]);
    setLocationMessage(`Delivery location: your saved address ${label}.`);
  }

  async function choosePlace(place: PlaceSuggestion) {
    const intent = ++pinIntent.current;
    setLocating(false);
    setResolvingPlace(true);
    try {
      const resolved = await api<{ label: string; point: Point }>(
        `/places/${encodeURIComponent(place.placeId)}`,
      );
      if (intent !== pinIntent.current) return;
      setDestination(resolved.point);
      setPlaceLabel(resolved.label);
      setQuote(null);
      setProblem(null);
      clearDetailsFieldError("use-my-location");
      saveLocation({
        source: "place",
        label: resolved.label,
        point: resolved.point,
        status: "UNCHECKED",
        feeRwf: null,
        bandLabel: null,
      });
      setLocationMessage(
        format(
          "Pin set to {place}. Add a landmark so our rider can find you.",
          {
            place: resolved.label,
          },
        ),
      );
    } catch {
      if (intent === pinIntent.current) setPlacesError(true);
    } finally {
      if (intent === pinIntent.current) setResolvingPlace(false);
    }
  }

  function useMyLocation() {
    const intent = ++pinIntent.current;
    setResolvingPlace(false);
    if (!("geolocation" in navigator)) {
      setLocationMessage(messages.checkout.locationUnavailable);
      return;
    }
    setLocating(true);
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        if (intent !== pinIntent.current) return;
        setLocating(false);
        const point = {
          lat: Math.round(pos.coords.latitude * 1e6) / 1e6,
          lng: Math.round(pos.coords.longitude * 1e6) / 1e6,
        };
        setDestination(point);
        setPlaceLabel(messages.checkout.currentLocation);
        setQuote(null);
        setProblem(null);
        clearDetailsFieldError("use-my-location");
        saveLocation({
          source: "current",
          label: messages.checkout.currentLocation,
          point,
          status: "UNCHECKED",
          feeRwf: null,
          bandLabel: null,
        });
        setLocationMessage(
          "Pin set to your current location. Add a landmark so our rider can find you.",
        );
      },
      (err) => {
        if (intent !== pinIntent.current) return;
        setLocating(false);
        setLocationMessage(
          err.code === err.PERMISSION_DENIED
            ? messages.checkout.locationDeclined
            : messages.checkout.locationUnavailable,
        );
      },
      { enableHighAccuracy: true, timeout: 15_000, maximumAge: 60_000 },
    );
  }

  function continueToLocation(event: React.FormEvent) {
    event.preventDefault();
    const issues: FieldIssue[] = [];
    if (!name.trim())
      issues.push({
        fieldId: "recipient-name",
        message: messages.checkout.nameRequired,
      });
    if (!toCanonicalRwandaPhone(phone))
      issues.push({
        fieldId: "recipient-phone",
        message: messages.checkout.phoneInvalid,
      });
    // M3b-2: an order with a marketplace shop's goods needs the address (receipt and private
    // tracking link); every other order keeps the optional field of DR-100.
    const emailIssue = needsRecipientEmail(checkout, cart)
      ? recipientEmailIssue(email)
      : email.trim() && !EMAIL_PATTERN.test(email.trim())
        ? messages.checkout.emailInvalid
        : null;
    if (emailIssue)
      issues.push({ fieldId: "recipient-email", message: emailIssue });
    setDetailsIssues(issues);
    if (issues.length) {
      focusFirstInvalid(issues, summaryRef.current);
      return;
    }
    goTo("delivery");
  }

  async function continueToPayment(event?: React.FormEvent) {
    event?.preventDefault();
    if (!checkout || quoting || resolvingPlace) return;
    const canonical = toCanonicalRwandaPhone(phone);
    const issues: FieldIssue[] = [];
    if (!name.trim())
      issues.push({
        fieldId: "recipient-name",
        message: messages.checkout.nameRequired,
      });
    if (!canonical)
      issues.push({
        fieldId: "recipient-phone",
        message: messages.checkout.phoneInvalid,
      });
    // M3b-2: an order with a marketplace shop's goods needs the address (receipt and private
    // tracking link); every other order keeps the optional field of DR-100.
    const emailIssue = needsRecipientEmail(checkout, cart)
      ? recipientEmailIssue(email)
      : email.trim() && !EMAIL_PATTERN.test(email.trim())
        ? messages.checkout.emailInvalid
        : null;
    if (emailIssue)
      issues.push({ fieldId: "recipient-email", message: emailIssue });
    if (!destination)
      issues.push({
        fieldId: "use-my-location",
        message: messages.checkout.pinRequired,
      });
    setDetailsIssues(issues);
    if (issues.length > 0) {
      if (issues.some((i) => i.fieldId.startsWith("recipient-"))) {
        goTo("details", () => focusFirstInvalid(issues, summaryRef.current));
      } else {
        focusFirstInvalid(issues, summaryRef.current);
      }
      return;
    }
    if (!payerPhone) setPayerPhone(phone);

    const activeQuoteValid =
      quote !== null && new Date(quote.validUntil).getTime() > Date.now();
    const unchanged =
      activeQuoteValid &&
      samePoint(destination, checkout.destination) &&
      checkout.recipient?.name === name.trim().replace(/\s+/g, " ") &&
      checkout.recipient?.phone === canonical &&
      (checkout.recipient?.email ?? "") === email.trim().toLowerCase() &&
      (checkout.recipient?.landmark ?? "") === landmark.trim() &&
      (checkout.recipient?.instructions ?? "") === instructions.trim();

    if (unchanged) {
      goTo("payment");
      return;
    }

    setQuoting(true);
    setProblem(null);
    try {
      const updated = await api<Checkout>(`/checkouts/${checkout.id}`, {
        method: "PATCH",
        body: {
          expectedRevision: checkout.revision,
          recipient: {
            name: name.trim(),
            phone: canonical,
            // DR-100: leave the key out when blank, so the server stores no address and
            // the contract's optional field stays absent rather than empty.
            ...(email.trim() ? { email: email.trim().toLowerCase() } : {}),
            ...(landmark.trim() ? { landmark: landmark.trim() } : {}),
            ...(instructions.trim()
              ? { instructions: instructions.trim() }
              : {}),
          },
          destination,
          destinationConfirmed: "CUSTOMER_CONFIRMED",
        },
      });
      // The save has committed even if quoting or the final read fails. Keep its
      // revision so one retry does not resubmit an obsolete expectedRevision.
      setCheckout(updated);
      detailsKept.current = updated.id;
      // PATCH supersedes any previous quote, even when only contact details
      // changed. Never let a failed refresh reuse that obsolete client quote.
      setQuote(null);
      const fresh = await api<Quote>(`/checkouts/${updated.id}/quotes`, {
        method: "POST",
        body: { expectedRevision: updated.revision },
      });
      const after = await api<Checkout>(`/checkouts/${updated.id}`);
      setCheckout(after);
      setPreviousFee(
        quote && quote.amountRwf !== fresh.amountRwf ? quote.amountRwf : null,
      );
      setQuote(fresh);
      rememberQuotedFee(after.destination, fresh.amountRwf);
      goTo("payment");
    } catch (e) {
      if (e instanceof ApiError && e.code === "VERSION_CONFLICT") {
        setNotice(messages.checkout.staleRevision);
        await load();
      } else if (
        e instanceof ApiError &&
        e.fieldErrors.some((f) => f.field.startsWith("recipient"))
      ) {
        const mapped = e.fieldErrors.map((f) => ({
          fieldId:
            f.field === "recipient.name"
              ? "recipient-name"
              : f.field === "recipient.email"
                ? "recipient-email"
                : "recipient-phone",
          message: f.message,
        }));
        setDetailsIssues(mapped);
        goTo("details", () => focusFirstInvalid(mapped, summaryRef.current));
      } else {
        setProblem(problemFrom(e, "quote"));
      }
    } finally {
      setQuoting(false);
    }
  }

  async function recalculate() {
    if (!checkout) return;
    setQuoting(true);
    setProblem(null);
    try {
      const latest = await api<Checkout>(`/checkouts/${checkout.id}`);
      if (detailsKept.current === latest.id && !latest.recipient) return await load();
      const fresh = await api<Quote>(`/checkouts/${latest.id}/quotes`, {
        method: "POST",
        body: { expectedRevision: latest.revision },
      });
      const after = await api<Checkout>(`/checkouts/${latest.id}`);
      setCheckout(after);
      if (quote && quote.amountRwf !== fresh.amountRwf) {
        setPreviousFee(quote.amountRwf);
      } else {
        setPreviousFee(null);
      }
      setQuote(fresh);
      rememberQuotedFee(after.destination, fresh.amountRwf);
    } catch (e) {
      setProblem(problemFrom(e, "quote"));
    } finally {
      setQuoting(false);
    }
  }

  async function pay(event: React.FormEvent) {
    event.preventDefault();
    if (
      !checkout ||
      !quote ||
      checkout.totalRwf === null ||
      paying ||
      uncertain ||
      pending ||
      paySubmitLock.current
    )
      return;
    const canonicalPayer = toCanonicalRwandaPhone(payerPhone);
    const issues: FieldIssue[] = [];
    if (!method)
      issues.push({
        fieldId: "method-first",
        message: messages.checkout.methodRequired,
      });
    if (!canonicalPayer)
      issues.push({
        fieldId: "payer-phone",
        message: messages.checkout.payingPhoneInvalid,
      });
    setPayIssues(issues);
    if (issues.length > 0) {
      focusFirstInvalid(issues, summaryRef.current);
      return;
    }
    paySubmitLock.current = true;
    setPaying(true);
    setProblem(null);
    try {
      await checkConnection(config, lang, checkout.cartId);
    } catch (error) {
      setProblem({
        kind: "generic",
        message:
          error instanceof ApiError ? error.message : messages.errors.network,
      });
      setPaying(false);
      paySubmitLock.current = false;
      return;
    }
    // One key per reviewed intent: a network retry replays the same intent, never a new one.
    payKey.current ??= newIdempotencyKey();
    let digest: string | null = null;
    try {
      if (config.pwaRecovery) {
        await beginRecovery(payKey.current, checkout.id);
        digest = fingerprint();
      }
      const attempt = await api<PaymentAttempt>(
        `/checkouts/${checkout.id}/payments`,
        {
          method: "POST",
          idempotencyKey: payKey.current,
          body: {
            expectedRevision: checkout.revision,
            quoteId: quote.id,
            acceptedTotalRwf: checkout.totalRwf,
            method,
            payerPhone: canonicalPayer,
          },
        },
      );
      setStepAnnouncement("Waiting for phone approval");
      runViewTransition(() => {
        router.push(`/payment/${attempt.id}`);
      });
    } catch (e) {
      if (
        config.pwaRecovery &&
        digest &&
        (!(e instanceof ApiError) ||
          !e.status ||
          e.status >= 500 ||
          ["UNCERTAIN", "PAYMENT_UNRESOLVED", "IDEMPOTENCY_CONFLICT"].includes(
            e.code,
          ))
      ) {
        setUncertain(true);
        setPaying(false);
        setProblem({
          kind: "generic",
          message: t(
            "Please don’t pay again. We’re checking your payment.",
            "Ne payez pas une deuxième fois. Nous vérifions votre paiement.",
          ),
        });
        window.dispatchEvent(new Event("bb:recovery"));
        return;
      }
      stopRecovery(digest);
      if (e instanceof ApiError && e.status === 0) {
        setProblem({ kind: "generic", message: messages.errors.network });
        setPaying(false);
        paySubmitLock.current = false;
        return; // keep the key: retrying resends the same intent
      }
      payKey.current = null;
      setPaying(false);
      paySubmitLock.current = false;
      if (!(e instanceof ApiError)) return setProblem(problemFrom(e, "pay"));
      if (e.code === "PAYMENT_UNRESOLVED") return void load();
      if (
        e.code === "QUOTE_EXPIRED" ||
        e.code === "QUOTE_INVALID" ||
        e.code === "VERSION_CONFLICT"
      ) {
        setNotice(
          e.code === "QUOTE_EXPIRED"
            ? messages.checkout.quoteExpired
            : messages.checkout.totalChanged,
        );
        await recalculate();
        return;
      }
      // M3b-2: a marketplace order refused for its missing e-mail address goes back to the
      // details step, where that field is.
      const emailErrors = e.fieldErrors.filter(
        (f) => f.field === "recipient.email",
      );
      if (emailErrors.length > 0) {
        const mapped = emailErrors.map((f) => ({
          fieldId: "recipient-email",
          message: f.message,
        }));
        setDetailsIssues(mapped);
        goTo("details", () => focusFirstInvalid(mapped, summaryRef.current));
        return;
      }
      if (e.fieldErrors.length > 0) {
        const mapped = e.fieldErrors.map((f) => ({
          fieldId: f.field === "method" ? "method-first" : "payer-phone",
          message: f.message,
        }));
        setPayIssues(mapped);
        focusFirstInvalid(mapped, summaryRef.current);
        return;
      }
      setProblem(problemFrom(e, "pay"));
    }
  }

  if (loadError) {
    return (
      <div className="stack-4">
        <h1 className="page-title">Checkout</h1>
        {closed && accountStatus !== "off" ? (
          <ClosedOrder paying={bagPaying} onRetry={() => void retry()} trying={trying} />
        ) : (
          <Notice
            tone={closed && bagPaying ? "warning" : "danger"}
            title={closed && bagPaying ? BAG_PAYING : loadError}
            actions={
              <Button id={TRY_AGAIN} variant="secondary" busy={trying === "busy"} busyLabel="Checking" onClick={() => void retry()}>
                {messages.catalog.retry}
              </Button>
            }
          >
            {closed && bagPaying && trying === "same" ? <p role="status">{STILL_PAYING}</p> : null}
          </Notice>
        )}
      </div>
    );
  }
  if (checkout && !formOpen && (step !== "details" || waited || !savedAddresses.loading))
    setFormOpen(true);
  if (!checkout || !formOpen) {
    return (
      <div className="stack-3">
        <h1 className="page-title">Checkout</h1>
        <p role="status" className="muted">
          {messages.a11y.loading}
        </p>
      </div>
    );
  }

  const visiblePlaces = placeSearch && query.trim().length >= 2 ? places : null;
  const quoteExpired = quote
    ? new Date(quote.validUntil).getTime() <= now
    : false;
  const deliveryFee = quote && !quoteExpired ? quote.amountRwf : null;
  const estimate = destination ? estimateDeliveryFee(destination) : null;
  const summaryDelivery =
    deliveryFee ??
    (bandsPricing && estimate && !estimate.staffReview
      ? estimate.feeRwf
      : null);
  const total = checkout.totalRwf;
  const activeZoneId = matchingZoneId(destination);
  const addressChoices = {
    addresses: savedAddresses.addresses,
    loading: savedAddresses.loading,
    failed: savedAddresses.failed,
    onPick: pickSavedAddress,
  };
  const fromAccount = savedAddressOf(savedAddresses.addresses, checkout);
  // M3b-2: both are false for every order without a marketplace shop's goods.
  const emailRequired = needsRecipientEmail(checkout, cart);
  const deliveryWindow = checkout.hasThirdPartyItems
    ? checkout.estimatedDeliveryWindow
    : null;

  return (
    <div className={styles.layout}>
      <div className={styles.main}>
        <p className="visually-hidden" role="status" aria-live="polite">
          {stepAnnouncement}
        </p>
        <StepProgress current={step} />
        {saleFlowClosedReason ? (
          <Notice tone="warning" title={saleFlowClosedReason} role="status" />
        ) : null}
        {cart ? (
          <a className={styles.mobileSummaryLink} href="#summary-title">
            <span>
              {summaryDelivery === null
                ? "Review items before delivery"
                : deliveryFee === null
                  ? "Review estimated total"
                  : "Review order summary"}
            </span>
            <strong className="tabular">
              <Money amount={cart.subtotalRwf + (summaryDelivery ?? 0)} />
            </strong>
          </a>
        ) : null}
        {notice ? <Notice tone="warning" title={notice} role="status" /> : null}

        {step === "details" ? (
          <form
            className={styles.form}
            onSubmit={continueToLocation}
            noValidate
          >
            <div className={styles.sheetCard}>
              <h1 ref={headingRef} tabIndex={-1} className={styles.stepTitle}>
                Your details
              </h1>
              <p className="muted">
                Who should we contact about this delivery?
              </p>
              <ErrorSummary ref={summaryRef} issues={detailsIssues} />
              <SavedAddressChoices place="top" {...addressChoices} />
              <TextField
                id="recipient-name"
                label={messages.checkout.recipientName}
                autoComplete="name"
                value={name}
                onChange={(e) => {
                  setName(e.target.value);
                  clearDetailsFieldError("recipient-name");
                }}
                maxLength={120}
                error={
                  detailsIssues.find((i) => i.fieldId === "recipient-name")
                    ?.message
                }
              />
              <TextField
                id="recipient-phone"
                label={messages.checkout.recipientPhone}
                type="tel"
                inputMode="tel"
                autoComplete="tel"
                placeholder="+250 7XX XXX XXX"
                value={phone}
                onChange={(e) => {
                  setPhone(e.target.value);
                  clearDetailsFieldError("recipient-phone");
                }}
                help={messages.checkout.recipientPhoneHelp}
                error={
                  detailsIssues.find((i) => i.fieldId === "recipient-phone")
                    ?.message
                }
              />
              {emailRequired ? (
                <TextField
                  id="recipient-email"
                  label={messages.checkout.recipientEmail}
                  type="email"
                  inputMode="email"
                  autoComplete="email"
                  value={email}
                  onChange={(e) => {
                    setEmail(e.target.value);
                    clearDetailsFieldError("recipient-email");
                  }}
                  maxLength={254}
                  help={MARKETPLACE_EMAIL_HELP}
                  error={
                    detailsIssues.find((i) => i.fieldId === "recipient-email")
                      ?.message
                  }
                />
              ) : (
                <details
                  className={styles.optionalDetails}
                  open={!!email || undefined}
                >
                  <summary>Add email for order updates (optional)</summary>
                  <TextField
                    id="recipient-email"
                    label={messages.checkout.recipientEmail}
                    type="email"
                    inputMode="email"
                    autoComplete="email"
                    optional
                    value={email}
                    onChange={(e) => {
                      setEmail(e.target.value);
                      clearDetailsFieldError("recipient-email");
                    }}
                    maxLength={254}
                    help={messages.checkout.recipientEmailHelp}
                    error={
                      detailsIssues.find((i) => i.fieldId === "recipient-email")
                        ?.message
                    }
                  />
                </details>
              )}
              <CheckoutAccountNote />
              <SavedAddressChoices place="below" {...addressChoices} />
              {guestWords ? (
                <p className="label-text muted">{messages.checkout.noAccount}</p>
              ) : null}
              <CheckoutSignIn />
              <Button type="submit" full>
                Continue to delivery
              </Button>
            </div>
          </form>
        ) : null}

        {step === "delivery" ? (
          <form className={styles.form} onSubmit={continueToPayment} noValidate>
            <div className={styles.sheetCard}>
              <h1 ref={headingRef} tabIndex={-1} className={styles.stepTitle}>
                {messages.checkout.locationHeading}
              </h1>
              <ErrorSummary ref={summaryRef} issues={detailsIssues} />
              <div className={styles.panel}>
                <Button
                  id="use-my-location"
                  variant="secondary"
                  full
                  onClick={useMyLocation}
                  busy={locating}
                  busyLabel={messages.checkout.locating}
                >
                  <LocateFixed size={18} aria-hidden="true" />{" "}
                  {messages.checkout.useMyLocation}
                </Button>
                <p className="label-text muted">
                  {messages.checkout.locationExplain}
                </p>
                {detailsIssues.some((i) => i.fieldId === "use-my-location") ? (
                  <p role="alert" className="label-text u-danger u-w-500">
                    {
                      detailsIssues.find((i) => i.fieldId === "use-my-location")
                        ?.message
                    }
                  </p>
                ) : null}
              </div>

              <DeliveryZonePicker
                selectedZoneId={activeZoneId}
                onSelectZone={pickKigaliZone}
              />

              {placeSearch ? (
                <div className="stack-2">
                  <TextField
                    id="place-search"
                    label={messages.checkout.searchPlace}
                    type="search"
                    placeholder={messages.checkout.searchPlacePlaceholder}
                    value={query}
                    onChange={(e) => setQuery(e.target.value)}
                    onCompositionStart={() => setComposing(true)}
                    onCompositionEnd={() => setComposing(false)}
                    optional
                    autoComplete="off"
                  />
                  {placesError ? (
                    <p className="label-text muted">
                      {messages.checkout.placesUnavailable}
                    </p>
                  ) : null}
                  {visiblePlaces && visiblePlaces.length === 0 ? (
                    <p className="label-text muted">
                      {messages.checkout.noPlaceResults}
                    </p>
                  ) : null}
                  {visiblePlaces && visiblePlaces.length > 0 ? (
                    <ul
                      className={styles.places}
                      aria-label={messages.checkout.placeResults}
                    >
                      {visiblePlaces.map((p) => (
                        <li key={p.placeId}>
                          <button
                            type="button"
                            className={styles.placeButton}
                            onClick={() => void choosePlace(p)}
                          >
                            <strong>{p.label}</strong>
                            {p.secondary ? (
                              <span className="label-text muted">
                                {" "}
                                · {p.secondary}
                              </span>
                            ) : null}
                          </button>
                        </li>
                      ))}
                    </ul>
                  ) : null}
                  {googlePlaces ? (
                    <img
                      className={styles.googleAttribution}
                      src="/images/attribution/google-maps.svg"
                      alt="Google Maps"
                      width={98}
                      height={18}
                    />
                  ) : null}
                </div>
              ) : null}

              {locationMessage ? (
                <p role="status" aria-live="polite" className="label-text">
                  {locationMessage}
                </p>
              ) : null}

              {destination ? (
                <DeliveryLocationCard
                  placeLabel={placeLabel}
                  bandsPricing={bandsPricing}
                  estimate={estimate}
                />
              ) : null}

              <details
                className={styles.optionalDetails}
                open={!!(landmark || instructions) || undefined}
              >
                <summary>
                  Add landmark or delivery instructions (optional)
                </summary>
                <TextField
                  id="landmark"
                  label={messages.checkout.landmark}
                  optional
                  placeholder={messages.checkout.landmarkPlaceholder}
                  value={landmark}
                  onChange={(e) => setLandmark(e.target.value)}
                  maxLength={240}
                />
                <TextAreaField
                  id="instructions"
                  label={messages.checkout.instructions}
                  optional
                  value={instructions}
                  onChange={(e) => setInstructions(e.target.value)}
                  maxLength={500}
                />
              </details>
              {destination ? (
                <SaveThisAddress
                  draft={{
                    name,
                    phone: toCanonicalRwandaPhone(phone),
                    landmark,
                    instructions,
                    destination,
                  }}
                  addresses={savedAddresses.addresses}
                  onSaved={savedAddresses.add}
                />
              ) : null}
              {quoteExpired ? (
                <Notice tone="warning" title={messages.checkout.quoteExpired} />
              ) : null}
              <ProblemNotice
                problem={problem}
                onRetry={() => void continueToPayment()}
              />
              <Button
                type="submit"
                full
                busy={quoting || resolvingPlace}
                busyLabel={
                  resolvingPlace
                    ? messages.a11y.loading
                    : messages.checkout.calculating
                }
              >
                {messages.checkout.continueToPayment}
              </Button>
              <Button variant="quiet" onClick={() => goTo("details")}>
                Back to details
              </Button>
            </div>
          </form>
        ) : null}

        {step === "payment" && quote ? (
          <form className={styles.form} onSubmit={pay} noValidate>
            <div className={styles.sheetCard}>
              <h1 ref={headingRef} tabIndex={-1} className={styles.stepTitle}>
                {messages.checkout.reviewHeading}
              </h1>
              <ErrorSummary ref={summaryRef} issues={payIssues} />
              <DeliveryAddress
                recipient={checkout.recipient}
                destination={checkout.destination}
                placeLabel={fromAccount ? savedPlaceLabel(fromAccount) : placeLabel}
              />
              <CheckoutAccountNote />
              {previousFee !== null ? (
                <Notice
                  tone="warning"
                  title={messages.checkout.quoteChanged}
                  role="status"
                >
                  <p>
                    {format(messages.checkout.previousAmount, {
                      amount: formatRwf(previousFee),
                    })}
                  </p>
                </Notice>
              ) : null}
              <div className={styles.panel}>
                <div className={styles.row}>
                  <span>{messages.checkout.products}</span>
                  <Money amount={checkout.productsRwf} />
                </div>
                <div className={styles.row}>
                  <span>{messages.checkout.delivery}</span>
                  <Money amount={quote.amountRwf} />
                </div>
                <PickupLegs checkout={checkout} />
                {total !== null ? (
                  <div className={`${styles.row} ${styles.totalRow}`}>
                    <span>{messages.checkout.total}</span>
                    <Money amount={total} />
                  </div>
                ) : null}
                <p className="label-text muted">{quote.serviceDescription}</p>
                {deliveryWindow ? (
                  <p className={styles.deliveryWindow}>
                    <span>Estimated delivery</span>
                    <strong>{deliveryWindow}</strong>
                  </p>
                ) : null}
                {quoteExpired ? (
                  <Notice
                    tone="warning"
                    title={messages.checkout.quoteExpired}
                    actions={
                      <Button
                        variant="secondary"
                        busy={quoting}
                        onClick={() => void recalculate()}
                      >
                        {messages.checkout.recalculate}
                      </Button>
                    }
                  />
                ) : (
                  <p className="label-text muted">
                    {format(messages.checkout.quoteValidUntil, {
                      time: formatKigaliTime(quote.validUntil),
                    })}
                  </p>
                )}
              </div>

              {methods === null ? (
                <p role="status" className="muted">
                  {messages.a11y.loading}
                </p>
              ) : methodsUnavailable ? (
                <Notice
                  tone="warning"
                  title={messages.checkout.methodUnavailable}
                />
              ) : (
                <fieldset
                  className={styles.methods}
                  aria-describedby={
                    payIssues.some((i) => i.fieldId === "method-first")
                      ? "method-error"
                      : undefined
                  }
                >
                  <legend>{messages.checkout.networkLabel}</legend>
                  <div className={styles.methodGrid}>
                    {methods.map((m, i) => (
                      <span key={m} className={styles.method}>
                        <input
                          id={i === 0 ? "method-first" : `method-${m}`}
                          type="radio"
                          name="method"
                          value={m}
                          checked={method === m}
                          onChange={() => {
                            setMethod(m);
                            clearPayFieldError("method-first");
                          }}
                        />
                        <label
                          htmlFor={i === 0 ? "method-first" : `method-${m}`}
                          className={styles.methodLabel}
                          data-method={m}
                        >
                          <span
                            className={styles.methodDot}
                            data-method={m}
                            aria-hidden="true"
                          />
                          <span>{messages.methods[m]}</span>
                        </label>
                      </span>
                    ))}
                  </div>
                  {payIssues.some((i) => i.fieldId === "method-first") ? (
                    <p
                      id="method-error"
                      role="alert"
                      className="label-text u-danger u-w-500 u-mt-2"
                    >
                      {messages.checkout.methodRequired}
                    </p>
                  ) : null}
                </fieldset>
              )}

              <TextField
                id="payer-phone"
                label={messages.checkout.payingPhone}
                type="tel"
                inputMode="tel"
                autoComplete="tel"
                placeholder="+250 7XX XXX XXX"
                value={payerPhone}
                onChange={(e) => {
                  setPayerPhone(e.target.value);
                  clearPayFieldError("payer-phone");
                }}
                help={messages.checkout.payingPhoneHelp}
                error={
                  payIssues.find((i) => i.fieldId === "payer-phone")?.message
                }
              />
              <Notice title={messages.checkout.beforePayment} />
              {demoScenarios ? (
                <div className={`${styles.panel} ${styles.demoHint}`}>
                  <p>
                    <strong>Demo payment simulator.</strong> No real money
                    moves. The last three digits of the paying number choose the
                    simulated outcome:
                  </p>
                  <ul>
                    {demoScenarios.map((s) => (
                      <li key={s.suffix}>
                        <span className="tabular">…{s.suffix}</span>: {s.label}
                      </li>
                    ))}
                  </ul>
                </div>
              ) : null}
              <p className="label-text">
                By placing this order you accept the{" "}
                <Link href="/help/terms">{messages.checkout.termsLink}</Link>.
                Read the{" "}
                <Link href="/help/privacy">
                  {messages.checkout.privacyLink}
                </Link>
                .
              </p>
              <ProblemNotice
                problem={problem}
                onRetry={() => void recalculate()}
              />
              <div className={styles.payBar}>
                <Button
                  type="submit"
                  full
                  busy={paying}
                  busyLabel={messages.checkout.starting}
                  disabled={
                    paying ||
                    uncertain ||
                    pending ||
                    (mobile && !online) ||
                    methodsUnavailable ||
                    quoteExpired ||
                    total === null
                  }
                >
                  {total !== null
                    ? format(messages.checkout.payButton, {
                        amount: formatRwf(total),
                      })
                    : messages.checkout.reviewHeading}
                </Button>
                <p className={styles.payNote}>
                  <PaymentNote />
                </p>
                <Button variant="quiet" onClick={() => goTo("delivery")}>
                  {messages.checkout.changeLocation}
                </Button>
              </div>
            </div>
          </form>
        ) : null}
      </div>
      <CheckoutSummary cart={cart} deliveryRwf={summaryDelivery} />
    </div>
  );
}

function DeliveryLocationCard({
  placeLabel,
  bandsPricing,
  estimate,
}: {
  placeLabel: string | null;
  bandsPricing: boolean;
  estimate: DeliveryEstimate | null;
}) {
  return (
    <div className={styles.locationCard}>
      <p className="label-text">
        <strong>{placeLabel ?? messages.checkout.savedLocation}</strong>
      </p>
      {bandsPricing && estimate ? (
        estimate.staffReview ? (
          <p className="label-text u-danger">
            {messages.checkout.estimateStaffReview}
          </p>
        ) : (
          <p className={styles.locationFee}>
            {format(messages.checkout.estimateFee, {
              amount: formatRwf(estimate.feeRwf),
              band: estimate.bandLabel,
            })}
          </p>
        )
      ) : (
        <p className={styles.locationMeta}>{messages.checkout.feeNextStep}</p>
      )}
      <p className="label-text muted">{messages.checkout.locationHelp}</p>
    </div>
  );
}

function DeliveryAddress({
  recipient,
  destination,
  placeLabel,
}: {
  recipient: Checkout["recipient"];
  destination: Point | null;
  placeLabel: string | null;
}) {
  if (!recipient || !destination) return null;
  return (
    <section
      className={styles.panel + " " + styles.destinationDetails}
      aria-label="Delivery details"
    >
      <h2 className="u-body-size u-w-600">Deliver to</h2>
      <p>
        <strong>{recipient.name}</strong> ·{" "}
        {displayRwandaPhone(recipient.phone)}
      </p>
      {recipient.email ? <p>{recipient.email}</p> : null}
      <p>{placeLabel ?? messages.checkout.savedLocation}</p>
      {recipient.landmark ? <p>Landmark: {recipient.landmark}</p> : null}
      {recipient.instructions ? (
        <p>Instructions: {recipient.instructions}</p>
      ) : null}
    </section>
  );
}

function ProblemNotice({
  problem,
  onRetry,
}: {
  problem: Problem | null;
  onRetry: () => void;
}) {
  if (!problem) return null;
  switch (problem.kind) {
    case "outside":
      return (
        <Notice
          tone="warning"
          title={messages.checkout.outsideCoverageTitle}
          role="alert"
          actions={
            <ButtonLink href="/help" variant="secondary">
              {messages.checkout.contactSupport}
            </ButtonLink>
          }
        >
          <p>{messages.checkout.outsideCoverage}</p>
        </Notice>
      );
    case "route":
      return (
        <Notice
          tone="warning"
          title={problem.message}
          role="alert"
          actions={
            <>
              <Button variant="secondary" onClick={onRetry}>
                {messages.checkout.retry}
              </Button>
              <ButtonLink href="/help" variant="quiet">
                {messages.checkout.contactSupport}
              </ButtonLink>
            </>
          }
        />
      );
    case "parcel":
      return (
        <Notice
          tone="warning"
          title={problem.message}
          role="alert"
          actions={
            <ButtonLink href="/cart" variant="secondary">
              {messages.payment.returnToCart}
            </ButtonLink>
          }
        />
      );
    case "bag":
      return (
        <Notice
          tone="warning"
          title={problem.title}
          role="alert"
          actions={
            <ButtonLink href="/cart" variant="secondary">
              {messages.payment.returnToCart}
            </ButtonLink>
          }
        >
          <p>{problem.body}</p>
        </Notice>
      );
    case "stock":
      return (
        <Notice
          tone="warning"
          title={messages.checkout.stockChanged}
          role="alert"
          actions={
            <ButtonLink href="/cart" variant="secondary">
              {messages.payment.returnToCart}
            </ButtonLink>
          }
        />
      );
    case "paused":
      return <Notice tone="warning" title={problem.message} role="alert" />;
    default:
      return <Notice tone="danger" title={problem.message} role="alert" />;
  }
}
