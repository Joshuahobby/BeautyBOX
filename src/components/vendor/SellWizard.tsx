"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { Check, ChevronLeft, ChevronRight, MapPin } from "lucide-react";
import { Button, ButtonLink } from "@/components/ui/Button";
import { Notice } from "@/components/ui/Notice";
import { TextAreaField, TextField } from "@/components/ui/TextField";
import { api, ApiError, isDefiniteRejection, NETWORK_MESSAGE, newIdempotencyKey } from "@/lib/api-client";
import { prepareUploadFiles, UploadFileError } from "@/lib/image-resize";
import {
  autosavePlan,
  autosaveSource,
  autosaveStatusText,
  dispatchStepBody,
  dispatchStepErrors,
  documentsStepBody,
  documentsStepErrors,
  editingFlags,
  effectiveGaps,
  type DraftConflict,
  firstErrorField,
  hydrateOnboardingForm,
  logoAlt,
  mergeConflictReload,
  mergeDocumentRefresh,
  msUntilExpiry,
  normalizeFieldErrors,
  openCodeNotice,
  rejectedFromFieldErrors,
  reloadSnapshot,
  repairFor,
  resolveSubmitRejection,
  shopStepBody,
  shopStepErrors,
  slugFrom,
  restoreSavedGroup,
  type AutosaveForm,
  type Entity,
  type OnboardingFormValues,
  type PayoutMethod,
  type RejectedValues,
  type StepUpChallenge,
  type SubmitFailure,
  type SubmitProblem,
} from "@/lib/vendor-onboarding-form";
import { useSaveQueue, type SaveContext, type SaveFailure } from "@/lib/use-debounced-save";
import { uploadKycDocument, uploadShopLogo, type KycDocType } from "@/lib/vendor-upload";
import { clearSellerDraftsHere, draftKey, onSellerSignOut, restoreDraft, serializeDraft, type SellerDraft } from "@/lib/seller-draft";
import type { SellerAgreement } from "@/lib/seller-agreement";
import { customForm, describeHours, type HoursChoice } from "@/lib/weekly-hours";
import type { VendorOnboardingState } from "@/modules/vendors/onboarding";
import { DOC_STATUS_LABEL, DOC_STATUS_TONE, DOC_TYPE_LABEL, ENTITY_TYPE_LABEL, KIGALI_SECTORS, missingLabel, PAYOUT_METHOD_LABEL } from "./labels";
import { OpeningHoursFields } from "./OpeningHoursFields";
import { SellerAgreementPanel } from "./SellerAgreementPanel";
import { StepUpDialog } from "./StepUpDialog";
import { TurnstileWidget } from "./TurnstileWidget";
import styles from "./Vendor.module.css";

type Shop = VendorOnboardingState;
type Step = 1 | 2 | 3 | 4;

const STEP_NAMES: Record<Step, string> = { 1: "Your shop", 2: "Documents", 3: "Dispatch and payout", 4: "Review and send" };
const FILE_TYPES = "image/jpeg,image/png,image/webp,application/pdf";
const BADGE = { ok: styles.badgeOk, warn: styles.badgeWarn, danger: styles.badgeDanger, plain: styles.badge } as const;

const clampStep = (value: number): Step => (value >= 4 ? 4 : value <= 1 ? 1 : (value as Step));

type Notice_ = { tone: "success" | "danger" | "warning"; text: string; conflict?: boolean };

/** How long the follow-up look at the application may take before the seller is offered to look again. */
const FOLLOW_UP_TIMEOUT_MS = 15_000;
/** How long one autosave may take before it counts as not saved. */
const AUTOSAVE_TIMEOUT_MS = 15_000;
/** How long reading the latest draft after a version conflict may take. */
const CONFLICT_READ_TIMEOUT_MS = 15_000;
/** How long the screen waits, after a reload, for the save sent as the old page closed to arrive. */
const SETTLE_BOUND_MS = 3_000;
/** Kept in this tab only while a final save may still be on its way. No field values are kept. */
const FINAL_SAVE_MARKER = "beautybox:sell-final-save";

const CONFLICT_NOTICE = "We loaded the latest version of your application. Check your details before you continue.";
const SIGNED_OUT_NOTICE = "Sign-out started on another screen. Reload to check your account.";
const ACCOUNT_CHANGED_NOTICE = "A different account is signed in now. This screen stopped saving. Sign in again to continue.";
const SESSION_ENDED_NOTICE = "You are signed out. Sign in again to keep saving your application.";
const RECHECK_FAILED = "We still could not look at your application. Check your connection, then choose Check again.";

/** The clock, read only in event handlers, effects and saves. */
const nowMs = () => Date.now();

const isConflict = (error: unknown) => error instanceof ApiError && error.code === "VERSION_CONFLICT";

/** The screen can no longer save for the account it was opened for. */
function endedBy(error: unknown): "accountChanged" | "sessionEnded" | null {
  if (!(error instanceof ApiError)) return null;
  if (error.code === "ACCOUNT_CHANGED") return "accountChanged";
  if (error.status === 401 && error.code !== "UNCERTAIN" && error.reason !== "PROOF_REJECTED") return "sessionEnded";
  return null;
}

function classifySave(error: unknown): SaveFailure {
  if (!(error instanceof ApiError)) return "error";
  if (error.code === "VERSION_CONFLICT") return "conflict";
  if (endedBy(error)) return "stopped";
  if (error.code === "RATE_LIMITED") return "paused";
  if (error.status === 0 && error.code === "NETWORK") return "offline";
  return "error";
}

type FinalMarker = { sellerId: string; baseVersion: number; key?: string; requestId?: string };

function readMarker(): FinalMarker | null {
  try {
    const parsed = JSON.parse(window.sessionStorage.getItem(FINAL_SAVE_MARKER) ?? "null") as Partial<FinalMarker> | null;
    if (!parsed || typeof parsed.sellerId !== "string" || typeof parsed.baseVersion !== "number") return null;
    return { sellerId: parsed.sellerId, baseVersion: parsed.baseVersion, key: parsed.key, requestId: parsed.requestId };
  } catch {
    return null;
  }
}
function writeMarker(marker: FinalMarker) {
  try {
    window.sessionStorage.setItem(FINAL_SAVE_MARKER, JSON.stringify(marker));
  } catch {
    // Storage refused: the reloaded page just reads the draft once, as usual.
  }
}
function clearMarker(marker?: FinalMarker) {
  if (marker) {
    const pending = readMarker();
    if (pending?.sellerId !== marker.sellerId || pending.key !== marker.key || pending.requestId !== marker.requestId) return;
  }
  try {
    window.sessionStorage.removeItem(FINAL_SAVE_MARKER);
  } catch {
    // Nothing was kept.
  }
}

/** The saveable part of the form, as autosave compares it with the saved draft. */
function autosaveFormOf(v: OnboardingFormValues): AutosaveForm {
  return {
    shopName: v.shopName, slug: v.slug, bio: v.bio, neighborhood: v.neighborhood, entityType: v.entityType, kycHolderName: v.kycHolderName,
    label: v.label, addressText: v.addressText, lat: v.lat, lng: v.lng, hoursChoice: v.hoursChoice, customHours: v.customHours,
    phone: v.phone, tin: v.tin, payoutMethod: v.payoutMethod, destination: v.destination, accountHolderName: v.accountHolderName,
  };
}

/** An AbortSignal that also fires after `ms`. The timer is cleared by calling the returned `done`. */
function withTimeout(signal: AbortSignal | null, ms: number): { signal: AbortSignal; done: () => void } {
  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), ms);
  const stop = () => controller.abort();
  signal?.addEventListener("abort", stop);
  return {
    signal: controller.signal,
    done: () => {
      window.clearTimeout(timer);
      signal?.removeEventListener("abort", stop);
    },
  };
}

/** Moves the cursor to the first field with a message, once the page has drawn it. */
function focusFirstError(errors: Record<string, string>) {
  const first = firstErrorField(errors);
  if (first) window.setTimeout(() => document.getElementById(`sell-${first}`)?.focus(), 0);
}

/** The seller application: four steps that save as they go and pick up where the shop left off. */
export function SellWizard({
  initial,
  sellerId,
  agreementVersion,
  agreement,
  email,
}: {
  initial: Shop;
  /** Names the copy kept on this device, so another seller on a shared phone never sees it. */
  sellerId: string;
  agreementVersion: string;
  /** The published text, or null while there is none: nothing can be accepted or sent then. */
  agreement: SellerAgreement | null;
  email: string | null;
}) {
  const router = useRouter();
  const [start] = useState(() => hydrateOnboardingForm(initial));
  const [shop, setShop] = useState<Shop>(initial);
  const [step, setStep] = useState<Step>(clampStep(initial.onboardingStep));
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [notice, setNotice] = useState<Notice_ | null>(null);
  const [saving, setSaving] = useState(false);
  /** A notice to take the cursor once the form is unlocked and the notice is drawn. */
  const [focusAfterSave, setFocusAfterSave] = useState<{ id: string } | null>(null);
  const focusedAfterSave = useRef<{ id: string } | null>(null);
  useEffect(() => {
    if (!focusAfterSave || saving || focusedAfterSave.current === focusAfterSave) return;
    focusedAfterSave.current = focusAfterSave;
    document.getElementById(focusAfterSave.id)?.focus();
  }, [focusAfterSave, saving]);
  const heading = useRef<HTMLHeadingElement>(null);
  const firstRender = useRef(true);
  const shopRef = useRef(shop);

  // Step 1
  const [shopName, setShopName] = useState(start.shopName);
  const [slug, setSlug] = useState(start.slug);
  const [slugTouched, setSlugTouched] = useState(start.slugTouched);
  const [slugOpen, setSlugOpen] = useState(false);
  const [bio, setBio] = useState(start.bio);
  const [neighborhood, setNeighborhood] = useState(start.neighborhood);
  const [entityType, setEntityType] = useState<Entity | "">(start.entityType);
  const [phone, setPhone] = useState(start.phone);
  const [editPhone, setEditPhone] = useState(start.editPhone);
  const [tin, setTin] = useState(start.tin);
  const [editTin, setEditTin] = useState(start.editTin);
  const [logoFile, setLogoFile] = useState<File | null>(null);
  const [logoProgress, setLogoProgress] = useState<string | null>(null);
  // Changing a file input's key empties it, so a picked file that was uploaded is not shown again.
  const [logoInputKey, setLogoInputKey] = useState(0);

  // Step 2
  const [files, setFiles] = useState<Partial<Record<KycDocType, File>>>({});
  const [idType, setIdType] = useState<"NATIONAL_ID" | "PASSPORT">(start.idType);
  const [kycHolderName, setKycHolderName] = useState(start.kycHolderName);
  const [uploadProgress, setUploadProgress] = useState<string | null>(null);
  const [uploading, setUploading] = useState(false);
  const [docInputKeys, setDocInputKeys] = useState<Partial<Record<KycDocType, number>>>({});

  // Step 3
  const [dispatchLabel, setDispatchLabel] = useState(start.label);
  const [dispatchAddress, setDispatchAddress] = useState(start.addressText);
  const [lat, setLat] = useState(start.lat);
  const [lng, setLng] = useState(start.lng);
  const [hoursChoice, setHoursChoice] = useState<HoursChoice | "">(start.hoursChoice);
  const [customHours, setCustomHours] = useState(start.customHours);
  const [locating, setLocating] = useState(false);
  const [editPayout, setEditPayout] = useState(start.editPayout);
  const [method, setMethod] = useState<PayoutMethod>(start.payoutMethod);
  const [destination, setDestination] = useState(start.destination);
  const [holder, setHolder] = useState(start.accountHolderName);

  // Step 4
  const [agreed, setAgreed] = useState(start.agreed);
  const [token, setToken] = useState<string | null>(null);
  const [resetSignal, setResetSignal] = useState(0);
  const [dialogOpen, setDialogOpen] = useState(false);
  const [submitProblem, setSubmitProblem] = useState<SubmitProblem | null>(null);
  // Missing items the server named but a fresh look at the application could not confirm.
  const [unverifiedGaps, setUnverifiedGaps] = useState<string[]>([]);
  // Changes whenever the draft is replaced, so the e-mailed code of the old draft is dropped too.
  const [draftGeneration, setDraftGeneration] = useState(0);
  const submitKey = useRef<string | null>(null);
  // The server's refusal that is on screen, kept so the seller can look at the application again.
  const lastFailure = useRef<SubmitFailure | null>(null);
  const [rechecking, setRechecking] = useState(false);
  // Where the cursor goes when the code window closes, if not back to Send application.
  const focusAfterDialog = useRef<string | null>(null);
  // A code still open for this version of the application, found when step 4 loads.
  const [openCode, setOpenCode] = useState<StepUpChallenge | null>(null);
  // Autosave values the server refused, so they are not sent again until they change.
  const [rejected, setRejected] = useState<RejectedValues>({});
  // The button that opened the code window, so closing it puts the cursor back there.
  const opener = useRef<HTMLElement | null>(null);
  // Set once this screen may no longer save (signed out, or another account signed in).
  const ended = useRef(false);
  const [conflicts, setConflicts] = useState<DraftConflict[]>([]);
  const conflictsRef = useRef(conflicts);
  function updateConflicts(next: typeof conflicts) {
    conflictsRef.current = next;
    setConflicts(next);
  }
  const [stoppedNotice, setStoppedNotice] = useState<string | null>(null);
  const inFlight = useRef<{ key: string; supersedes?: string; version: number; body: Record<string, unknown> } | null>(null);
  // A final save was sent for this hiding of the page; cleared when the page is shown again.
  const finalSent = useRef(false);
  // The form as it is now, for work that finishes after an await (a save, a merge): never an old render's values.
  const live = useRef<{ values: OnboardingFormValues; rejected: RejectedValues }>({ values: start, rejected: {} });

  useEffect(() => {
    shopRef.current = shop;
  }, [shop]);

  // What was typed but not saved yet comes back after a reload; see lib/seller-draft for the fields.
  const [draftRead, setDraftRead] = useState(false);
  useEffect(() => {
    // Read after the first paint: the server cannot see this device's storage.
    const timer = window.setTimeout(() => {
      if (ended.current) return;
      let kept: SellerDraft | null = null;
      try {
        kept = restoreDraft(window.localStorage.getItem(draftKey(sellerId)), initial.version, Date.now());
      } catch {
        // Private browsing can refuse storage; the saved application is still shown.
      }
      if (kept) {
        setShopName(kept.shopName);
        setSlug(kept.slug);
        setSlugTouched(kept.slugTouched);
        setBio(kept.bio);
        setNeighborhood(kept.neighborhood);
        setEntityType(kept.entityType);
        setDispatchLabel(kept.label);
        setHoursChoice(kept.hoursChoice);
        setCustomHours(kept.customHours);
        setMethod(kept.payoutMethod);
      }
      setDraftRead(true);
    }, 0);
    return () => window.clearTimeout(timer);
  }, [sellerId, initial.version]);

  useEffect(() => {
    if (!draftRead || ended.current) return;
    const timer = window.setTimeout(() => {
      // Signed out meanwhile: the copy that was removed is never written back.
      if (ended.current) return;
      try {
        if (shop.status === "PENDING_APPROVAL" || conflictsRef.current.length) window.localStorage.removeItem(draftKey(sellerId));
        else {
          const values = { shopName, slug, slugTouched, bio, neighborhood, entityType, label: dispatchLabel, hoursChoice, customHours, payoutMethod: method };
          window.localStorage.setItem(draftKey(sellerId), serializeDraft(values, shop.version, Date.now()));
        }
      } catch {
        // A full or refused storage only means there is no copy.
      }
    }, 400);
    return () => window.clearTimeout(timer);
  }, [draftRead, sellerId, conflicts, shop.status, shop.version, shopName, slug, slugTouched, bio, neighborhood, entityType, dispatchLabel, hoursChoice, customHours, method]);

  useEffect(() => {
    if (firstRender.current) {
      firstRender.current = false;
      return;
    }
    heading.current?.focus();
  }, [step]);

  /** Shows what went wrong. With `deferFocus` the id of the first field to fix is returned instead of focused (the form is still locked). */
  const fail = (cause: unknown, deferFocus = false): string | null => {
    const why = endedBy(cause);
    if (why) { endWizard(why); return null; }
    let fieldId: string | null = null;
    if (cause instanceof ApiError) {
      setNotice({ tone: "danger", text: cause.message, conflict: cause.code === "VERSION_CONFLICT" });
      if (cause.fieldErrors.length) {
        // Nested names ("payout.destination") are matched to the input they belong to.
        const found = normalizeFieldErrors(cause.fieldErrors);
        if (found.slug) setSlugOpen(true);
        setErrors(found);
        const first = firstErrorField(found);
        if (deferFocus) fieldId = first ? `sell-${first}` : null;
        else focusFirstError(found);
      }
    } else if (cause instanceof UploadFileError) {
      setNotice({ tone: "danger", text: cause.message });
    } else {
      setNotice({ tone: "danger", text: "Something went wrong. Please try again." });
    }
    return fieldId;
  };

  /** Puts every control back to the values of one saved snapshot, and drops everything that belonged to the old draft. */
  function applyForm(values: OnboardingFormValues, keepUploads = false) {
    live.current = { values, rejected: {} };
    setShopName(values.shopName);
    setSlug(values.slug);
    setSlugTouched(values.slugTouched);
    setBio(values.bio);
    setNeighborhood(values.neighborhood);
    setEntityType(values.entityType);
    setPhone(values.phone);
    setEditPhone(values.editPhone);
    setTin(values.tin);
    setEditTin(values.editTin);
    if (!keepUploads) {
      setLogoFile(null);
      setLogoInputKey((value) => value + 1);
    }
    setIdType(values.idType);
    setKycHolderName(values.kycHolderName);
    setHoursChoice(values.hoursChoice);
    setCustomHours(values.customHours ?? customForm(null));
    setDispatchLabel(values.label);
    setDispatchAddress(values.addressText);
    setLat(values.lat);
    setLng(values.lng);
    setMethod(values.payoutMethod);
    setDestination(values.destination);
    setHolder(values.accountHolderName);
    setEditPayout(values.editPayout);
    setAgreed(values.agreed);
    setErrors({});
    setSubmitProblem(null);
    setUnverifiedGaps([]);
    submitKey.current = null;
    setDraftGeneration((value) => value + 1);
  }

  /**
   * Looks at the documents and the checklist again without touching what the seller has typed or
   * the version it will be saved against. If the saved application is newer than this screen, the
   * seller is told and can reload on purpose (reloadDraft).
   */
  async function refreshDocuments(timeoutMs?: number): Promise<Shop> {
    // It waits its turn in the save queue: a save still out would make this screen's own save look like another screen's.
    const outcome = await autosave.run(async (ctx) => {
      const fresh = await readDraft(ctx.signal, timeoutMs);
      const merged = mergeDocumentRefresh(shopRef.current, fresh);
      shopRef.current = merged.shop;
      setShop(merged.shop);
      setUnverifiedGaps([]);
      if (merged.changedElsewhere) {
        setNotice({ tone: "warning", text: "Your application was changed on another screen. Load the latest version before you save here.", conflict: true });
      }
      return merged.shop;
    });
    return outcome.ok ? outcome.value : shopRef.current;
  }

  /** Replaces the whole draft with the saved application: the one explicit way to pick up another screen's changes. */
  async function reloadDraft(): Promise<boolean> {
    const outcome = await autosave.run(async (ctx) => {
      const snapshot = reloadSnapshot(await readDraft(ctx.signal));
      autosave.invalidate();
      shopRef.current = snapshot.shop;
      setShop(snapshot.shop);
      updateConflicts([]);
      applyForm(snapshot.form);
      setRejectedNow({});
    });
    return outcome.ok;
  }

  /** Looks at the saved application again, for example after another screen changed it. */
  async function refreshShop() {
    try {
      if (!(await reloadDraft())) return;
      setNotice({ tone: "success", text: "Your application is up to date." });
      // The button that was pressed is gone with the old draft: the cursor goes to the step heading.
      window.setTimeout(() => heading.current?.focus(), 0);
    } catch (cause) {
      fail(cause);
    }
  }

  // ---- Saving (steps 1 to 3) ----
  //
  // One queue carries every save: the ones made while typing, Save and continue, the logo, the reads
  // that compare versions and the send. Only the keepalive on leaving can overtake an outstanding
  // write. See lib/use-debounced-save.

  /** Every control's current value. */
  function currentForm(): OnboardingFormValues {
    return {
      shopName, slug, slugTouched, bio, neighborhood, entityType, phone, editPhone, tin, editTin,
      label: dispatchLabel, addressText: dispatchAddress, lat, lng, hoursChoice, customHours,
      payoutMethod: method, destination, accountHolderName: holder, editPayout, idType, kycHolderName, agreed,
    };
  }

  useLayoutEffect(() => {
    live.current = { values: currentForm(), rejected };
  });

  const setRejectedNow = (next: RejectedValues) => {
    live.current = { ...live.current, rejected: next };
    setRejected(next);
  };

  const editable = () => shopRef.current.status === "DRAFT" || shopRef.current.status === "REJECTED";

  /** What autosave would send now, from the form as it is and the draft the server last returned. */
  function planNow() {
    const { values, rejected: refused } = live.current;
    const saved = shopRef.current;
    return autosavePlan(autosaveFormOf(values), saved, {
      rejected: refused,
      blocked: conflictsRef.current.map(({ group }) => group),
      inFlight: inFlight.current?.version === saved.version ? inFlight.current.body : undefined,
      editing: editingFlags(saved, { phone: values.editPhone, tin: values.editTin, payout: values.editPayout }),
    });
  }

  const onboardingPath = `/vendor/onboarding?expectedSellerId=${encodeURIComponent(sellerId)}`;

  /** The saved application, for the account this screen was opened for only (409 ACCOUNT_CHANGED otherwise). */
  async function readDraft(signal: AbortSignal, timeoutMs?: number): Promise<Shop> {
    const limit = timeoutMs ? withTimeout(signal, timeoutMs) : null;
    try {
      return await api<Shop>(onboardingPath, { signal: limit?.signal ?? signal });
    } catch (cause) {
      const why = endedBy(cause);
      if (why) endWizard(why);
      throw cause;
    } finally {
      limit?.done();
    }
  }

  const draftBody = (version: number, body: Record<string, unknown>) => ({
    expectedSellerId: sellerId, expectedVersion: version, onboardingStep: 1, autosave: true, ...body,
  });

  /**
   * This screen may no longer save: another tab signed out, or the server says a different account
   * (or none) is signed in now. Every save stops, the copy on this device is removed and never written
   * back, and the page is drawn again for whoever is signed in.
   */
  function endWizard(why: "signedOut" | "accountChanged" | "sessionEnded", redraw = true) {
    if (ended.current) {
      if (redraw) router.refresh();
      return;
    }
    ended.current = true;
    autosave.stop();
    clearMarker();
    if (why === "accountChanged") clearSellerDraftsHere(sellerId);
    setStoppedNotice(why === "signedOut" ? SIGNED_OUT_NOTICE : why === "accountChanged" ? ACCOUNT_CHANGED_NOTICE : SESSION_ENDED_NOTICE);
    if (redraw) router.refresh();
  }

  /**
   * Sends the details that changed and pass the server's check, against the latest saved version. A
   * detail the server refuses (for example a shop link someone else has) is left out and the rest is
   * sent again once; the status line then names it as not saved. A result that arrives after the form
   * was replaced is dropped.
   */
  async function autosaveDraft(ctx: SaveContext) {
    for (let attempt = 0; attempt < 2; attempt++) {
      if (!editable()) return;
      const saved = shopRef.current;
      const { body } = planNow();
      if (!body) return;
      const limit = withTimeout(ctx.signal, AUTOSAVE_TIMEOUT_MS);
      const key = newIdempotencyKey();
      const request = { key, version: saved.version, body };
      inFlight.current = request;
      try {
        // onboardingStep 1 never moves the saved step on: only Save and continue does.
        const next = await api<Shop>("/vendor/onboarding", { method: "PUT", body: draftBody(saved.version, body), idempotencyKey: key, signal: limit.signal });
        if (ctx.generation !== autosave.generation() || next.version <= shopRef.current.version) return;
        shopRef.current = next;
        setShop(next);
        return;
      } catch (cause) {
        if (ctx.signal.aborted || ctx.generation !== autosave.generation()) return;
        if (cause instanceof ApiError && cause.code === "VALIDATION_ERROR" && attempt === 0) {
          const found = rejectedFromFieldErrors(cause.fieldErrors, body);
          if (Object.keys(found).length) {
            setRejectedNow({ ...live.current.rejected, ...found });
            continue;
          }
        }
        const why = endedBy(cause);
        if (why) endWizard(why);
        // A request that took too long may or may not have been saved: it is reported as not saved.
        if (!(cause instanceof ApiError)) throw new ApiError(0, "TIMEOUT", "Not saved.");
        throw cause;
      } finally {
        if (inFlight.current === request) inFlight.current = null;
        limit.done();
      }
    }
  }

  /** Merge after the read finishes so edits made while it was in flight are included. */
  async function reloadAfterConflict(ctx: SaveContext) {
    const fresh = await readDraft(ctx.signal, CONFLICT_READ_TIMEOUT_MS);
    if (!ctx.signal.aborted) mergeRemote(fresh);
  }

  function mergeRemote(fresh: Shop, recovering = false) {
    if (fresh.version <= shopRef.current.version) return;
    const merged = mergeConflictReload(fresh, live.current.values, shopRef.current, conflictsRef.current);
    shopRef.current = fresh;
    setShop(fresh);
    applyForm(merged.values, true);
    setRejectedNow({});
    updateConflicts(merged.conflicts);
    if (!recovering || merged.conflicts.length) setNotice({ tone: "warning", text: CONFLICT_NOTICE });
  }

  const autosave = useSaveQueue({
    delayMs: 1_500,
    pending: () => !ended.current && editable() && planNow().body !== null,
    save: autosaveDraft,
    onConflict: reloadAfterConflict,
    classify: classifySave,
  });
  const { changed: autosaveChanged } = autosave;
  const saveable = JSON.stringify(autosaveSource(autosaveFormOf(currentForm())));
  useEffect(() => {
    autosaveChanged();
  }, [saveable, autosaveChanged]);
  const autosaveText = conflicts.length ? "Choose which changes to keep before saving." : autosaveStatusText(
    autosave.state,
    autosavePlan(autosaveFormOf(currentForm()), shop, { rejected, editing: editingFlags(shop, { phone: editPhone, tin: editTin, payout: editPayout }) }).unsaved,
  );

  /**
   * The page is being hidden or closed with changes the server does not have yet: they are sent at
   * once with keepalive, so the browser delivers them even after the page has gone. Only what the
   * server keeps is sent; nothing private is stored on the device. A marker in this tab (seller,
   * version and request key, no values) tells the reloaded page to wait for that save to arrive.
   */
  function finalSave() {
    if (ended.current || finalSent.current) return;
    autosave.final(async (ctx) => {
      if (!editable()) return;
      const saved = shopRef.current;
      const { body } = planNow();
      if (!body) return;
      finalSent.current = true;
      const prior = inFlight.current?.version === saved.version ? inFlight.current : null;
      // Retry an identical request verbatim, even when the first response is still on its way.
      const duplicate = prior && JSON.stringify(body) === JSON.stringify(prior.body);
      const request = duplicate ? { ...prior } : { key: newIdempotencyKey(), version: saved.version, body, supersedes: prior?.key };
      inFlight.current = request;
      const marker = { sellerId, baseVersion: saved.version, key: request.key, requestId: crypto.randomUUID() };
      writeMarker(marker);
      // A real unload must not cancel delivery. A surviving page must not wait indefinitely.
      const limit = withTimeout(null, SETTLE_BOUND_MS);
      try {
        const next = await api<Shop>("/vendor/onboarding", {
          method: "PUT", keepalive: true, signal: limit.signal, idempotencyKey: request.key,
          body: { ...draftBody(saved.version, request.body), supersedes: request.supersedes },
        });
        if (ctx.generation !== autosave.generation()) return;
        if (next.version > shopRef.current.version) {
          // An idempotent replay may return a newer draft, including edits from another screen.
          if (duplicate && next.version > saved.version + 1) {
            autosave.invalidate();
            mergeRemote(next);
          } else {
            shopRef.current = next;
            setShop(next);
          }
        }
        clearMarker(marker);
      } catch (cause) {
        const why = endedBy(cause);
        if (why) endWizard(why);
      } finally {
        limit.done();
        if (inFlight.current === request) inFlight.current = null;
      }
    });
  }

  function resume() {
    if (!finalSent.current || ended.current) return;
    finalSent.current = false;
    const marker = readMarker();
    void autosave.reconcile(async ctx => {
      const fresh = await readDraft(ctx.signal, SETTLE_BOUND_MS);
      if (ctx.signal.aborted) return;
      if (fresh.version > shopRef.current.version) {
        autosave.invalidate();
        mergeRemote(fresh, true);
      }
      if (marker && !inFlight.current) clearMarker(marker);
    }).catch(() => undefined);
  }

  const handlers = useRef({ finalSave, resume, endWizard });
  useLayoutEffect(() => {
    handlers.current = { finalSave, resume, endWizard };
  });

  useEffect(() => {
    const visibility = () => {
      if (document.visibilityState === "hidden") handlers.current.finalSave();
      else handlers.current.resume();
    };
    const hide = () => handlers.current.finalSave();
    const show = (event: PageTransitionEvent) => {
      handlers.current.resume();
      // A page restored from the browser's cache may belong to an account that has since signed out.
      if (event.persisted) router.refresh();
    };
    document.addEventListener("visibilitychange", visibility);
    window.addEventListener("pagehide", hide);
    window.addEventListener("pageshow", show);
    // Saving stops as soon as another tab starts signing out; the page is drawn again once it is done.
    const unsubscribe = onSellerSignOut((phase) => {
      handlers.current.endWizard("signedOut", phase === "done");
      if (phase === "failed") setStoppedNotice("Sign-out failed on another screen. Reload to check your account.");
    });
    return () => {
      document.removeEventListener("visibilitychange", visibility);
      window.removeEventListener("pagehide", hide);
      window.removeEventListener("pageshow", show);
      unsubscribe();
    };
  }, [router]);

  // After a reload: if the old page sent a final save, wait (a short, bounded time) until the saved
  // version stops moving, then show it. Saving waits in the queue until this is done.
  const { reconcile, invalidate: invalidateQueue } = autosave;
  useEffect(() => {
    const marker = readMarker();
    if (!marker) return;
    if (marker.sellerId !== sellerId) {
      clearMarker();
      return;
    }
    void reconcile(async (ctx) => {
      const deadline = nowMs() + SETTLE_BOUND_MS;
      let last = await readDraft(ctx.signal, SETTLE_BOUND_MS);
      for (let reads = 1; nowMs() < deadline && !ctx.signal.aborted; reads++) {
        await new Promise((resolve) => window.setTimeout(resolve, 250));
        const next = await readDraft(ctx.signal, SETTLE_BOUND_MS);
        const steady = next.version === last.version;
        last = next;
        if (steady && (next.version > marker.baseVersion || reads >= 3)) break;
      }
      if (!ctx.signal.aborted && last.version > shopRef.current.version) {
        invalidateQueue();
        mergeRemote(last, true);
      }
    })
      .catch(() => undefined)
      .finally(() => clearMarker(marker));
    // Runs once, when the screen opens.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /**
   * Save and continue (and the logo). It waits for what is being saved while typing, then goes alone,
   * against the latest version. If the form was replaced while it waited (another screen's version),
   * it is not sent and the seller stays on this step to look at the merged form. A conflict of its own
   * is merged the same way.
   */
  async function persist(body: Record<string, unknown>): Promise<boolean> {
    const unresolved = conflictsRef.current.find(({ property }) => property in body);
    if (unresolved) {
      document.getElementById(unresolved.inputId)?.focus();
      return false;
    }
    setSaving(true);
    setNotice(null);
    setErrors({});
    // The lock lifts after a notice that needs reading: the cursor goes to it instead of falling to the page.
    let focusId: string | null = null;
    try {
      const outcome = await autosave.run(async (ctx) => {
        // The same limit as one autosave: a stalled connection must not keep the form locked.
        const limit = withTimeout(ctx.signal, AUTOSAVE_TIMEOUT_MS);
        try {
          const next = await api<Shop>("/vendor/onboarding", {
            method: "PUT",
            body: { expectedSellerId: sellerId, expectedVersion: shopRef.current.version, ...body },
            signal: limit.signal,
          });
          shopRef.current = next;
          setShop(next);
          setUnverifiedGaps([]);
          return true;
        } catch (cause) {
          if (isConflict(cause)) {
            autosave.invalidate();
            await reloadAfterConflict({ signal: ctx.signal, generation: autosave.generation() });
            return false;
          }
          const why = endedBy(cause);
          if (why) {
            endWizard(why);
            return false;
          }
          // Our own time limit ran out (not the queue stopping): say the connection did not answer.
          if (limit.signal.aborted && !ctx.signal.aborted) throw new ApiError(0, "NETWORK", NETWORK_MESSAGE);
          throw cause;
        } finally {
          limit.done();
        }
      });
      if (!outcome.ok && !ended.current) {
        setNotice({ tone: "warning", text: "The application changed. Check your details and choose Save and continue again." });
        focusId = "sell-save-notice";
      }
      // A conflict that left a changed field to decide: the cursor goes to its notice.
      const open = conflictsRef.current[0];
      if (outcome.ok && !outcome.value && !ended.current) {
        if (open) focusId = `sell-conflict-${open.group}`;
        else {
          // The latest version was loaded and nothing is left to decide: say so, and read it.
          setNotice({ tone: "warning", text: "The application changed. Check your details and choose Save and continue again." });
          focusId = "sell-save-notice";
        }
      }
      return outcome.ok && outcome.value;
    } catch (cause) {
      const field = fail(cause, true);
      if (!ended.current) focusId = field ?? "sell-save-notice";
      return false;
    } finally {
      setSaving(false);
      setFocusAfterSave(focusId ? { id: focusId } : null);
    }
  }

  /** Moves to a step. A control id takes the cursor there once the step is drawn. */
  function go(next: Step, focusId?: string) {
    setNotice(null);
    setErrors({});
    setSubmitProblem(null);
    if (focusId === "sell-slug") setSlugOpen(true);
    setStep(next);
    if (focusId) window.setTimeout(() => document.getElementById(focusId)?.focus(), 0);
  }

  // ---- Step 1 ----

  // A detail that is not saved yet is always open for typing, so a seller can never be left without
  // a field for it (for example the TIN after switching from Individual to Registered business).
  const editing = editingFlags(shop, { phone: editPhone, tin: editTin, payout: editPayout });

  async function saveShop(event: React.FormEvent) {
    event.preventDefault();
    const input = { shopName, slug, bio, neighborhood, entityType, phone, tin };
    const found = shopStepErrors(input, editing);
    if (found.slug) setSlugOpen(true);
    setErrors(found);
    if (Object.keys(found).length) {
      focusFirstError(found);
      return;
    }
    const body = shopStepBody(input, editing, { hasSavedTin: Boolean(shop.businessTinMasked) });
    if (await persist(body)) {
      setPhone("");
      setTin("");
      // Only what was just saved goes back to its masked form.
      if ("contactPhone" in body) setEditPhone(false);
      if (typeof body.businessTin === "string") setEditTin(false);
      go(2);
    }
  }

  async function uploadLogo() {
    if (!logoFile) return;
    setNotice(null);
    setLogoProgress(null);
    try {
      const [prepared] = await prepareUploadFiles([logoFile], (n, m) => setLogoProgress(`Preparing ${n} / ${m}`), { allowPdf: false });
      setLogoProgress("Uploading 1 / 1");
      const result = await uploadShopLogo(prepared!, logoAlt(shopName), sellerId);
      if (result.rejectReason) {
        setNotice({ tone: "danger", text: result.rejectReason });
        return;
      }
      if (await persist({ onboardingStep: 1, logoUploadId: result.uploadId })) {
        setLogoFile(null);
        setLogoInputKey((value) => value + 1);
        setNotice({ tone: "success", text: "Logo saved." });
      }
    } catch (cause) {
      fail(cause);
    } finally {
      setLogoProgress(null);
    }
  }

  // ---- Step 2 ----

  const requiredSlots: KycDocType[] =
    shop.entityType === "REGISTERED_BUSINESS" ? ["RDB_CERTIFICATE", "TIN_CERTIFICATE"] : shop.entityType === "INDIVIDUAL" ? [idType] : [];

  const docFor = (docType: KycDocType) => shop.documents.find((doc) => doc.docType === docType);

  async function uploadDocuments() {
    const picked = requiredSlots.filter((slot) => files[slot]).map((slot) => ({ slot, file: files[slot]! }));
    if (picked.length === 0) {
      setNotice({ tone: "warning", text: "Choose a file for each document first." });
      return;
    }
    setUploading(true);
    setNotice(null);
    try {
      // One picture at a time: small phones run out of memory when several large photos are handled together.
      const prepared = await prepareUploadFiles(
        picked.map((item) => item.file),
        (n, m) => setUploadProgress(`Preparing ${n} / ${m}`),
      );
      for (let index = 0; index < prepared.length; index++) {
        setUploadProgress(`Uploading ${index + 1} / ${prepared.length}`);
        const { slot } = picked[index]!;
        try {
          await uploadKycDocument(slot, prepared[index]!, sellerId);
        } catch (cause) {
          const why = endedBy(cause);
          if (why) return endWizard(why);
          await refreshDocuments().catch(() => undefined);
          setNotice({ tone: "danger", text: `${DOC_TYPE_LABEL[slot]}: ${cause instanceof Error ? cause.message : "the upload did not work."}` });
          return;
        }
        setFiles((current) => {
          const next = { ...current };
          delete next[slot];
          return next;
        });
        // Empty that slot's file box, so an uploaded file's name is not left showing.
        setDocInputKeys((current) => ({ ...current, [slot]: (current[slot] ?? 0) + 1 }));
      }
      await refreshDocuments();
      setNotice((current) => current ?? { tone: "success", text: prepared.length === 1 ? "Document uploaded." : "Documents uploaded." });
    } catch (cause) {
      fail(cause);
    } finally {
      setUploading(false);
      setUploadProgress(null);
    }
  }

  async function continueFromDocuments() {
    const found = documentsStepErrors({ kycHolderName });
    setErrors(found);
    if (Object.keys(found).length) {
      focusFirstError(found);
      return;
    }
    if (await persist(documentsStepBody({ kycHolderName }))) go(3);
  }

  // ---- Step 3 ----

  function useMyLocation() {
    if (!navigator.geolocation) {
      setNotice({ tone: "warning", text: "This phone cannot share its location. Type the map pin instead." });
      return;
    }
    setLocating(true);
    navigator.geolocation.getCurrentPosition(
      (position) => {
        setLat(position.coords.latitude.toFixed(6));
        setLng(position.coords.longitude.toFixed(6));
        setLocating(false);
      },
      () => {
        setLocating(false);
        setNotice({ tone: "warning", text: "We could not get your location. Type the map pin instead." });
      },
      { enableHighAccuracy: true, timeout: 10_000 },
    );
  }

  async function saveDispatchAndPayout(event: React.FormEvent) {
    event.preventDefault();
    const input = { label: dispatchLabel, addressText: dispatchAddress, lat, lng, hoursChoice, customHours, method, destination, holder };
    const found = dispatchStepErrors(input, editing.payout);
    setErrors(found);
    if (Object.keys(found).length) {
      focusFirstError(found);
      return;
    }
    if (await persist(dispatchStepBody(input, editing.payout))) {
      setDestination("");
      if (editing.payout) setEditPayout(false);
      go(4);
    }
  }

  // ---- Step 4 ----

  /** Shows what went wrong and puts the cursor on the first thing the seller can do about it. */
  function showSubmitProblem(problem: SubmitProblem, from: "dialog" | "page" = "dialog") {
    setSubmitProblem(problem);
    const first = problem.repairs[0];
    const target = first ? `sell-fix-${first.key}` : "sell-submit-problem";
    // If the code window is closing, it would put the cursor back on Send application: it goes here
    // instead. A problem found from the page (Check again) leaves nothing for a later close.
    focusAfterDialog.current = from === "dialog" ? target : null;
    window.setTimeout(() => document.getElementById(target)?.focus(), 0);
  }

  /**
   * Where the cursor goes as the code window closes: the problem on the page, the security check, or
   * back to the button that opened it (Escape, Cancel or Close with a valid check).
   */
  function afterDialogClose(event: Event) {
    const target = focusAfterDialog.current ?? (token ? null : "sell-check");
    focusAfterDialog.current = null;
    const back = opener.current?.isConnected && !(opener.current as HTMLButtonElement).disabled ? opener.current : heading.current;
    const element = target ? document.getElementById(target) : back;
    if (!element) return;
    event.preventDefault();
    element.focus();
  }

  /** The follow-up look did not answer in time: look again, and keep only the Fix buttons that still apply. */
  async function recheckApplication() {
    const failure = lastFailure.current;
    if (!failure) return;
    setRechecking(true);
    try {
      const fresh = await refreshDocuments(FOLLOW_UP_TIMEOUT_MS);
      const result = resolveSubmitRejection({ failure, idType, refreshed: true, currentGaps: fresh.readiness.missing });
      setUnverifiedGaps(result.unverifiedGaps);
      showSubmitProblem(result.problem, "page");
    } catch {
      // Still no answer: the seller is told, and Check again stays.
      setSubmitProblem((current) => (current ? { ...current, text: RECHECK_FAILED, recheck: true } : current));
      window.setTimeout(() => document.getElementById("sell-submit-problem")?.focus(), 0);
    } finally {
      setRechecking(false);
    }
  }

  /**
   * Sends the application with the e-mailed code. A wrong or used-up code is thrown back so the window
   * shows it next to the field and keeps the code that was sent; every other outcome closes the window
   * and is explained on the page, with the one thing that fixes it.
   */
  async function sendApplication(proof: { challengeId: string; otp: string }) {
    if (!token) {
      setDialogOpen(false);
      showSubmitProblem({ kind: "generic", text: "Complete the security check, then choose Send application.", repairs: [] });
      return;
    }
    submitKey.current ??= newIdempotencyKey();
    setSubmitProblem(null);
    const key = submitKey.current;
    try {
      // In the save queue too, so it is checked against the version the last save made.
      const sent = await autosave.run((ctx) =>
        api<Shop>("/vendor/onboarding/submit", {
          method: "POST",
          idempotencyKey: key,
          signal: ctx.signal,
          body: {
            expectedVersion: shopRef.current.version,
            expectedSellerId: sellerId,
            challengeId: proof.challengeId,
            otp: proof.otp,
            turnstileToken: token,
            agreementVersion,
            agreementAccepted: true,
          },
        }),
      );
      if (!sent.ok) throw new ApiError(409, "VERSION_CONFLICT", "Your application changed. Reload and try again.");
      const next = sent.value;
      submitKey.current = null;
      setShop(next);
      setDialogOpen(false);
      router.refresh();
    } catch (cause) {
      // The security check is single-use and the code cannot be sent twice with one key, so every new attempt is a new request.
      submitKey.current = null;
      setToken(null);
      setResetSignal((value) => value + 1);
      const why = endedBy(cause);
      if (why) return endWizard(why);
      const code = cause instanceof ApiError ? cause.code : null;
      // If the answer was lost on the way, or the missing parts changed, the saved application may differ: look again.
      // What the seller has typed and the version it is saved against are left alone.
      // The look has a time limit, so the window is never left busy; the seller can look again from the page.
      let refreshed = true;
      let currentGaps: string[] | undefined;
      if (!isDefiniteRejection(cause) || code === "VALIDATION_ERROR") {
        try {
          currentGaps = (await refreshDocuments(FOLLOW_UP_TIMEOUT_MS)).readiness.missing;
        } catch {
          refreshed = false;
        }
      }
      if (cause instanceof ApiError && cause.status === 401) throw cause;
      setDialogOpen(false);
      const failure: SubmitFailure =
        cause instanceof ApiError
          ? { status: cause.status, code: cause.code, message: cause.message, fieldErrors: cause.fieldErrors }
          : { status: 0, code: null, message: "Something went wrong.", fieldErrors: [] };
      lastFailure.current = failure;
      // The missing items the server named are shown at once, even when looking again did not work; once it
      // worked, only those still missing keep a Fix button.
      const result = resolveSubmitRejection({ failure, idType, refreshed, currentGaps });
      setUnverifiedGaps(result.unverifiedGaps);
      showSubmitProblem(result.problem);
    }
  }

  // Step 4 after a reload: is a code still open for this version? Then the seller is told, so they do not ask for another.
  const onStepFour = step === 4 && shop.status !== "PENDING_APPROVAL" && Boolean(agreement);
  useEffect(() => {
    if (!onStepFour) return;
    let live = true;
    api<{ challenge: StepUpChallenge | null }>(`/vendor/step-up/active?action=VENDOR_ONBOARDING_SUBMIT&expectedSellerId=${encodeURIComponent(sellerId)}`).then(
      (found) => {
        if (live) setOpenCode(found.challenge && found.challenge.version === shopRef.current.version ? found.challenge : null);
      },
      (cause) => {
        const why = endedBy(cause);
        if (live && why) handlers.current.endWizard(why);
      },
    );
    return () => {
      live = false;
    };
  }, [onStepFour, shop.version, sellerId]);
  useEffect(() => {
    const wait = msUntilExpiry(openCode, Date.now());
    if (wait === null) return;
    const timer = window.setTimeout(() => setOpenCode(null), wait);
    return () => window.clearTimeout(timer);
  }, [openCode]);

  if (stoppedNotice) {
    return (
      <div className={styles.stack}>
        <Notice tone="warning" role="alert" title="This screen stopped saving"><p>{stoppedNotice}</p></Notice>
        <div><Button onClick={() => window.location.reload()}>Reload</Button></div>
      </div>
    );
  }

  if (shop.status === "PENDING_APPROVAL") {
    return (
      <div className={styles.stack}>
        <Notice tone="success" role="status" title="Your application has been sent">
          <p>BeautyBOX will review it and email you with the decision. You can follow it from your seller workspace.</p>
        </Notice>
        <div>
          <ButtonLink href="/vendor">Open your seller workspace</ButtonLink>
        </div>
      </div>
    );
  }

  const gaps = effectiveGaps(shop.readiness.missing, unverifiedGaps);

  return (
    <fieldset className={`${styles.stack} ${styles.saveLock}`} disabled={saving} aria-label="Seller application">
      {shop.status === "REJECTED" ? (
        <Notice tone="warning" title="BeautyBOX asked for changes" role="status">
          <p>{shop.reviewNote ?? "Update your application, then send it again."}</p>
          <div>
            <Button variant="secondary" onClick={() => go(1, "sell-shopName")}>
              Update and resubmit
            </Button>
          </div>
        </Notice>
      ) : null}

      <ol className={styles.steps} aria-label="Application steps">
        {([1, 2, 3, 4] as const).map((n) => (
          <li key={n} className={`${styles.step} ${n === step ? styles.stepCurrent : n < step ? styles.stepDone : ""}`} aria-current={n === step ? "step" : undefined}>
            <span className={styles.stepNumber}>{n < step ? <Check size={16} aria-hidden="true" /> : n}</span>
            <span className={styles.stepLabel}>{STEP_NAMES[n]}</span>
          </li>
        ))}
      </ol>

      <h2 className={`${styles.stepHeading} section-title`} tabIndex={-1} ref={heading}>
        Step {step} of 4: {STEP_NAMES[step]}
      </h2>
      {step <= 3 ? (
        <p className={`label-text ${styles.lead}`} role="status" id="sell-autosave">
          {autosaveText}
        </p>
      ) : null}

      {conflicts.map((conflict) => (
        <Notice key={conflict.group} id={`sell-conflict-${conflict.group}`} tabIndex={-1} tone="warning" role="alert" title={conflict.label + " changed on another screen."}
          actions={
            <>
              <Button variant="secondary" onClick={() => {
                applyForm(restoreSavedGroup(currentForm(), shop, conflict.group), true);
                updateConflicts(conflicts.filter((item) => item !== conflict));
              }}>Use saved value</Button>
              <Button variant="secondary" onClick={() => {
                updateConflicts(conflicts.filter((item) => item !== conflict));
                autosaveChanged();
              }}>Keep my edit</Button>
            </>
          }
        />
      ))}
      {notice ? (
        <Notice
          id="sell-save-notice"
          tabIndex={-1}
          tone={notice.tone}
          title={notice.text}
          role={notice.tone === "danger" ? "alert" : "status"}
          actions={notice.conflict ? <Button variant="secondary" onClick={() => window.location.reload()}>Load the latest version</Button> : null}
        />
      ) : null}

      {step === 1 ? (
        <form className={styles.stack} onSubmit={saveShop} noValidate aria-label="Your shop">
          <TextField
            id="sell-shopName"
            label="Shop name"
            autoComplete="organization"
            value={shopName}
            onChange={(e) => {
              setShopName(e.target.value);
              if (!slugTouched) setSlug(slugFrom(e.target.value));
            }}
            error={errors.shopName}
          />
          <div className={styles.field}>
            {slugOpen || errors.slug ? null : <p className="label-text u-w-500">Shop web link</p>}
            <p className={styles.linkPreview} id="sell-link-preview">
              beautyboxmarket.com/shops/{slug || "your-shop-name"}
            </p>
            {slugOpen || errors.slug ? null : (
              <div>
                <Button
                  variant="secondary"
                  onClick={() => {
                    setSlugOpen(true);
                    window.setTimeout(() => document.getElementById("sell-slug")?.focus(), 0);
                  }}
                >
                  Edit shop link
                </Button>
              </div>
            )}
          </div>
          {slugOpen || errors.slug ? (
            <TextField
              id="sell-slug"
              label="Shop web link"
              autoCapitalize="none"
              autoCorrect="off"
              spellCheck={false}
              value={slug}
              onChange={(e) => {
                setSlugTouched(true);
                setSlug(e.target.value.toLowerCase());
              }}
              error={errors.slug}
              help="This is how customers find your shop. Letters, digits and dashes only."
              // The field's own error and help, plus the live preview above it, so a screen reader hears the link as it changes.
              aria-describedby={[errors.slug ? "sell-slug-error" : null, "sell-slug-help", "sell-link-preview"].filter(Boolean).join(" ")}
            />
          ) : null}
          <TextAreaField id="sell-bio" label="About your shop" optional rows={3} value={bio} onChange={(e) => setBio(e.target.value)} error={errors.bio} help="A sentence or two for customers. Up to 600 characters." />
          <div className={styles.field}>
            <label htmlFor="sell-neighborhood" className="label-text u-w-500">Area of Kigali</label>
            <select
              id="sell-neighborhood"
              className={styles.select}
              value={neighborhood}
              onChange={(e) => setNeighborhood(e.target.value)}
              aria-invalid={errors.neighborhood ? true : undefined}
              aria-describedby={errors.neighborhood ? "sell-neighborhood-error" : undefined}
            >
              <option value="">Choose an area</option>
              {neighborhood && !(KIGALI_SECTORS as readonly string[]).includes(neighborhood) ? <option value={neighborhood}>{neighborhood}</option> : null}
              {KIGALI_SECTORS.map((sector) => (
                <option key={sector} value={sector}>
                  {sector}
                </option>
              ))}
            </select>
            {errors.neighborhood ? <p id="sell-neighborhood-error" role="alert" className="label-text u-danger">{errors.neighborhood}</p> : null}
          </div>
          <fieldset className={styles.fieldset}>
            <legend className={styles.legend}>Type of seller</legend>
            {(["REGISTERED_BUSINESS", "INDIVIDUAL"] as const).map((value) => (
              <label key={value} className={styles.choice}>
                <input type="radio" name="entityType" id={value === "REGISTERED_BUSINESS" ? "sell-entityType" : undefined} checked={entityType === value} onChange={() => setEntityType(value)} />
                <span>
                  <strong>{ENTITY_TYPE_LABEL[value]}</strong>
                  <br />
                  <span className={styles.lead}>{value === "REGISTERED_BUSINESS" ? "A company or business registered with RDB." : "You sell as yourself with your national ID or passport."}</span>
                </span>
              </label>
            ))}
            {errors.entityType ? <p role="alert" className="label-text u-danger">{errors.entityType}</p> : null}
          </fieldset>
          {shop.contactPhoneMasked && !editing.phone ? (
            <div className={styles.row}>
              <p>
                Contact phone: <strong>{shop.contactPhoneMasked}</strong>
              </p>
              <Button variant="secondary" onClick={() => setEditPhone(true)}>
                Change phone
              </Button>
            </div>
          ) : (
            <TextField id="sell-contactPhone" label="Contact phone" type="tel" autoComplete="tel" inputMode="tel" value={phone} onChange={(e) => setPhone(e.target.value)} error={errors.contactPhone} help="A Rwanda mobile number, for example 0788 123 456." />
          )}
          {entityType === "REGISTERED_BUSINESS" ? (
            shop.businessTinMasked && !editing.tin ? (
              <div className={styles.row}>
                <p>
                  Business TIN: <strong>{shop.businessTinMasked}</strong>
                </p>
                <Button variant="secondary" onClick={() => setEditTin(true)}>
                  Change TIN
                </Button>
              </div>
            ) : (
              <TextField id="sell-businessTin" label="Business TIN" inputMode="numeric" value={tin} onChange={(e) => setTin(e.target.value)} error={errors.businessTin} help="The 9 digits on your tax certificate." />
            )
          ) : null}

          <fieldset className={styles.fieldset}>
            <legend className={styles.legend}>Shop logo (optional)</legend>
            <p className={styles.lead}>A square picture works best. JPEG, PNG or WebP.</p>
            {shop.logoUploadId ? <span className={styles.badgeOk}>Logo saved</span> : null}
            <input
              key={logoInputKey}
              id="sell-logo"
              className={styles.fileInput}
              type="file"
              accept="image/jpeg,image/png,image/webp"
              aria-label="Choose a logo picture"
              onChange={(e) => setLogoFile(e.target.files?.[0] ?? null)}
            />
            <div className={styles.row}>
              <Button variant="secondary" onClick={() => void uploadLogo()} disabled={!logoFile || saving || Boolean(logoProgress)}>
                Upload logo
              </Button>
              {logoProgress ? (
                <span className={styles.progressText} role="status">
                  {logoProgress}
                </span>
              ) : null}
            </div>
          </fieldset>

          <div className={styles.actions}>
            <Button type="submit" busy={saving} busyLabel="Saving">
              Save and continue <ChevronRight size={18} aria-hidden="true" />
            </Button>
          </div>
        </form>
      ) : null}

      {step === 2 ? (
        <div className={styles.stack}>
          {!shop.entityType ? (
            <Notice tone="warning" title="Choose the type of seller first">
              <p>The documents we need depend on whether you sell as a business or as yourself.</p>
              <Button variant="secondary" onClick={() => go(1)}>
                Go to step 1
              </Button>
            </Notice>
          ) : (
            <>
              <p className={styles.lead}>
                {shop.entityType === "REGISTERED_BUSINESS"
                  ? "Upload your business registration certificate and your tax (TIN) certificate."
                  : "Upload a National ID or a passport."}{" "}
                Photos and PDFs are accepted, up to 10 MB each. Only BeautyBOX reviewers see them.
              </p>
              <TextField
                id="sell-kycHolderName"
                label={shop.entityType === "INDIVIDUAL" ? "Full name on your ID" : "Business name on your RDB certificate"}
                autoComplete={shop.entityType === "INDIVIDUAL" ? "name" : "organization"}
                value={kycHolderName}
                onChange={(e) => setKycHolderName(e.target.value)}
                error={errors.kycHolderName}
                help="Write it exactly as it appears. BeautyBOX compares it with the name on your payout account."
              />
              {shop.entityType === "INDIVIDUAL" ? (
                <fieldset className={styles.fieldset}>
                  <legend className={styles.legend}>Which document will you upload?</legend>
                  {(["NATIONAL_ID", "PASSPORT"] as const).map((value) => (
                    <label key={value} className={styles.choice}>
                      <input type="radio" name="idType" checked={idType === value} onChange={() => setIdType(value)} />
                      <span>{DOC_TYPE_LABEL[value]}</span>
                    </label>
                  ))}
                </fieldset>
              ) : null}
              <ul className={styles.docList}>
                {requiredSlots.map((slot) => {
                  const doc = docFor(slot);
                  return (
                    <li key={slot} className={styles.docCard}>
                      <div className={styles.docHead}>
                        <strong>{DOC_TYPE_LABEL[slot]}</strong>
                        {doc ? <span className={BADGE[DOC_STATUS_TONE[doc.status] ?? "plain"]}>{DOC_STATUS_LABEL[doc.status] ?? doc.status}</span> : <span className={styles.badge}>Not uploaded</span>}
                      </div>
                      {doc?.rejectionReason ? <Notice tone="danger" title="This document was not accepted"><p>{doc.rejectionReason}</p><p>Choose a clearer file and upload it again.</p></Notice> : null}
                      {doc?.artifactPages ? <p className={styles.lead}>{doc.artifactPages === 1 ? "1 page" : `${doc.artifactPages} pages`} stored</p> : null}
                      <input
                        key={`${slot}-${docInputKeys[slot] ?? 0}`}
                        id={`sell-doc-${slot}`}
                        className={styles.fileInput}
                        type="file"
                        accept={FILE_TYPES}
                        aria-label={`Choose a file for ${DOC_TYPE_LABEL[slot]}`}
                        disabled={uploading}
                        onChange={(e) => {
                          const picked = e.target.files?.[0];
                          setFiles((current) => {
                            const next = { ...current };
                            if (picked) next[slot] = picked;
                            else delete next[slot];
                            return next;
                          });
                        }}
                      />
                    </li>
                  );
                })}
              </ul>
              <div className={styles.row}>
                <Button variant="secondary" onClick={() => void uploadDocuments()} busy={uploading} busyLabel="Working" disabled={requiredSlots.length === 0}>
                  Upload selected documents
                </Button>
                {uploadProgress ? (
                  <span className={styles.progressText} role="status" aria-live="polite">
                    {uploadProgress}
                  </span>
                ) : null}
              </div>
            </>
          )}
          <div className={styles.actions}>
            <Button variant="secondary" onClick={() => go(1)} disabled={uploading}>
              <ChevronLeft size={18} aria-hidden="true" /> Back
            </Button>
            <Button onClick={() => void continueFromDocuments()} busy={saving} busyLabel="Saving" disabled={uploading}>
              Continue <ChevronRight size={18} aria-hidden="true" />
            </Button>
          </div>
        </div>
      ) : null}

      {step === 3 ? (
        <form className={styles.stack} onSubmit={saveDispatchAndPayout} noValidate aria-label="Dispatch and payout">
          <fieldset className={styles.fieldset}>
            <legend className={styles.legend}>Where we collect your orders</legend>
            <p className={styles.lead}>Riders collect your orders here and deliver across Kigali. Put the pin exactly where the parcel is handed over.</p>
            <TextField id="sell-label" label="Name of this place" value={dispatchLabel} onChange={(e) => setDispatchLabel(e.target.value)} error={errors.label} />
            <TextField id="sell-addressText" label="Street or landmark" autoComplete="street-address" placeholder="CHIC Building, 2nd floor, shop 214" value={dispatchAddress} onChange={(e) => setDispatchAddress(e.target.value)} error={errors.addressText} />
            <div className={styles.twoUp}>
              <TextField id="sell-lat" label="Map pin: latitude" inputMode="decimal" value={lat} onChange={(e) => setLat(e.target.value)} error={errors.lat} help="Central Kigali is about -1.9441." />
              <TextField id="sell-lng" label="Map pin: longitude" inputMode="decimal" value={lng} onChange={(e) => setLng(e.target.value)} error={errors.lng} help="Central Kigali is about 30.0619." />
            </div>
            <div>
              <Button variant="secondary" onClick={useMyLocation} busy={locating} busyLabel="Finding your location">
                <MapPin size={18} aria-hidden="true" /> Use my current location
              </Button>
            </div>
            {errors.dispatch ? <p role="alert" className="label-text u-danger">{errors.dispatch}</p> : null}
          </fieldset>

          <OpeningHoursFields
            choice={hoursChoice}
            custom={customHours}
            errors={errors}
            onChoice={setHoursChoice}
            onCustom={setCustomHours}
          />

          <fieldset className={styles.fieldset}>
            <legend className={styles.legend}>How we pay you</legend>
            {shop.payout && !editing.payout ? (
              <div className={styles.stack}>
                <p>
                  <strong>{PAYOUT_METHOD_LABEL[shop.payout.method]}</strong> to {shop.payout.destinationMasked}, in the name of {shop.payout.accountHolderName}.
                </p>
                <div>
                  <Button variant="secondary" onClick={() => setEditPayout(true)}>
                    Change payout details
                  </Button>
                </div>
              </div>
            ) : (
              <>
                <div className={styles.field}>
                  <label htmlFor="sell-method" className="label-text u-w-500">Payout method</label>
                  <select id="sell-method" className={styles.select} value={method} onChange={(e) => setMethod(e.target.value as PayoutMethod)}>
                    {(Object.keys(PAYOUT_METHOD_LABEL) as PayoutMethod[]).map((value) => (
                      <option key={value} value={value}>
                        {PAYOUT_METHOD_LABEL[value]}
                      </option>
                    ))}
                  </select>
                </div>
                <TextField
                  id="sell-destination"
                  label={method === "BANK_TRANSFER" ? "Bank account number" : "Mobile Money number"}
                  inputMode={method === "BANK_TRANSFER" ? "text" : "tel"}
                  value={destination}
                  onChange={(e) => setDestination(e.target.value)}
                  error={errors.destination}
                  help={method === "BANK_TRANSFER" ? "Letters and digits only, 6 to 34 characters." : "A Rwanda mobile number registered for Mobile Money."}
                />
                <TextField
                  id="sell-accountHolderName"
                  label="Name on the account"
                  autoComplete="name"
                  value={holder}
                  onChange={(e) => setHolder(e.target.value)}
                  error={errors.accountHolderName}
                  help="Must match the name on your National ID or RDB certificate so payouts are not delayed."
                />
                {errors.payout ? <p role="alert" className="label-text u-danger">{errors.payout}</p> : null}
              </>
            )}
          </fieldset>

          <div className={styles.actions}>
            <Button variant="secondary" onClick={() => go(2)}>
              <ChevronLeft size={18} aria-hidden="true" /> Back
            </Button>
            <Button type="submit" busy={saving} busyLabel="Saving">
              Save and continue <ChevronRight size={18} aria-hidden="true" />
            </Button>
          </div>
        </form>
      ) : null}

      {step === 4 ? (
        <div className={styles.stack}>
          {gaps.length > 0 ? (
            <Notice tone="warning" title="A few things are still missing" role="status">
              <ul className={styles.list}>
                {gaps.map((key) => {
                  const repair = repairFor(key, idType);
                  return (
                    <li key={key}>
                      {missingLabel(key)}
                      {repair ? (
                        <>
                          {" "}
                          <Button variant="quiet" id={`sell-fix-${key}`} onClick={() => go(repair.step, repair.targetId)}>
                            Fix in step {repair.step}
                          </Button>
                        </>
                      ) : null}
                    </li>
                  );
                })}
              </ul>
            </Notice>
          ) : (
            <Notice tone="success" title="Everything we need is in place" role="status" />
          )}

          <dl className={styles.facts}>
            <div><dt>Shop</dt><dd>{shop.shopName}</dd></div>
            <div><dt>Shop web link</dt><dd>{shop.slug ?? "Not chosen yet"}</dd></div>
            <div><dt>Area</dt><dd>{shop.neighborhood ?? "Not chosen yet"}</dd></div>
            <div><dt>Type of seller</dt><dd>{shop.entityType ? ENTITY_TYPE_LABEL[shop.entityType] : "Not chosen yet"}</dd></div>
            <div><dt>Phone</dt><dd>{shop.contactPhoneMasked ?? "Not set"}</dd></div>
            <div><dt>Name on your document</dt><dd>{shop.kycHolderName ?? "Not set"}</dd></div>
            <div><dt>Dispatch location</dt><dd>{shop.dispatch ? `${shop.dispatch.label}, ${shop.dispatch.addressText}` : "Not set"}</dd></div>
            <div><dt>Opening hours</dt><dd>{shop.dispatch?.hours ? describeHours(shop.dispatch.hours) : "Not set"}</dd></div>
            <div><dt>Payout</dt><dd>{shop.payout ? `${PAYOUT_METHOD_LABEL[shop.payout.method]} to ${shop.payout.destinationMasked}` : "Not set"}</dd></div>
            <div><dt>Documents</dt><dd>{shop.documents.filter((d) => d.status === "REVIEW_READY" || d.status === "APPROVED").length} ready</dd></div>
          </dl>

          {openCode ? (
            <Notice tone="info" role="status" title="A code is still open">
              <p>{openCodeNotice(email, openCode.expiresAt)}</p>
            </Notice>
          ) : null}

          <SellerAgreementPanel agreement={agreement} agreed={agreed} onAgreedChange={setAgreed} />

          {agreement ? (
            <div id="sell-check" tabIndex={-1}>
              <TurnstileWidget action="vendor_onboarding" onToken={setToken} resetSignal={resetSignal} />
            </div>
          ) : null}

          {submitProblem ? (
            <Notice
              tone="danger"
              role="alert"
              id="sell-submit-problem"
              tabIndex={-1}
              title={submitProblem.text}
              actions={
                submitProblem.kind === "coverage" ? (
                  <Button variant="secondary" onClick={() => go(3)}>
                    Edit dispatch pin in step 3
                  </Button>
                ) : submitProblem.kind === "conflict" ? (
                  <Button variant="secondary" onClick={() => void refreshShop()}>
                    Reload application
                  </Button>
                ) : submitProblem.recheck ? (
                  <Button variant="secondary" busy={rechecking} busyLabel="Checking" onClick={() => void recheckApplication()}>
                    Check again
                  </Button>
                ) : null
              }
            />
          ) : null}

          <div className={styles.actions}>
            <Button variant="secondary" onClick={() => go(3)}>
              <ChevronLeft size={18} aria-hidden="true" /> Back
            </Button>
            <Button
              onClick={(event) => {
                opener.current = event.currentTarget;
                setSubmitProblem(null);
                // The window shows the open code itself from here on.
                setOpenCode(null);
                setDialogOpen(true);
              }}
              disabled={!agreement || gaps.length > 0 || !agreed || !token}
            >
              Send application
            </Button>
          </div>
          {agreement && gaps.length === 0 && (!agreed || !token) ? (
            <p className={`label-text ${styles.lead}`} role="status">
              {!agreed ? "Accept the seller agreement" : "Complete the security check"} to send your application.
            </p>
          ) : null}
          <p className="label-text">
            You can leave and come back: we keep your progress. <Link href="/vendor">Go to your seller workspace</Link>
          </p>
        </div>
      ) : null}

      <StepUpDialog
        open={dialogOpen}
        sellerId={sellerId}
        onSessionError={fail}
        onOpenChange={setDialogOpen}
        email={email}
        version={shop.version}
        draftGeneration={draftGeneration}
        checkReady={Boolean(token)}
        onConfirm={sendApplication}
        onCloseAutoFocus={afterDialogClose}
      />
    </fieldset>
  );
}
