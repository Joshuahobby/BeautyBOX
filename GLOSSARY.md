# BeautyBOX glossary

Use these terms from the [Phase 2 design](docs/superpowers/specs/2026-12-14-phase2-marketplace-design.md#2-canonical-domain-glossary) across code, tests and shopper copy.

| Canonical Term | Exact Business Meaning (*Avoided Synonyms*) |
| --- | --- |
| **Seller** | Any legal selling entity on BeautyBOX: `FIRST_PARTY` (BeautyBOX Official, Seller #1 at Silverback Mall) or `THIRD_PARTY` (external Kigali business or individual seller). |
| **Vendor** | Strictly a `THIRD_PARTY` **Seller** (`status`: `DRAFT` → `PENDING_APPROVAL` → `APPROVED` / `REJECTED` / `SUSPENDED` / `CLOSED`) owning one active `DispatchLocation`, catalogue, `VendorOrder`s, and payout ledger. *Avoid:* merchant, partner, 3P supplier. |
| **Shop** | The customer-facing storefront (`/shops/[slug]`) of an active, approved **Seller**. |
| **Supplier** | Strictly a Phase 1 wholesale/consignment provider supplying `FIRST_PARTY` BeautyBOX Official stock (`commerce.suppliers` / `SupplierObligation`). Never merged with **Vendor**. |
| **Customer Order (`Order`)** | Unified shopper order (`BB-XXXX-XXXX`), holding one checkout, one pawaPay collection, one consolidated delivery quote, and unified shopper tracking. |
| **Vendor Order (`VendorOrder`)** | Per-seller fulfillment and financial slice (`BB-XXXX-XXXX-R{rev}-{sliceIndex}`) created for **both** `FIRST_PARTY` (managed seamlessly inside `/staff/orders`) and `THIRD_PARTY` sellers. |
| **Consolidated Fulfillment & Fulfillment Stop** | One rider trip (`Fulfillment`, `sequence = 1` default single BeautyBOX bag; `sequence = 2+` only on audited Ops `SPLIT_OVERRIDE`) consisting of one `FulfillmentStop` per active `VendorOrder`. |
| **Rider Pickup Code** | Per-stop 4-digit custody code carried by the BeautyBOX rider (from Ops's WhatsApp dispatch brief) and entered by the **Vendor** into `/vendor/orders/[id]` at physical counter handover. |
| **Undelivered Parcel Return** | Pre-delivery failure (`DeliveryState.RETURNED`) where custody returns to the BeautyBOX hub: zero 3P vendor earnings are credited, and 3P shelf stock is **never** auto-restocked until physically returned to the vendor. |
| **Customer Return (`ReturnRecord`)** | Post-delivery accepted return (7-day policy) recorded via `ReturnRecord` + `ReturnLine`: opens a `RETURN` `RefundObligation`, posts a bounded vendor `Return Adjustment`, and records explicit physical-return restock or write-off disposition. |
| **Refund Obligation & Refund Allocation** | Immutable record of money owed to a shopper (`RefundObligation`), satisfied and proven strictly by `RefundAllocation` join rows linked to settled `Refund` payments. |
| **Vendor Ledger Entry (`VendorLedgerEntry`)** | Append-only signed RWF earning or adjustment on **3P Vendors only** (never created for `FIRST_PARTY` Seller #1), maturing after the post-delivery hold. |
| **Vendor Payout (`VendorPayout`)** | Disbursed settlement batch paying matured 3P vendor earnings through a pluggable payout method. |
| **Customer Profile (`CustomerProfile`)** | Optional shopper account (`authUserId`) holding saved Kigali delivery pins, Favorites, and self-service deletion status while preserving guest checkout (`DR-090`). |
| **Product Review & Shop Review** | Verified-delivery feedback separated into `ProductReview` (1 per delivered order item) and `VendorShopReview` (1 per delivered vendor slice). |
