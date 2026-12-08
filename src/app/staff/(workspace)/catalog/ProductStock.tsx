"use client";

import { useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { Button } from "@/components/ui/Button";
import { Notice } from "@/components/ui/Notice";
import { TextField } from "@/components/ui/TextField";
import {
  api,
  ApiError,
  isDefiniteRejection,
  newIdempotencyKey,
} from "@/lib/api-client";
import type {
  ImportPreviewView,
  ImportRow,
  ProductStockLot,
} from "@/modules/inventory/admin";
import styles from "@/components/staff/Staff.module.css";
import editor from "./ProductEditor.module.css";

type Intent = {
  key: string;
  body: {
    lotId: string;
    expectedVersion: number;
    quantityDelta: number;
    reason: string;
    reference: string;
  };
};

function LotAdjustment({
  lot,
  disabled,
  pendingId,
  onPendingChange,
}: {
  lot: ProductStockLot;
  disabled: boolean;
  pendingId: string | null;
  onPendingChange: (id: string | null) => void;
}) {
  const router = useRouter();
  const [delta, setDelta] = useState("");
  const [reason, setReason] = useState("");
  const [reference, setReference] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState(false);
  const [uncertain, setUncertain] = useState(false);
  const [busy, setBusy] = useState(false);
  const intent = useRef<Intent | null>(null);
  const operationId = `adjust:${lot.id}`;
  const blocked = disabled || (pendingId !== null && pendingId !== operationId);
  const change = /^-?\d+$/.test(delta.trim()) ? Number(delta.trim()) : NaN;
  const tooLow =
    Number.isInteger(change) &&
    lot.onHand + change < lot.reserved + lot.committed;

  async function submit() {
    if (busy || blocked) return;
    if (!intent.current) {
      if (
        !Number.isSafeInteger(change) ||
        change === 0 ||
        Math.abs(change) > 1_000_000 ||
        !reason.trim() ||
        !reference.trim()
      ) {
        setError(
          "Enter a non-zero whole-unit change, a reason and a reference.",
        );
        return;
      }
      if (tooLow) {
        setError("This would use stock reserved or committed to orders.");
        return;
      }
      intent.current = {
        key: newIdempotencyKey(),
        body: {
          lotId: lot.id,
          expectedVersion: lot.version,
          quantityDelta: change,
          reason: reason.trim(),
          reference: reference.trim(),
        },
      };
    }
    setBusy(true);
    onPendingChange(operationId);
    setError(null);
    setSuccess(false);
    try {
      await api("/staff/inventory/adjustments", {
        method: "POST",
        idempotencyKey: intent.current.key,
        body: intent.current.body,
      });
      intent.current = null;
      setUncertain(false);
      onPendingChange(null);
      setDelta("");
      setReason("");
      setReference("");
      router.refresh();
      setError(null);
      setSuccess(true);
    } catch (e) {
      if (isDefiniteRejection(e)) {
        intent.current = null;
        setUncertain(false);
        onPendingChange(null);
        setError(e.message);
      } else {
        setUncertain(true);
        setError(
          "The adjustment may have been recorded. Check its outcome before making another change.",
        );
      }
    } finally {
      setBusy(false);
    }
  }
  return (
    <details className={editor.stockDetails}>
      <summary>Adjust lot {lot.batchReference}</summary>
      <div className={editor.stockForm}>
        <p className="label-text muted">
          On hand {lot.onHand} · reserved {lot.reserved} · committed{" "}
          {lot.committed}. Changes cannot use units promised to orders.
        </p>
        <TextField
          id={`delta-${lot.id}`}
          label="Change in units"
          inputMode="numeric"
          value={delta}
          onChange={(e) => setDelta(e.target.value)}
          disabled={blocked || uncertain || busy}
          help="Use a minus sign to remove units."
          error={
            tooLow
              ? "This would use stock reserved or committed to orders."
              : null
          }
        />
        <TextField
          id={`reason-${lot.id}`}
          label="Adjustment reason"
          value={reason}
          onChange={(e) => setReason(e.target.value)}
          disabled={blocked || uncertain || busy}
        />
        <TextField
          id={`reference-${lot.id}`}
          label="Adjustment reference"
          value={reference}
          onChange={(e) => setReference(e.target.value)}
          disabled={blocked || uncertain || busy}
          help="For example, a count sheet or sale reference."
        />
        {error ? <Notice tone="danger" title={error} role="alert" /> : null}
        {success ? (
          <Notice tone="success" title="Stock adjusted." role="status" />
        ) : null}
        <div>
          <Button
            variant="secondary"
            busy={busy}
            disabled={blocked || (!uncertain && tooLow)}
            onClick={() => void submit()}
          >
            {uncertain ? "Check adjustment outcome" : "Confirm adjustment"}
          </Button>
        </div>
      </div>
    </details>
  );
}

export function ProductStock({
  variantId,
  sku,
  available,
  lots,
  suppliers,
  permissions,
  disabled,
  pendingId,
  onPendingChange,
}: {
  variantId: string;
  sku: string;
  available: number;
  lots: ProductStockLot[];
  suppliers: { id: string; name: string }[];
  permissions: { canReceive: boolean; canAdjust: boolean };
  disabled: boolean;
  pendingId: string | null;
  onPendingChange: (id: string | null) => void;
}) {
  const router = useRouter();
  const [quantity, setQuantity] = useState("");
  const [batch, setBatch] = useState("");
  const [ownership, setOwnership] = useState<"OWNED" | "CONSIGNED">("OWNED");
  const [supplierId, setSupplierId] = useState("");
  const [agreement, setAgreement] = useState("");
  const [expiry, setExpiry] = useState("");
  const [cost, setCost] = useState("");
  const [reason, setReason] = useState("");
  const [preview, setPreview] = useState<ImportPreviewView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [uncertain, setUncertain] = useState(false);
  const applyIntent = useRef<{
    key: string;
    previewId: string;
    sourceHash: string;
    reason: string;
  } | null>(null);
  const operationId = `receive:${variantId}`;
  const blocked = disabled || (pendingId !== null && pendingId !== operationId);
  const locked = blocked || busy || uncertain || preview?.state === "READY";

  async function makePreview() {
    if (blocked || busy || uncertain) return;
    const count = /^\d+$/.test(quantity) ? Number(quantity) : NaN;
    const unitCost =
      cost === "" ? null : /^\d+$/.test(cost) ? Number(cost) : NaN;
    if (
      !Number.isSafeInteger(count) ||
      count < 0 ||
      count > 2_147_483_647 ||
      !batch.trim() ||
      !reason.trim() ||
      (unitCost !== null &&
        (!Number.isSafeInteger(unitCost) || unitCost < 0)) ||
      (ownership === "CONSIGNED" && (!supplierId || !agreement.trim()))
    ) {
      setError(
        "Enter a counted quantity, batch reference and reason. Consigned stock also needs a supplier and agreement.",
      );
      return;
    }
    const row: ImportRow = {
      sku,
      expectedVariantId: variantId,
      quantityOnHand: count,
      ownership,
      supplierId: ownership === "CONSIGNED" ? supplierId : null,
      agreementReference: ownership === "CONSIGNED" ? agreement.trim() : null,
      batchReference: batch.trim(),
      expiryDate: expiry || null,
      unitCostRwf: unitCost,
    };
    setBusy(true);
    setError(null);
    setSuccess(null);
    try {
      const result = await api<ImportPreviewView>(
        "/staff/inventory/import-previews",
        { method: "POST", body: { rows: [row] } },
      );
      setPreview(result);
      if (result.state !== "READY")
        setError(
          result.errors.map((issue) => issue.message).join(" ") ||
            "The stock details could not be checked.",
        );
    } catch (e) {
      setError(
        e instanceof ApiError
          ? e.message
          : "The stock details could not be checked.",
      );
    } finally {
      setBusy(false);
    }
  }

  async function apply() {
    if (busy || blocked || !preview) return;
    applyIntent.current ??= {
      key: newIdempotencyKey(),
      previewId: preview.id,
      sourceHash: preview.sourceHash,
      reason: reason.trim(),
    };
    const intent = applyIntent.current;
    setBusy(true);
    onPendingChange(operationId);
    setError(null);
    try {
      await api(`/staff/inventory/import-previews/${intent.previewId}/apply`, {
        method: "POST",
        idempotencyKey: intent.key,
        body: { sourceHash: intent.sourceHash, reason: intent.reason },
      });
      applyIntent.current = null;
      setUncertain(false);
      onPendingChange(null);
      setPreview(null);
      setQuantity("");
      setBatch("");
      setReason("");
      setExpiry("");
      setCost("");
      setAgreement("");
      setSupplierId("");
      setOwnership("OWNED");
      setSuccess("Stock received and recorded.");
      router.refresh();
    } catch (e) {
      if (isDefiniteRejection(e)) {
        applyIntent.current = null;
        setUncertain(false);
        onPendingChange(null);
        setPreview(null);
        setError(e.message);
      } else {
        setUncertain(true);
        setError(
          "The receipt may have been recorded. Keep this page open and check its outcome before trying again.",
        );
      }
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className={editor.stockPanel}>
      <div className={editor.stockTitle}>
        <strong>Stock</strong>
        <span className="label-text muted">{sku}</span>
      </div>
      <p className="label-text">
        Available to sell: <strong>{available}</strong>
      </p>
      {disabled ? (
        <p className="label-text muted">
          Save your product changes before managing stock.
        </p>
      ) : null}
      {lots.length ? (
        <ul className={editor.stockLots}>
          {lots.map((lot) => (
            <li key={lot.id}>
              <div className={editor.stockLotSummary}>
                <strong>Lot {lot.batchReference}</strong>
                <span>
                  On hand {lot.onHand} · reserved {lot.reserved} · committed{" "}
                  {lot.committed}
                </span>
              </div>
              <p className="label-text muted">
                {lot.isActive ? "Active" : "Inactive"} ·{" "}
                {lot.ownership === "OWNED" ? "Owned by BeautyBOX" : "Consigned"}
                {lot.expiryDate ? ` · Expires ${lot.expiryDate}` : ""}
              </p>
              {permissions.canAdjust ? (
                <LotAdjustment
                  lot={lot}
                  disabled={disabled}
                  pendingId={pendingId}
                  onPendingChange={onPendingChange}
                />
              ) : null}
            </li>
          ))}
        </ul>
      ) : (
        <p className="label-text muted">
          No stock lots recorded for this option.
        </p>
      )}
      {permissions.canReceive ? (
        <details className={editor.stockDetails}>
          <summary>Receive stock</summary>
          <div className={editor.stockForm}>
            <p className="label-text muted">
              Use the quantity physically counted. Save and review product
              content first. A new batch creates a new lot; adjust an existing
              lot above.
            </p>
            <TextField
              id={`stock-count-${variantId}`}
              label="Counted quantity"
              inputMode="numeric"
              value={quantity}
              onChange={(e) => setQuantity(e.target.value)}
              disabled={locked}
            />
            <TextField
              id={`stock-batch-${variantId}`}
              label="Batch or lot reference"
              value={batch}
              onChange={(e) => setBatch(e.target.value)}
              disabled={locked}
              maxLength={80}
            />
            <div className={styles.fieldStack}>
              <label htmlFor={`stock-owner-${variantId}`}>
                Stock ownership
              </label>
              <select
                id={`stock-owner-${variantId}`}
                className={styles.selectField}
                value={ownership}
                onChange={(e) =>
                  setOwnership(e.target.value as "OWNED" | "CONSIGNED")
                }
                disabled={locked}
              >
                <option value="OWNED">Owned by BeautyBOX</option>
                <option value="CONSIGNED">Consigned by supplier</option>
              </select>
            </div>
            {ownership === "CONSIGNED" ? (
              <>
                <div className={styles.fieldStack}>
                  <label htmlFor={`stock-supplier-${variantId}`}>
                    Supplier
                  </label>
                  <select
                    id={`stock-supplier-${variantId}`}
                    className={styles.selectField}
                    value={supplierId}
                    onChange={(e) => setSupplierId(e.target.value)}
                    disabled={locked}
                  >
                    <option value="">Choose a supplier</option>
                    {suppliers.map((supplier) => (
                      <option key={supplier.id} value={supplier.id}>
                        {supplier.name}
                      </option>
                    ))}
                  </select>
                </div>
                <TextField
                  id={`stock-agreement-${variantId}`}
                  label="Agreement reference"
                  value={agreement}
                  onChange={(e) => setAgreement(e.target.value)}
                  disabled={locked}
                  maxLength={120}
                />
              </>
            ) : null}
            <TextField
              id={`stock-expiry-${variantId}`}
              label="Expiry date"
              type="date"
              optional
              value={expiry}
              onChange={(e) => setExpiry(e.target.value)}
              disabled={locked}
            />
            <TextField
              id={`stock-cost-${variantId}`}
              label="Unit cost (RWF)"
              inputMode="numeric"
              optional
              value={cost}
              onChange={(e) => setCost(e.target.value)}
              disabled={locked}
            />
            <TextField
              id={`stock-receipt-reason-${variantId}`}
              label="Count reference or reason"
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              disabled={locked}
              maxLength={500}
            />
            {error ? <Notice tone="danger" title={error} role="alert" /> : null}
            {success ? (
              <Notice tone="success" title={success} role="status" />
            ) : null}
            {preview?.state === "READY" ? (
              <div className={editor.stockConfirm}>
                <p>
                  Receive <strong>{quantity} units</strong> for{" "}
                  <strong>{sku}</strong>, lot <strong>{batch}</strong>?
                </p>
                <div className={styles.row}>
                  <Button
                    busy={busy}
                    disabled={blocked}
                    onClick={() => void apply()}
                  >
                    {uncertain ? "Check receipt outcome" : "Confirm receipt"}
                  </Button>
                  {!uncertain ? (
                    <Button
                      variant="secondary"
                      disabled={busy || blocked}
                      onClick={() => setPreview(null)}
                    >
                      Edit details
                    </Button>
                  ) : null}
                </div>
              </div>
            ) : (
              <div>
                <Button
                  variant="secondary"
                  busy={busy}
                  disabled={locked}
                  onClick={() => void makePreview()}
                >
                  Review receipt
                </Button>
              </div>
            )}
          </div>
        </details>
      ) : null}
    </div>
  );
}
