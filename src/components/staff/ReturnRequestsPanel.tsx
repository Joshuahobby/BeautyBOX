import Link from "next/link";
import { formatKigaliDateTime } from "@/messages";
import type { OrderReturnsView } from "@/modules/returns/read";
import type { StaffReturnRequest } from "@/modules/returns/requests";
import { formatRwf } from "@/modules/shared/money";
import { ActionDialog, type ActionField } from "./ActionDialog";
import { RecordRequestedReturn } from "./RecordRequestedReturn";
import { isOpenRequest, recordGroups, RETURN_REASON_LABEL, RETURN_STATE_TONE, RETURN_TAB_LABEL } from "./return-requests";
import { StatusPill } from "./StatusPill";
import staff from "./Staff.module.css";
import marketplace from "./Marketplace.module.css";
import styles from "./ReturnRequestsPanel.module.css";

// Staff → Returns: the shoppers' return requests (Phase 2 M4b, DR-203). Cards below 768 px, table rows from 768 px.
// What the shopper wrote is shown as plain text only.

export type ReturnRequestsPanelProps = {
  items: StaffReturnRequest[];
  /** The returns of the orders on this page, by order; empty for someone who may not decide. */
  returnsOf: ReadonlyMap<string, OrderReturnsView>;
  canDecide: boolean;
  label: string;
};

const message = (help: string, optional = false): ActionField => ({
  name: "message", label: "Message to the shopper", kind: "textarea", optional, help: `${help} The shopper reads it on the order page. 300 characters or fewer.`,
});

function Decide({ item }: { item: StaffReturnRequest }) {
  const common = {
    endpoint: `/staff/return-requests/${item.id}/decision`,
    summary: [`Order ${item.orderReference} · ${RETURN_REASON_LABEL[item.reason]}`],
  };
  const body = (decision: "APPROVE" | "DECLINE" | "CLOSE") => ({ decision, expectedVersion: item.version });
  if (item.state === "APPROVED") {
    return (
      <ActionDialog
        {...common}
        triggerLabel="Close"
        triggerAriaLabel={`Close the return request of order ${item.orderReference}`}
        title="Close this return request"
        summary={[...common.summary, "Close it when the items were not accepted or never came. What is already recorded stays."]}
        staticBody={body("CLOSE")}
        fields={[message("Say why.")]}
        confirmLabel="Close request"
        successMessage={`Return request of order ${item.orderReference} closed.`}
      />
    );
  }
  return (
    <>
      <ActionDialog
        {...common}
        triggerLabel="Approve"
        triggerVariant="primary"
        triggerAriaLabel={`Approve the return request of order ${item.orderReference}`}
        title="Approve this return request"
        summary={[...common.summary, "Then arrange the collection. Nothing is refunded until the return is recorded."]}
        staticBody={body("APPROVE")}
        fields={[message("For example when the rider comes.", true)]}
        confirmLabel="Approve request"
        successMessage={`Return request of order ${item.orderReference} approved.`}
      />
      <ActionDialog
        {...common}
        triggerLabel="Decline"
        triggerAriaLabel={`Decline the return request of order ${item.orderReference}`}
        title="Decline this return request"
        summary={[...common.summary, "The items can be asked for again while the 7 days last."]}
        staticBody={body("DECLINE")}
        fields={[message("Say why.")]}
        confirmLabel="Decline request"
        successMessage={`Return request of order ${item.orderReference} declined.`}
      />
    </>
  );
}

function Actions({ item, returns }: { item: StaffReturnRequest; returns: OrderReturnsView | undefined }) {
  const request = returns?.openRequests.find((open) => open.id === item.id);
  return (
    <div className={marketplace.actions}>
      <Decide item={item} />
      {returns && request ? <RecordRequestedReturn order={{ id: item.orderId, reference: item.orderReference }} returns={returns} request={request} /> : null}
    </div>
  );
}

/** What staff should know before they press anything. */
function Hints({ item, returns }: { item: StaffReturnRequest; returns: OrderReturnsView | undefined }) {
  if (!isOpenRequest(item.state)) return null;
  const waiting = returns?.openRequests.find((open) => open.id === item.id)?.lines;
  const partly = item.lines.some((line) => line.recordedQuantity > 0);
  return (
    <>
      {item.hasEmail ? null : <p className={marketplace.hint}>No e-mail address on this order: the shopper sees our answer only on the order page. Call them too; the number is on the order.</p>}
      {waiting && recordGroups(waiting).length > 1 ? (
        <p className={marketplace.hint}>This request takes two returns: one for the BeautyBOX items and one for the shop items.</p>
      ) : null}
      {partly && waiting?.length !== 0 ? <p className={marketplace.hint}>A part of this request is recorded. The rest is still to record.</p> : null}
      {waiting?.length === 0 ? (
        <p className={marketplace.hint}>Nothing is left to record for this request. {item.state === "APPROVED" ? "Close" : "Decline"} it and tell the shopper why.</p>
      ) : null}
    </>
  );
}

function Items({ item }: { item: StaffReturnRequest }) {
  return (
    <ul className={styles.items}>
      {item.lines.map((line) => (
        <li key={line.orderLineId}>
          {line.quantity} × {[line.title, ...Object.values(line.attributes)].join(" · ")}
          {isOpenRequest(item.state) || line.recordedQuantity > 0 ? (
            <>
              <br />
              <span className="label-text muted">{line.recordedQuantity} of {line.quantity} recorded</span>
            </>
          ) : null}
        </li>
      ))}
    </ul>
  );
}

function Reason({ item }: { item: StaffReturnRequest }) {
  return (
    <>
      <strong>{RETURN_REASON_LABEL[item.reason]}</strong>
      {item.reason === "CHANGE_OF_MIND" ? <span className="label-text muted"> {item.sealed ? "Unopened and sealed, says the shopper" : "Not sealed, says the shopper"}</span> : null}
      {item.details ? <p className={styles.text}>{item.details}</p> : null}
      {item.staffMessage ? <p className={`label-text muted ${styles.text}`}>Our message: {item.staffMessage}</p> : null}
    </>
  );
}

function refundOf({ estimate, recordedRefundRwf }: StaffReturnRequest): { label: string; amount: string }[] {
  const range = estimate && estimate.minRefundRwf !== estimate.maxRefundRwf ? `${formatRwf(estimate.minRefundRwf)} to ` : "";
  return [
    ...(recordedRefundRwf > 0 ? [{ label: "Refund recorded", amount: formatRwf(recordedRefundRwf) }] : []),
    ...(estimate && estimate.maxRefundRwf > 0 ? [{ label: "Estimated refund", amount: range + formatRwf(estimate.maxRefundRwf) }] : []),
  ];
}

const State = ({ item }: { item: StaffReturnRequest }) => <StatusPill tone={RETURN_STATE_TONE[item.state]}>{RETURN_TAB_LABEL[item.state]}</StatusPill>;

export function ReturnRequestsPanel({ items, returnsOf, canDecide, label }: ReturnRequestsPanelProps) {
  const withActions = canDecide && items.some((item) => isOpenRequest(item.state));
  return (
    <>
      <ul className={marketplace.cards} aria-label={label}>
        {items.map((item) => (
          <li key={item.id} data-return-request={item.id}>
            <p className={marketplace.cardTitle}>
              <Link href={`/staff/orders/${item.orderId}`} className={marketplace.target}>{item.orderReference}</Link>
            </p>
            <div className={marketplace.pills}><State item={item} /></div>
            <Items item={item} />
            <div><Reason item={item} /></div>
            <dl className={marketplace.cardFacts}>
              <div>
                <dt>Asked</dt>
                <dd>{formatKigaliDateTime(item.createdAt)}</dd>
              </div>
              {refundOf(item).map((refund) => (
                <div key={refund.label}>
                  <dt>{refund.label}</dt>
                  <dd>{refund.amount}</dd>
                </div>
              ))}
            </dl>
            <Hints item={item} returns={returnsOf.get(item.orderId)} />
            {canDecide && isOpenRequest(item.state) ? <Actions item={item} returns={returnsOf.get(item.orderId)} /> : null}
          </li>
        ))}
      </ul>
      <div className={`${staff.tableRegion} ${marketplace.tableOnly}`} role="region" aria-label={label} tabIndex={0}>
        <table className={`${staff.table} ${styles.table}`}>
          <thead>
            <tr>
              <th scope="col">Order</th>
              <th scope="col">Items</th>
              <th scope="col">Reason</th>
              <th scope="col">State</th>
              {withActions ? <th scope="col">Action</th> : null}
            </tr>
          </thead>
          <tbody>
            {items.map((item) => (
              <tr key={item.id} data-return-request={item.id}>
                <td>
                  <Link href={`/staff/orders/${item.orderId}`} className={marketplace.target}>{item.orderReference}</Link>
                  <br />
                  <span className="label-text muted">Asked {formatKigaliDateTime(item.createdAt)}</span>
                </td>
                <td>
                  <Items item={item} />
                  {refundOf(item).map((refund) => (
                    <p key={refund.label} className={marketplace.hint}>{refund.label} {refund.amount}</p>
                  ))}
                </td>
                <td className={styles.words}><Reason item={item} /></td>
                <td><State item={item} /></td>
                {withActions ? (
                  <td>
                    <Hints item={item} returns={returnsOf.get(item.orderId)} />
                    {isOpenRequest(item.state) ? <Actions item={item} returns={returnsOf.get(item.orderId)} /> : null}
                  </td>
                ) : null}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </>
  );
}
