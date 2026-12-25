import type { OrderReturnsView } from "@/modules/returns/read";
import { RecordReturnDialog } from "./RecordReturnDialog";
import { recordGroups } from "./return-requests";

/**
 * The dialog that records every return, filled from one open request (Phase 2 M4b, DR-203): once, or once for the
 * BeautyBOX items and once for the shop items. Nothing for someone who may not record it, or when nothing is left.
 */
export function RecordRequestedReturn({ order, returns, request }: {
  order: { id: string; reference: string };
  returns: Pick<OrderReturnsView, "lines" | "deliveryRwf" | "effectiveDeliveryRwf" | "withinWindow">;
  request: OrderReturnsView["openRequests"][number];
}) {
  if (!request.canRecord) return null;
  return recordGroups(request.lines).map(({ label, lineIds }) => {
    const lines = request.lines.filter((line) => lineIds.includes(line.orderLineId)).map((line) => ({
      ...line,
      quantity: returns.lines.find((l) => l.orderLineId === line.orderLineId)!.quantity,
      returnedQuantity: returns.lines.find((l) => l.orderLineId === line.orderLineId)!.returnedQuantity,
      returnableQuantity: line.quantity,
    }));
    return (
      <RecordReturnDialog
        // A new dialog when what is left of the request changes: it starts from these numbers.
        key={[label, request.maxCollectionFeeRwf, ...lines.map((line) => line.returnableQuantity)].join(":")}
        orderId={order.id}
        orderReference={order.reference}
        lines={lines}
        deliveryRwf={returns.deliveryRwf}
        defaultCollectionFeeRwf={returns.effectiveDeliveryRwf}
        withinWindow={returns.withinWindow}
        request={{ id: request.id, reason: request.reason, sealed: request.sealed, maxCollectionFeeRwf: request.maxCollectionFeeRwf, triggerLabel: label }}
      />
    );
  });
}
