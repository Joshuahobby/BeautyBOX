"use client";

import {
  createContext,
  useContext,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  allowedBulkActions,
  bulkIneligibleReason,
  type BulkAction,
  type BulkActionDef,
  type BulkPermissions,
} from "@/modules/orders/bulk-actions";
import styles from "./orders.module.css";

export type BulkItem = {
  id: string;
  reference: string;
  version: number;
  state: string;
  deliveryState: string | null;
  payment: {
    expectedRevision: number;
    quoteId: string;
    totalRwf: number;
  } | null;
  receipts: { id: string; remaining: number; verifiedAt: string }[];
  financeRefunds: {
    id: string;
    version: number;
    amount: number;
    state: string;
    flag: string | null;
    reason: string;
    collected: number | null;
    remaining: number | null;
    waiting: number;
    paymentFlagged: boolean;
  }[];
  financeAttempts: {
    id: string;
    state: string;
    flag: string | null;
    createdAt: string;
  }[];
};

type Selection = {
  items: BulkItem[];
  allowed: BulkActionDef[];
  archived: boolean;
  action: BulkAction | "";
  setAction: (action: BulkAction | "") => void;
  selected: string[];
  setSelected: (ids: string[]) => void;
  /** Why each order cannot take the chosen action; empty until an action is chosen. */
  ineligible: Record<string, string>;
  /** True while a batch is running or its results are on screen. */
  locked: boolean;
  setLocked: (locked: boolean) => void;
};

const SelectionContext = createContext<Selection | null>(null);

/** Shares the queue's selection and chosen action between the order list and the bulk panel. */
export function BulkSelectionProvider({
  items,
  permissions,
  archived,
  children,
}: {
  items: BulkItem[];
  permissions: BulkPermissions;
  archived: boolean;
  children: React.ReactNode;
}) {
  const [selected, setSelected] = useState<string[]>([]);
  const [action, setAction] = useState<BulkAction | "">("");
  const [locked, setLocked] = useState(false);
  const allowed = useMemo(
    () => allowedBulkActions(permissions, archived),
    [permissions, archived],
  );
  const ineligible = useMemo(() => {
    if (!action) return {};
    const out: Record<string, string> = {};
    for (const item of items) {
      const reason = bulkIneligibleReason(action, item);
      if (reason) out[item.id] = reason;
    }
    return out;
  }, [action, items]);
  return (
    <SelectionContext.Provider
      value={{
        items,
        allowed,
        archived,
        action,
        setAction,
        selected,
        setSelected,
        ineligible,
        locked,
        setLocked,
      }}
    >
      {children}
    </SelectionContext.Provider>
  );
}

export function useBulkSelection(): Selection {
  const value = useContext(SelectionContext);
  if (!value)
    throw new Error("useBulkSelection needs a BulkSelectionProvider.");
  return value;
}

/** One order's checkbox, in its table row or mobile card. */
export function SelectOrder({
  id,
  reference,
}: {
  id: string;
  reference: string;
}) {
  const { selected, setSelected, ineligible, locked } = useBulkSelection();
  const checked = selected.includes(id);
  const reason = ineligible[id];
  // The list renders each order twice (table and cards), so the id must be per instance.
  const reasonId = useId();
  return (
    <label
      className={styles.bulkSelect}
      data-bulk-ineligible={reason ? "" : undefined}
    >
      <input
        type="checkbox"
        aria-label={`Select ${reference}`}
        aria-describedby={reason ? reasonId : undefined}
        checked={checked}
        disabled={locked}
        onChange={(e) =>
          setSelected(
            e.target.checked
              ? [...selected, id]
              : selected.filter((x) => x !== id),
          )
        }
      />
      {reason ? (
        <>
          <span className={styles.bulkTag} aria-hidden="true">
            Not included
          </span>
          <span id={reasonId} className={styles.bulkReason}>
            {reason}
          </span>
        </>
      ) : null}
    </label>
  );
}

/** Selects every order on this page that can take the chosen action. */
export function SelectAllOrders() {
  const { items, selected, setSelected, ineligible, locked } =
    useBulkSelection();
  const selectable = items.map((i) => i.id).filter((id) => !ineligible[id]);
  const all =
    selectable.length > 0 && selectable.every((id) => selected.includes(id));
  const some = selected.length > 0 && !all;
  const ref = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (ref.current) ref.current.indeterminate = some;
  }, [some]);
  return (
    <input
      ref={ref}
      type="checkbox"
      aria-label="Select all orders on this page"
      checked={all}
      disabled={locked || selectable.length === 0}
      onChange={() => setSelected(all ? [] : selectable)}
    />
  );
}
