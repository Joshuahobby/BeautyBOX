"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { Check, ChevronLeft, ChevronRight, MapPin } from "lucide-react";
import { Button, ButtonLink } from "@/components/ui/Button";
import { Notice } from "@/components/ui/Notice";
import { TextAreaField, TextField } from "@/components/ui/TextField";
import { api, ApiError, isDefiniteRejection, newIdempotencyKey } from "@/lib/api-client";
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
  typingFieldFor,
  type AutosaveForm,
  type Entity,
  type OnboardingFormValues,
  type PayoutMethod,
  type RejectedValues,
  type StepUpChallenge,
  type SubmitFailure,
  type SubmitProblem,
} from "@/lib/vendor-onboarding-form";
import { useDebouncedSave } from "@/lib/use-debounced-save";
import { uploadKycDocument, uploadShopLogo, type KycDocType } from "@/lib/vendor-upload";
import { draftKey, restoreDraft, serializeDraft, type SellerDraft } from "@/lib/seller-draft";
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
/**
 * Autosave shares the server's limit of 60 saves in 10 minutes with Save and continue, so it keeps to
 * half of it: a seller's own save is never refused as too many attempts.
 */
const AUTOSAVE_BUDGET = { count: 30, windowMs: 10 * 60 * 1000 };

const isConflict = (error: unknown) => error instanceof ApiError && error.code === "VERSION_CONFLICT";
const isOffline = (error: unknown) => error instanceof ApiError && error.status === 0 && error.code === "NETWORK";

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

  useEffect(() => {
    shopRef.current = shop;
  }, [shop]);

  // What was typed but not saved yet comes back after a reload; see lib/seller-draft for the fields.
  const [draftRead, setDraftRead] = useState(false);
  useEffect(() => {
    // Read after the first paint: the server cannot see this device's storage.
    const timer = window.setTimeout(() => {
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
    if (!draftRead) return;
    const timer = window.setTimeout(() => {
      try {
        if (shop.status === "PENDING_APPROVAL") window.localStorage.removeItem(draftKey(sellerId));
        else {
          const values = { shopName, slug, slugTouched, bio, neighborhood, entityType, label: dispatchLabel, hoursChoice, customHours, payoutMethod: method };
          window.localStorage.setItem(draftKey(sellerId), serializeDraft(values, shop.version, Date.now()));
        }
      } catch {
        // A full or refused storage only means there is no copy.
      }
    }, 400);
    return () => window.clearTimeout(timer);
  }, [draftRead, sellerId, shop.status, shop.version, shopName, slug, slugTouched, bio, neighborhood, entityType, dispatchLabel, hoursChoice, customHours, method]);

  useEffect(() => {
    if (firstRender.current) {
      firstRender.current = false;
      return;
    }
    heading.current?.focus();
  }, [step]);

  const fail = (cause: unknown) => {
    if (cause instanceof ApiError) {
      setNotice({ tone: "danger", text: cause.message, conflict: cause.code === "VERSION_CONFLICT" });
      if (cause.fieldErrors.length) {
        // Nested names ("payout.destination") are matched to the input they belong to.
        const found = normalizeFieldErrors(cause.fieldErrors);
        if (found.slug) setSlugOpen(true);
        setErrors(found);
        focusFirstError(found);
      }
    } else if (cause instanceof UploadFileError) {
      setNotice({ tone: "danger", text: cause.message });
    } else {
      setNotice({ tone: "danger", text: "Something went wrong. Please try again." });
    }
  };

  /** Puts every control back to the values of one saved snapshot, and drops everything that belonged to the old draft. */
  function applyForm(values: OnboardingFormValues) {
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
    setLogoFile(null);
    setLogoInputKey((value) => value + 1);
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
    // An autosave still out would make this screen's own save look like another screen's.
    await autosave.hold();
    const limit = timeoutMs ? withTimeout(null, timeoutMs) : null;
    try {
      const fresh = await api<Shop>("/vendor/onboarding", { signal: limit?.signal });
      const merged = mergeDocumentRefresh(shopRef.current, fresh);
      shopRef.current = merged.shop;
      setShop(merged.shop);
      setUnverifiedGaps([]);
      if (merged.changedElsewhere) {
        setNotice({ tone: "warning", text: "Your application was changed on another screen. Load the latest version before you save here.", conflict: true });
      }
      return merged.shop;
    } finally {
      limit?.done();
      autosave.resume();
    }
  }

  /** Replaces the whole draft with the saved application: the one explicit way to pick up another screen's changes. */
  async function reloadDraft() {
    await autosave.hold();
    try {
      const snapshot = reloadSnapshot(await api<Shop>("/vendor/onboarding"));
      shopRef.current = snapshot.shop;
      setShop(snapshot.shop);
      applyForm(snapshot.form);
      setRejected({});
    } finally {
      autosave.resume();
    }
  }

  /** Looks at the saved application again, for example after another screen changed it. */
  async function refreshShop() {
    try {
      await reloadDraft();
      setNotice({ tone: "success", text: "Your application is up to date." });
      // The button that was pressed is gone with the old draft: the cursor goes to the step heading.
      window.setTimeout(() => heading.current?.focus(), 0);
    } catch (cause) {
      fail(cause);
    }
  }

  // ---- Autosave (steps 1 to 3) ----

  /** Every control's current value. */
  function currentForm(): OnboardingFormValues {
    return {
      shopName, slug, slugTouched, bio, neighborhood, entityType, phone, editPhone, tin, editTin,
      label: dispatchLabel, addressText: dispatchAddress, lat, lng, hoursChoice, customHours,
      payoutMethod: method, destination, accountHolderName: holder, editPayout, idType, kycHolderName, agreed,
    };
  }

  const autosaveForm: AutosaveForm = {
    shopName, slug, bio, neighborhood, entityType, kycHolderName,
    label: dispatchLabel, addressText: dispatchAddress, lat, lng, hoursChoice, customHours,
    phone, tin, payoutMethod: method, destination, accountHolderName: holder,
  };

  /**
   * Sends the details that changed and pass the server's check, against the latest saved version. A
   * detail the server refuses (for example a shop link someone else has) is left out and the rest is
   * sent again once; the status line then names it as not saved.
   */
  async function autosaveDraft(_value: unknown, signal: AbortSignal) {
    let refused = rejected;
    for (let attempt = 0; attempt < 2; attempt++) {
      const saved = shopRef.current;
      if (saved.status !== "DRAFT" && saved.status !== "REJECTED") return;
      const editingNow = editingFlags(saved, { phone: editPhone, tin: editTin, payout: editPayout });
      const { body } = autosavePlan(autosaveForm, saved, { rejected: refused, editing: editingNow });
      if (!body) return;
      const limit = withTimeout(signal, AUTOSAVE_TIMEOUT_MS);
      try {
        // onboardingStep 1 never moves the saved step on: only Save and continue does. No keepalive: a
        // save cut off by a reload must not land after the reloaded page has read the draft, or that
        // page's next save would meet a version conflict it did not cause.
        const next = await api<Shop>("/vendor/onboarding", { method: "PUT", body: { expectedVersion: saved.version, onboardingStep: 1, ...body }, signal: limit.signal });
        if (signal.aborted) return;
        shopRef.current = next;
        setShop(next);
        return;
      } catch (cause) {
        if (signal.aborted) throw cause;
        if (cause instanceof ApiError && cause.code === "VALIDATION_ERROR" && attempt === 0) {
          const found = rejectedFromFieldErrors(cause.fieldErrors, body);
          if (Object.keys(found).length) {
            refused = { ...refused, ...found };
            setRejected(refused);
            continue;
          }
        }
        // A request that took too long may or may not have been saved: it is reported as not saved.
        if (!(cause instanceof ApiError)) throw new ApiError(0, "TIMEOUT", "Not saved.");
        throw cause;
      } finally {
        limit.done();
      }
    }
  }

  /**
   * Another screen saved first. Its version is loaded everywhere, so nothing it changed is undone;
   * only the field the seller is typing in keeps its text, and that is saved after the next pause.
   */
  async function reloadAfterConflict() {
    const typing = typingFieldFor(document.activeElement?.id);
    const kept = currentForm();
    const fresh = await api<Shop>("/vendor/onboarding");
    shopRef.current = fresh;
    setShop(fresh);
    applyForm(mergeConflictReload(fresh, kept, typing));
    setRejected({});
    setNotice({ tone: "warning", text: "Your application was changed on another screen. We loaded the latest version and kept what you were typing." });
  }

  const autosave = useDebouncedSave({
    value: autosaveSource(autosaveForm),
    delayMs: 1_500,
    save: autosaveDraft,
    onConflict: reloadAfterConflict,
    isConflict,
    isOffline,
    budget: AUTOSAVE_BUDGET,
  });
  const autosaveText = autosaveStatusText(autosave.state, autosavePlan(autosaveForm, shop, { rejected, editing: editingFlags(shop, { phone: editPhone, tin: editTin, payout: editPayout }) }).unsaved);

  /** Saves part of the application. The shop's current version travels with it so two screens cannot overwrite each other. */
  async function persist(body: Record<string, unknown>): Promise<boolean> {
    setSaving(true);
    setNotice(null);
    setErrors({});
    // Autosave waits: its request already out settles first, so this save is checked against the version it made.
    await autosave.hold();
    try {
      const next = await api<Shop>("/vendor/onboarding", { method: "PUT", body: { expectedVersion: shopRef.current.version, ...body } });
      shopRef.current = next;
      setShop(next);
      setUnverifiedGaps([]);
      return true;
    } catch (cause) {
      fail(cause);
      return false;
    } finally {
      autosave.resume();
      setSaving(false);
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
      const result = await uploadShopLogo(prepared!, logoAlt(shopName));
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
          await uploadKycDocument(slot, prepared[index]!);
        } catch (cause) {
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
  function showSubmitProblem(problem: SubmitProblem) {
    setSubmitProblem(problem);
    const first = problem.repairs[0];
    const target = first ? `sell-fix-${first.key}` : "sell-submit-problem";
    // If the code window is closing, it would put the cursor back on Send application: it goes here instead.
    focusAfterDialog.current = target;
    window.setTimeout(() => document.getElementById(target)?.focus(), 0);
  }

  /** Where the cursor goes as the code window closes: the problem on the page, the security check, or back to Send. */
  function afterDialogClose(event: Event) {
    const target = focusAfterDialog.current ?? (token ? null : "sell-check");
    focusAfterDialog.current = null;
    if (!target) return;
    event.preventDefault();
    document.getElementById(target)?.focus();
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
      showSubmitProblem(result.problem);
    } catch {
      // Still no answer: the message and its button stay.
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
    try {
      const next = await api<Shop>("/vendor/onboarding/submit", {
        method: "POST",
        idempotencyKey: submitKey.current,
        body: {
          expectedVersion: shopRef.current.version,
          challengeId: proof.challengeId,
          otp: proof.otp,
          turnstileToken: token,
          agreementVersion,
          agreementAccepted: true,
        },
      });
      submitKey.current = null;
      setShop(next);
      setDialogOpen(false);
      router.refresh();
    } catch (cause) {
      // The security check is single-use and the code cannot be sent twice with one key, so every new attempt is a new request.
      submitKey.current = null;
      setToken(null);
      setResetSignal((value) => value + 1);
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
    api<{ challenge: StepUpChallenge | null }>("/vendor/step-up/active?action=VENDOR_ONBOARDING_SUBMIT").then(
      (found) => {
        if (live) setOpenCode(found.challenge && found.challenge.version === shopRef.current.version ? found.challenge : null);
      },
      () => undefined,
    );
    return () => {
      live = false;
    };
  }, [onStepFour, shop.version]);
  useEffect(() => {
    const wait = msUntilExpiry(openCode, Date.now());
    if (wait === null) return;
    const timer = window.setTimeout(() => setOpenCode(null), wait);
    return () => window.clearTimeout(timer);
  }, [openCode]);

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
    <div className={styles.stack}>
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

      {notice ? (
        <Notice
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
              onClick={() => {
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
        onOpenChange={setDialogOpen}
        email={email}
        version={shop.version}
        draftGeneration={draftGeneration}
        checkReady={Boolean(token)}
        onConfirm={sendApplication}
        onCloseAutoFocus={afterDialogClose}
      />
    </div>
  );
}
