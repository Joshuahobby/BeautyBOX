"use client";

import Link from "next/link";
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { LocateFixed, MapPin, Search } from "lucide-react";
import {
  trapFocus,
  useCloseOnNavigation,
} from "@/components/layout/HeaderClient";
import { api, ensureGuestSession } from "@/lib/api-client";
import {
  areaLocation,
  clearDeliveryLocation,
  CURRENT_LOCATION_LABEL,
  feeText,
  roundPoint,
  writeDeliveryLocation,
  type DeliveryLocationSource,
  type SavedDeliveryLocation,
} from "@/lib/delivery-location";
import { KIGALI_ZONES, type KigaliZone } from "@/lib/kigali-zones";
import type { PlaceSuggestion, Point } from "@/lib/types";
import { useDeliveryLocation } from "@/lib/use-delivery-location";
import { messages } from "@/messages";
import { formatRwf } from "@/modules/shared/money";
import styles from "./DeliveryPicker.module.css";

// The shop's delivery location picker (DR-093). One dialog serves every "Deliver to"
// control: the header pill and phone row, the homepage fee band and the product page.
// Shoppers can use their current location, search for a place (where the server has
// place search) or pick a Kigali area. Each pin is checked against the shop's coverage
// (POST /delivery/check, CC-31) before it is saved, so a location we cannot deliver to
// is never shown as deliverable. Checkout confirms the exact fee before payment.

type DeliveryCheck = {
  status: "DELIVERABLE" | "STAFF_REVIEW" | "OUTSIDE_COVERAGE";
  feeRwf: number | null;
  bandLabel: string | null;
};

type PickerContextValue = {
  /** Opens the picker; focus returns to `opener` when it closes. */
  openPicker: (opener: HTMLElement | null, openerId: string) => void;
  /** The id of the control that opened the picker, while it is open (aria-expanded). */
  openedBy: string | null;
};

const PickerContext = createContext<PickerContextValue | null>(null);

export function useDeliveryPicker(): PickerContextValue {
  const value = useContext(PickerContext);
  if (!value)
    throw new Error("useDeliveryPicker needs a DeliveryPickerProvider");
  return value;
}

/** Spoken and written confirmation after a location is saved. */
export function savedMessage(location: SavedDeliveryLocation): string {
  const where =
    location.source === "current" ? "your current location" : location.label;
  if (location.status === "STAFF_REVIEW")
    return `Delivering to ${where}. It is over 20 km from our shop, so our team sets the fee before you pay.`;
  if (location.feeRwf === null)
    return `Delivering to ${where}. Your delivery fee is shown at checkout, before you pay.`;
  return `Delivering to ${where}. Delivery fee ${formatRwf(location.feeRwf)}, confirmed at checkout.`;
}

export function DeliveryPickerProvider({
  placeSearch,
  children,
}: {
  placeSearch: boolean;
  children: ReactNode;
}) {
  const [opener, setOpener] = useState<HTMLElement | null>(null);
  const [openerId, setOpenerId] = useState<string | null>(null);
  const [open, setOpen] = useState(false);
  const [announcement, setAnnouncement] = useState("");

  const openPicker = useCallback((next: HTMLElement | null, id: string) => {
    setOpener(next);
    setOpenerId(id);
    setAnnouncement("");
    setOpen(true);
  }, []);
  const close = useCallback(
    (message?: string) => {
      setOpen(false);
      if (message) setAnnouncement(message);
      window.setTimeout(() => opener?.focus(), 0);
    },
    [opener],
  );
  useCloseOnNavigation(() => setOpen(false));

  const value = useMemo(
    () => ({ openPicker, openedBy: open ? openerId : null }),
    [openPicker, open, openerId],
  );

  return (
    <PickerContext.Provider value={value}>
      {children}
      <p role="status" className="visually-hidden">
        {announcement}
      </p>
      {open ? <PickerDialog placeSearch={placeSearch} onClose={close} /> : null}
    </PickerContext.Provider>
  );
}

type Notice = { tone: "error" | "info"; text: string };

function PickerDialog({
  placeSearch,
  onClose,
}: {
  placeSearch: boolean;
  onClose: (message?: string) => void;
}) {
  const saved = useDeliveryLocation();
  const panel = useRef<HTMLDivElement>(null);
  const titleId = useId();
  const introId = useId();
  const searchId = useId();
  // The last location action wins over slower GPS, place and check responses.
  const intent = useRef(0);
  const [busy, setBusy] = useState<"gps" | "place" | null>(null);
  const [notice, setNotice] = useState<Notice | null>(null);
  const [query, setQuery] = useState("");
  const [composing, setComposing] = useState(false);
  const [places, setPlaces] = useState<PlaceSuggestion[] | null>(null);
  const [placesError, setPlacesError] = useState(false);

  useEffect(() => {
    const root = panel.current;
    (
      root?.querySelector<HTMLElement>('[aria-pressed="true"]') ??
      root?.querySelector<HTMLElement>("[data-picker-start]")
    )?.focus();
    const previous = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      document.body.style.overflow = previous;
    };
  }, []);

  // Place search: 300 ms debounce, IME-safe, stale responses cancelled (as at checkout).
  useEffect(() => {
    if (!placeSearch || composing) return;
    const q = query.trim();
    if (q.length < 2) return;
    const controller = new AbortController();
    const timer = window.setTimeout(async () => {
      try {
        await ensureGuestSession();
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

  function finish(location: SavedDeliveryLocation) {
    writeDeliveryLocation(location);
    onClose(savedMessage(location));
  }

  async function checkAndSave(
    ticket: number,
    point: Point,
    source: Exclude<DeliveryLocationSource, "area">,
    label: string,
  ) {
    let check: DeliveryCheck | null = null;
    try {
      await ensureGuestSession();
      check = await api<DeliveryCheck>("/delivery/check", {
        method: "POST",
        body: point,
      });
    } catch {
      // The pin is still useful: checkout checks it again with the quote.
      check = null;
    }
    if (ticket !== intent.current) return;
    setBusy(null);
    if (check?.status === "OUTSIDE_COVERAGE") {
      setNotice({
        tone: "error",
        text:
          source === "current"
            ? "We don't deliver to your current location yet. We deliver within the City of Kigali: search for a place or pick your area."
            : `We don't deliver to ${label} yet. We deliver within the City of Kigali: try another place or pick your area.`,
      });
      return;
    }
    finish({
      source,
      label,
      point,
      status: check ? check.status : "UNCHECKED",
      feeRwf: check?.status === "DELIVERABLE" ? check.feeRwf : null,
      bandLabel: check?.status === "DELIVERABLE" ? check.bandLabel : null,
    });
  }

  function locateMe() {
    if (busy === "gps") return;
    const ticket = ++intent.current;
    setNotice(null);
    if (!("geolocation" in navigator)) {
      setNotice({ tone: "error", text: unavailableText(placeSearch) });
      return;
    }
    setBusy("gps");
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        if (ticket !== intent.current) return;
        void checkAndSave(
          ticket,
          roundPoint({ lat: pos.coords.latitude, lng: pos.coords.longitude }),
          "current",
          CURRENT_LOCATION_LABEL,
        );
      },
      (err) => {
        if (ticket !== intent.current) return;
        setBusy(null);
        setNotice({
          tone: "error",
          text:
            err.code === err.PERMISSION_DENIED
              ? declinedText(placeSearch)
              : unavailableText(placeSearch),
        });
      },
      { enableHighAccuracy: true, timeout: 15_000, maximumAge: 60_000 },
    );
  }

  async function choosePlace(place: PlaceSuggestion) {
    if (busy === "place") return;
    const ticket = ++intent.current;
    setNotice(null);
    setBusy("place");
    let resolved: { label: string; point: Point } | null = null;
    try {
      await ensureGuestSession();
      resolved = await api<{ label: string; point: Point }>(
        `/places/${encodeURIComponent(place.placeId)}`,
      );
    } catch {
      resolved = null;
    }
    if (ticket !== intent.current) return;
    if (!resolved) {
      setBusy(null);
      setPlacesError(true);
      return;
    }
    await checkAndSave(
      ticket,
      roundPoint(resolved.point),
      "place",
      resolved.label,
    );
  }

  function chooseArea(zone: KigaliZone) {
    intent.current++;
    setBusy(null);
    finish(areaLocation(zone));
  }

  function forget() {
    intent.current++;
    clearDeliveryLocation();
    onClose("Saved delivery location forgotten.");
  }

  const visiblePlaces = placeSearch && query.trim().length >= 2 ? places : null;
  const savedPin = saved && saved.source !== "area" ? saved : null;

  return (
    <div className={styles.root}>
      <div
        className={styles.scrim}
        aria-hidden="true"
        onClick={() => onClose()}
      />
      <div
        ref={panel}
        className={styles.sheet}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={introId}
        onKeyDown={(event) => trapFocus(event, panel.current, () => onClose())}
      >
        <div className={styles.head}>
          <h2 id={titleId}>Where should we deliver?</h2>
          <button
            type="button"
            className={styles.close}
            onClick={() => onClose()}
            aria-label="Close delivery location"
          >
            ✕
          </button>
        </div>
        <div className={styles.body}>
          <p id={introId} className={styles.intro}>
            We deliver in Kigali from our shop at Silverback Mall, Kicukiro. Set
            your location to see your delivery fee.
          </p>

          {savedPin ? (
            <p className={styles.saved}>
              <MapPin size={16} aria-hidden="true" />
              <span>
                Saved: <strong>{savedPin.label}</strong> · {feeText(savedPin)}
              </span>
            </p>
          ) : null}

          <button
            type="button"
            data-picker-start=""
            className={styles.gps}
            onClick={locateMe}
            aria-busy={busy === "gps" || undefined}
          >
            <LocateFixed size={18} aria-hidden="true" />
            <span>
              {busy === "gps"
                ? messages.checkout.locating
                : messages.checkout.useMyLocation}
            </span>
          </button>
          <p className={styles.help}>
            Your browser asks before sharing your location.
          </p>

          {notice ? (
            <p
              role={notice.tone === "error" ? "alert" : "status"}
              className={
                styles.notice +
                (notice.tone === "error" ? " " + styles.noticeError : "")
              }
            >
              {notice.text}
            </p>
          ) : null}

          {placeSearch ? (
            <div className={styles.search}>
              <label htmlFor={searchId} className={styles.label}>
                {messages.checkout.searchPlace}
              </label>
              <div className={styles.searchBox}>
                <Search size={18} aria-hidden="true" />
                <input
                  id={searchId}
                  type="search"
                  autoComplete="off"
                  enterKeyHint="search"
                  placeholder={messages.checkout.searchPlacePlaceholder}
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  onCompositionStart={() => setComposing(true)}
                  onCompositionEnd={() => setComposing(false)}
                />
              </div>
              {placesError ? (
                <p className={styles.help}>
                  Place search is unavailable right now. Use your current
                  location or pick your area.
                </p>
              ) : null}
              {busy === "place" ? (
                <p className={styles.help} role="status">
                  Checking this place…
                </p>
              ) : null}
              {visiblePlaces && visiblePlaces.length === 0 ? (
                <p className={styles.help}>
                  No matching places. Use your current location or pick your
                  area.
                </p>
              ) : null}
              {visiblePlaces && visiblePlaces.length > 0 ? (
                <ul
                  className={styles.places}
                  aria-label={messages.checkout.placeResults}
                >
                  {visiblePlaces.map((place) => (
                    <li key={place.placeId}>
                      <button
                        type="button"
                        className={styles.place}
                        onClick={() => void choosePlace(place)}
                      >
                        <MapPin size={16} aria-hidden="true" />
                        <span>
                          <span className={styles.placeName}>
                            {place.label}
                          </span>
                          {place.secondary ? (
                            <span className={styles.placeHint}>
                              {place.secondary}
                            </span>
                          ) : null}
                        </span>
                      </button>
                    </li>
                  ))}
                </ul>
              ) : null}
            </div>
          ) : null}

          <h3 className={styles.areasTitle}>Or pick your area</h3>
          <ul className={styles.areas} aria-label="Choose a delivery area">
            {KIGALI_ZONES.map((zone) => {
              const on = saved?.source === "area" && saved.areaId === zone.id;
              return (
                <li key={zone.id}>
                  <button
                    type="button"
                    aria-pressed={on}
                    className={styles.area + (on ? " " + styles.areaOn : "")}
                    onClick={() => chooseArea(zone)}
                  >
                    <span className={styles.areaName}>
                      <span>{zone.name}</span>
                      <span className={styles.areaHint}>{zone.sectorHint}</span>
                    </span>
                    <span className={styles.areaFee + " tabular"}>
                      {formatRwf(zone.bandFeeRwf)}
                    </span>
                  </button>
                </li>
              );
            })}
          </ul>

          <p className={styles.note}>
            Area fees are a guide. Your exact delivery fee and total are
            confirmed at checkout, before you pay.
          </p>
          <div className={styles.footer}>
            <Link
              href="/help/delivery-returns"
              className={styles.link}
              onClick={() => onClose()}
            >
              How delivery works <span aria-hidden="true">›</span>
            </Link>
            {saved ? (
              <button type="button" className={styles.forget} onClick={forget}>
                Forget saved location
              </button>
            ) : null}
          </div>
        </div>
      </div>
    </div>
  );
}

function declinedText(placeSearch: boolean) {
  return placeSearch
    ? "Location access was declined. Search for a place or pick your area instead."
    : "Location access was declined. Pick your area instead.";
}

function unavailableText(placeSearch: boolean) {
  return placeSearch
    ? "We couldn't get your location. Search for a place or pick your area instead."
    : "We couldn't get your location. Pick your area instead.";
}
