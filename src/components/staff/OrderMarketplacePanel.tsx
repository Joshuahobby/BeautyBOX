"use client";

import Link from "next/link";
import { Notice } from "@/components/ui/Notice";
import { formatKigaliDateTime } from "@/messages";
import { formatRwf } from "@/modules/shared/money";
import { ActionDialog, type ActionField } from "./ActionDialog";
import { DispatchBriefPanel } from "./DispatchBriefPanel";
import {
  canCancelSuspendedSlice,
  canOfferSplit,
  canOverridePickup,
  countOf,
  isHeldForStoppedShop,
  showsDispatchBrief,
  SLICE_STATE_LABEL,
  SLICE_STATE_TONE,
  splitCandidates,
  splitConfirmation,
  splitSelectionError,
  STOP_STATE_LABEL,
  TRIP_STATE_LABEL,
  TRIP_STATE_TONE,
  tripActions,
  tripSlices,
  type MarketplaceOrder,
} from "./marketplace-labels";
import { StatusPill } from "./StatusPill";
import styles from "./Staff.module.css";
import local from "./Marketplace.module.css";

// Staff -> Orders -> one order: its shops and its rider trips (Phase 2 M3b-2, spec §7.3). Shown
// only for an order with a marketplace shop's items, more than one slice or more than one trip, so
// a Phase 1 order keeps its screen. Every action here is a guarded command (CC-54): the server
// checks the role, the order version and the state again. The order passed in never holds a rider
// pickup code; codes exist only in the dispatch brief, fetched on demand.

type Slice = MarketplaceOrder["vendorSlices"][number];
type Trip = MarketplaceOrder["fulfillments"][number];

export type OrderMarketplacePanelProps = {
  order: MarketplaceOrder;
  /** fulfillment.write: rider trips, pickup override, split, hub hold, dispatch brief. */
  canFulfil: boolean;
  /** orders.cancel: cancel a suspended shop's items. */
  canCancel: boolean;
  /** fulfillment.write or refunds.approve: pause or release seller payouts for a complaint. */
  canHoldPayouts: boolean;
  /** The customer's pending cancellation request, shown before a handover that would decline it. */
  cancellationReason: string | null;
};

const NO_IDENTIFIERS = "Do not include phone numbers, ID numbers or account numbers.";
const reason = (defaultValue?: string, help = "Recorded in the order history."): ActionField => ({ name: "reason", label: "Reason", kind: "textarea", defaultValue, help });
const when: ActionField = { name: "occurredAt", label: "When it happened", kind: "datetime" };
const time = (iso: string | null) => (iso ? formatKigaliDateTime(iso) : "—");
/** The time the shop has to accept by; once it has accepted, when it did. */
const acceptBy = (slice: Slice) => (slice.acceptedAt ? `Accepted ${formatKigaliDateTime(slice.acceptedAt)}` : time(slice.slaDeadlineAt));
const names = new Intl.ListFormat("en-GB", { style: "long", type: "conjunction" });

function SliceStatus({ slice }: { slice: Slice }) {
  return (
    <div className={local.pills}>
      <StatusPill tone={SLICE_STATE_TONE[slice.state] ?? "plain"}>{SLICE_STATE_LABEL[slice.state] ?? slice.state}</StatusPill>
      {slice.sellerStatus === "SUSPENDED" ? <StatusPill tone="danger">Shop suspended</StatusPill> : null}
      {slice.sellerStatus === "CLOSED" ? <StatusPill tone="danger">Shop closed</StatusPill> : null}
      {isHeldForStoppedShop(slice) ? <StatusPill tone="warn">Shop not taking orders</StatusPill> : null}
    </div>
  );
}

function SlicePickup({ slice }: { slice: Slice }) {
  if (!slice.stop) return <span className="muted">{slice.sellerType === "FIRST_PARTY" ? "Packed at BeautyBOX" : "No pickup planned yet"}</span>;
  return (
    <div className={local.pills}>
      <StatusPill tone={slice.stop.state === "COLLECTED" ? "ok" : slice.stop.state === "CANCELLED" ? "danger" : "plain"}>{STOP_STATE_LABEL[slice.stop.state] ?? slice.stop.state}</StatusPill>
      <span>Trip {slice.stop.fulfillmentSequence}</span>
    </div>
  );
}

function SliceAttempts({ slice }: { slice: Slice }) {
  if (!slice.stop || slice.sellerType === "FIRST_PARTY") return <span className="muted">No code needed</span>;
  return (
    <div className={local.pills}>
      <span className="tabular">{slice.stop.pickupCodeAttempts === 0 ? "No wrong codes" : countOf(slice.stop.pickupCodeAttempts, "wrong code", "wrong codes")}</span>
      {slice.stop.pickupCodeLocked ? (
        <StatusPill tone="danger" icon="locked">
          Code locked
        </StatusPill>
      ) : null}
    </div>
  );
}

function ShopName({ slice }: { slice: Slice }) {
  // Only a marketplace shop has a page under Staff -> Vendors.
  return slice.sellerType === "THIRD_PARTY" ? (
    <Link className={local.target} href={`/staff/vendors/${slice.sellerId}`}>
      {slice.sellerName}
    </Link>
  ) : (
    <span>{slice.sellerName}</span>
  );
}

export function OrderMarketplacePanel({ order, canFulfil, canCancel, canHoldPayouts, cancellationReason }: OrderMarketplacePanelProps) {
  const orderLine = `Order ${order.reference} · ${formatRwf(order.totalRwf)}`;
  const choicePending = order.shopperChoiceState === "PENDING";
  const commands = `/staff/orders/${order.id}/commands`;
  const shopNames = [...new Set(order.vendorSlices.filter((slice) => slice.sellerType === "THIRD_PARTY" && slice.state !== "CANCELLED_BEFORE_PICKUP").map((slice) => slice.sellerName))];
  const movable = splitCandidates(order);

  function sliceActions(slice: Slice) {
    const sliceLine = `${slice.sellerName} · shop order ${slice.reference} · ${formatRwf(slice.subtotalRwf)}`;
    const override = canFulfil && canOverridePickup(order, slice);
    const cancel = canCancel && canCancelSuspendedSlice(order, slice);
    // Items on hold because their shop stopped taking orders before the payment was confirmed.
    const held = isHeldForStoppedShop(slice);
    if (!override && !cancel) return null;
    return (
      <div className={local.actions}>
        {override ? (
          <ActionDialog
            alert
            triggerLabel="Confirm pickup override"
            triggerAriaLabel={`Confirm pickup override for ${slice.sellerName}, shop order ${slice.reference}`}
            title={`Confirm the pickup from ${slice.sellerName} without the code`}
            summary={[
              orderLine,
              sliceLine,
              "Use this only when the rider is at the shop counter with the sealed bag and the rider pickup code cannot be used, for example because the code is locked or the shop's phone is offline.",
              "The pickup is recorded under your name with your reason. This cannot be undone.",
            ]}
            endpoint={`/staff/orders/${order.id}/stops/override`}
            staticBody={{ vendorOrderId: slice.id, expectedOrderVersion: order.version }}
            fields={[reason(undefined, "Say why the code could not be used. Recorded in the order history.")]}
            confirmLabel="Confirm pickup"
            successMessage={`Pickup from ${slice.sellerName} confirmed.`}
          />
        ) : null}
        {cancel ? (
          <ActionDialog
            alert
            triggerLabel={held ? "Cancel held shop items" : "Cancel suspended shop items"}
            triggerAriaLabel={`${held ? "Cancel held shop items" : "Cancel suspended shop items"}: ${slice.sellerName}, shop order ${slice.reference}`}
            title={`Cancel ${slice.sellerName}'s items on this order`}
            summary={[
              orderLine,
              sliceLine,
              held
                ? `${slice.sellerName} stopped taking orders before this payment was confirmed, so its items were put on hold and should have been cancelled automatically. Cancelling them here lets the rest of the order go out. A refund of ${formatRwf(slice.subtotalRwf)} for these items opens for Finance.`
                : `${slice.sellerName} is suspended, so its items cannot be collected. Cancelling them lets the rest of the order go out. Where payment was collected, a refund of ${formatRwf(slice.subtotalRwf)} for these items opens for Finance.`,
              "If these were most of the order, the shopper is asked whether to receive the rest. This cannot be undone.",
            ]}
            warning={`The shop sees this reason. ${NO_IDENTIFIERS}`}
            endpoint={`/staff/orders/${order.id}/cancel-suspended-slice`}
            staticBody={{ vendorOrderId: slice.id, expectedVersion: order.version }}
            fields={[reason(undefined, `Shown to the shop and recorded in the order history. ${NO_IDENTIFIERS}`)]}
            confirmLabel="Cancel these items"
            successMessage={`${slice.sellerName}'s items cancelled.`}
          />
        ) : null}
      </div>
    );
  }

  function tripDialogs(trip: Trip) {
    const can = tripActions(order, trip);
    const tripLine = `Trip ${trip.sequence} of order ${order.reference}`;
    const carried = tripSlices(order, trip.id).map((slice) => slice.sellerName);
    const carrying = carried.length > 0 ? `Shops on this trip: ${names.format(carried)}.` : "This trip carries the items packed at BeautyBOX.";
    const body = { expectedVersion: order.version, fulfillmentId: trip.id };
    if (!canFulfil) return null;
    const any = can.assign || can.handOver || can.confirmDelivery || can.failedAttempt || can.hold || can.release;
    return (
      <>
        {any ? (
          <div className={local.actions}>
            {can.assign ? (
              <ActionDialog
                triggerLabel={trip.riderReference ? "Change rider" : "Assign rider"}
                triggerVariant={trip.riderReference ? "secondary" : "primary"}
                triggerAriaLabel={`${trip.riderReference ? "Change rider" : "Assign rider"} for trip ${trip.sequence}`}
                title={`Assign a rider to trip ${trip.sequence}`}
                summary={[orderLine, tripLine, carrying, "Hand this trip's bags only to this rider."]}
                endpoint={commands}
                staticBody={{ action: "ASSIGN_RIDER", ...body }}
                fields={[{ name: "riderReference", label: "Rider reference", defaultValue: trip.riderReference ?? "", help: "Courier booking or rider name/ID." }, reason("Rider booked")]}
                confirmLabel="Assign rider"
                successMessage={`Rider assigned to trip ${trip.sequence}.`}
              />
            ) : null}
            {can.handOver ? (
              <ActionDialog
                triggerLabel="Record handover"
                triggerVariant="primary"
                triggerAriaLabel={`Record handover for trip ${trip.sequence}`}
                title={`Record the handover of trip ${trip.sequence}`}
                summary={[orderLine, tripLine, carrying, `This trip's goods leave with the rider now and cannot be cancelled from this screen afterwards. Rider: ${trip.riderReference}.`]}
                warning={cancellationReason ? `The customer asked to cancel: "${cancellationReason}". Handing over declines that request.` : undefined}
                endpoint={commands}
                staticBody={{ action: "HAND_OVER", ...body }}
                fields={[{ name: "riderReference", label: "Rider collecting the bags", defaultValue: trip.riderReference ?? "" }, when, reason("Collected by rider")]}
                confirmLabel="Confirm handover"
                successMessage={`Trip ${trip.sequence} handed over.`}
              />
            ) : null}
            {can.confirmDelivery ? (
              <ActionDialog
                triggerLabel="Confirm delivery"
                triggerVariant="primary"
                triggerAriaLabel={`Confirm delivery of trip ${trip.sequence}`}
                title={`Confirm the delivery of trip ${trip.sequence}`}
                summary={[orderLine, tripLine, carrying, "Record how delivery was confirmed. Each shop on this trip starts earning from this moment."]}
                endpoint={commands}
                staticBody={{ action: "CONFIRM_DELIVERY", ...body }}
                fields={[when, { name: "confirmationReference", label: "Confirmation", help: "For example: recipient signature, call with recipient.", optional: true }, reason("Delivered")]}
                confirmLabel="Confirm delivery"
                successMessage={`Trip ${trip.sequence} delivered.`}
              />
            ) : null}
            {can.failedAttempt ? (
              <ActionDialog
                triggerLabel="Record failed attempt"
                triggerAriaLabel={`Record failed attempt for trip ${trip.sequence}`}
                title={`Record a failed delivery attempt for trip ${trip.sequence}`}
                summary={[orderLine, tripLine, "The customer is told we need to contact them. Record who has the goods now."]}
                endpoint={commands}
                staticBody={{ action: "RECORD_FAILED_ATTEMPT", ...body }}
                fields={[
                  when,
                  { name: "custody", label: "Goods are now with", kind: "select", options: [{ value: "RIDER", label: "The rider" }, { value: "BEAUTYBOX", label: "Back at BeautyBOX" }, { value: "RECIPIENT", label: "The recipient" }] },
                  reason(),
                ]}
                confirmLabel="Record attempt"
                successMessage={`Failed attempt recorded for trip ${trip.sequence}.`}
              />
            ) : null}
            {can.hold ? (
              <ActionDialog
                triggerLabel="Hold trip at hub"
                triggerAriaLabel={`Hold trip at hub: trip ${trip.sequence}`}
                title={`Hold trip ${trip.sequence} at the hub`}
                summary={[orderLine, tripLine, "The bag waits at BeautyBOX and goes out first. The rider brief says so."]}
                endpoint={`/staff/orders/${order.id}/held-at-hub`}
                staticBody={{ fulfillmentId: trip.id, held: true }}
                fields={[reason()]}
                confirmLabel="Hold at hub"
                successMessage={`Trip ${trip.sequence} is held at the hub.`}
              />
            ) : null}
            {can.release ? (
              <ActionDialog
                triggerLabel="Release hub hold"
                triggerAriaLabel={`Release hub hold on trip ${trip.sequence}`}
                title={`Release the hub hold on trip ${trip.sequence}`}
                summary={[orderLine, tripLine, "The trip is no longer marked as waiting at BeautyBOX."]}
                endpoint={`/staff/orders/${order.id}/held-at-hub`}
                staticBody={{ fulfillmentId: trip.id, held: false }}
                fields={[reason()]}
                confirmLabel="Release hold"
                successMessage={`Hub hold on trip ${trip.sequence} released.`}
              />
            ) : null}
          </div>
        ) : null}
        {can.handOverBlocked ? <p className={local.hint}>{can.handOverBlocked}</p> : null}
      </>
    );
  }

  return (
    <section className={styles.stack} aria-labelledby="marketplace-title">
      <h2 id="marketplace-title" className="section-title">
        Marketplace shops &amp; rider trips
      </h2>

      {choicePending ? (
        <Notice tone="warning" title="Waiting for the shopper's choice">
          <p>
            Part of this order was cancelled, and the shopper has been asked whether to receive the rest or cancel it
            {order.shopperChoiceDeadlineAt ? `, until ${formatKigaliDateTime(order.shopperChoiceDeadlineAt)}` : ""}. Nothing is collected or handed over until they answer.
          </p>
        </Notice>
      ) : null}
      {order.complaintPayoutHoldActive ? (
        <Notice tone="warning" title="Seller payouts are paused for a complaint on this order">
          <p>No shop on this order is paid until the hold is released.</p>
        </Notice>
      ) : null}

      <h3 className={local.subTitle} id="marketplace-shops-title">
        Shops on this order
      </h3>
      <ul className={local.cards} aria-labelledby="marketplace-shops-title">
        {order.vendorSlices.map((slice) => (
          <li key={slice.id}>
            <p className={local.cardTitle}>
              <ShopName slice={slice} />
            </p>
            <SliceStatus slice={slice} />
            <dl className={local.cardFacts}>
              <div>
                <dt>Shop order</dt>
                <dd className={local.reference}>{slice.reference}</dd>
              </div>
              <div>
                <dt>Items</dt>
                <dd className={local.money}>{formatRwf(slice.subtotalRwf)}</dd>
              </div>
              <div>
                <dt>Shop must accept by</dt>
                <dd>{acceptBy(slice)}</dd>
              </div>
              <div>
                <dt>Rider pickup</dt>
                <dd>
                  <SlicePickup slice={slice} />
                </dd>
              </div>
              <div>
                <dt>Pickup code attempts</dt>
                <dd>
                  <SliceAttempts slice={slice} />
                </dd>
              </div>
            </dl>
            {sliceActions(slice)}
          </li>
        ))}
      </ul>
      <div className={`${styles.tableRegion} ${local.tableOnly}`} role="region" aria-labelledby="marketplace-shops-title" tabIndex={0}>
        <table className={styles.table}>
          <thead>
            <tr>
              <th scope="col">Shop order</th>
              <th scope="col">Shop</th>
              <th scope="col">Status</th>
              <th scope="col" className={styles.num}>
                Items
              </th>
              <th scope="col">Shop must accept by</th>
              <th scope="col">Rider pickup</th>
              <th scope="col">Pickup code attempts</th>
              <th scope="col">
                <span className="visually-hidden">Actions</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {order.vendorSlices.map((slice) => (
              <tr key={slice.id}>
                <td className={local.reference}>{slice.reference}</td>
                <td>
                  <ShopName slice={slice} />
                </td>
                <td>
                  <SliceStatus slice={slice} />
                </td>
                <td className={styles.num}>{formatRwf(slice.subtotalRwf)}</td>
                <td>{acceptBy(slice)}</td>
                <td>
                  <SlicePickup slice={slice} />
                </td>
                <td>
                  <SliceAttempts slice={slice} />
                </td>
                <td>{sliceActions(slice)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <h3 className={local.subTitle} id="marketplace-trips-title">
        Rider trips
      </h3>
      {order.fulfillments.length === 0 ? (
        <p className="muted">No rider trip is planned yet. Trips appear once the order is paid.</p>
      ) : (
        <ol className={local.trips} aria-labelledby="marketplace-trips-title">
          {order.fulfillments.map((trip) => {
            const carried = tripSlices(order, trip.id);
            return (
              <li key={trip.id} className={local.trip}>
                <div className={local.tripHead}>
                  <h4 className={local.subTitle}>Trip {trip.sequence}</h4>
                  <StatusPill tone={TRIP_STATE_TONE[trip.state] ?? "plain"}>{TRIP_STATE_LABEL[trip.state] ?? trip.state}</StatusPill>
                  {trip.heldAtHub ? <StatusPill tone="warn">Held at hub</StatusPill> : null}
                </div>
                <dl className={local.tripFacts}>
                  <div>
                    <dt>Rider</dt>
                    <dd>{trip.riderReference ?? "Not assigned"}</dd>
                  </div>
                  <div>
                    <dt>Shops to collect from</dt>
                    <dd>{carried.length > 0 ? names.format(carried.map((slice) => slice.sellerName)) : "None planned on this trip"}</dd>
                  </div>
                  {trip.splitReason ? (
                    <div>
                      <dt>Why it was split off</dt>
                      <dd>{trip.splitReason}</dd>
                    </div>
                  ) : null}
                  <div>
                    <dt>Left with the rider</dt>
                    <dd>{time(trip.collectedAt)}</dd>
                  </div>
                  <div>
                    <dt>Delivered</dt>
                    <dd>{time(trip.deliveredAt)}</dd>
                  </div>
                </dl>
                {tripDialogs(trip)}
              </li>
            );
          })}
        </ol>
      )}

      {(canFulfil && canOfferSplit(order)) || (canHoldPayouts && order.hasThirdParty) ? (
        <div className={local.actions}>
          {canFulfil && canOfferSplit(order) ? (
            <ActionDialog
              alert
              triggerLabel="Split into separate trip"
              title="Split shops into a separate rider trip"
              summary={[orderLine, "The shops you choose move to a new rider trip. Each trip must keep at least one shop, and a shop the rider has already collected from cannot move."]}
              endpoint={`/staff/orders/${order.id}/split`}
              staticBody={{ expectedOrderVersion: order.version }}
              fields={[
                {
                  name: "vendorOrderIds",
                  label: "Shops to move to the new trip",
                  kind: "checks",
                  options: movable.map((slice) => ({ value: slice.id, label: `${slice.sellerName} · ${slice.reference} · now on trip ${slice.stop!.fulfillmentSequence}` })),
                },
                reason(undefined, "Say why these shops need their own trip. Recorded in the order history."),
              ]}
              checkBody={(body): Record<string, string> => {
                const problem = splitSelectionError(order, body.vendorOrderIds as string[]);
                return problem ? { vendorOrderIds: problem } : {};
              }}
              review={(body) => [splitConfirmation(order, body.vendorOrderIds as string[])]}
              confirmLabel="Split into separate trip"
              successMessage={`Order ${order.reference} split into a separate trip.`}
            />
          ) : null}
          {canHoldPayouts && order.hasThirdParty ? (
            order.complaintPayoutHoldActive ? (
              <ActionDialog
                triggerLabel="Release complaint hold"
                title="Release the complaint hold on seller payouts"
                summary={[
                  orderLine,
                  `Use this once the complaint is settled. Payouts to ${shopNames.length > 0 ? names.format(shopNames) : "the shops on this order"} can go out again, unless a shop is on hold for another reason.`,
                ]}
                endpoint={`/staff/orders/${order.id}/complaint-hold`}
                staticBody={{ paused: false }}
                fields={[reason(undefined, "Say how the complaint was settled. Recorded in the order history.")]}
                confirmLabel="Release hold"
                successMessage="Complaint hold released."
              />
            ) : (
              <ActionDialog
                triggerLabel="Pause seller payouts (complaint)"
                title="Pause seller payouts while a complaint is open"
                summary={[
                  orderLine,
                  `No payout goes to ${shopNames.length > 0 ? names.format(shopNames) : "the shops on this order"} until you release this hold. Use it when a shopper has complained about this order.`,
                ]}
                endpoint={`/staff/orders/${order.id}/complaint-hold`}
                staticBody={{ paused: true }}
                fields={[reason(undefined, "Say what the complaint is about. Recorded in the order history.")]}
                confirmLabel="Pause payouts"
                successMessage="Seller payouts paused for this order."
              />
            )
          ) : null}
        </div>
      ) : null}

      {showsDispatchBrief(order, canFulfil) ? (
        // A new order version remounts the brief, so codes loaded before a change are dropped.
        <DispatchBriefPanel key={order.version} orderId={order.id} orderReference={order.reference} choicePending={choicePending} />
      ) : null}
    </section>
  );
}
