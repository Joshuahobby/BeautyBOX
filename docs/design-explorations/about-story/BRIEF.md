# About page as a scroll story: brief

**Self-authored under explicit creative delegation.** On 12 December 2026 the founder asked for the scroll-craft skill to be installed and used to upgrade the website. Their standing instruction is to choose the professional, easy-to-use option and not to be offered a menu. Nobody was interviewed. Every answer below is an authored decision, based on the shop's own content, catalogue and delivery code.

## Where the skill applies

- **The homepage stays a shop.** It is a working surface: shelf filters, gift builder, offers and cart. Scroll-craft's rules say working surfaces do not get an invented cinematic hero, and the homepage gained scroll motion in PR #83 the day before. It is not changed here.
- **The About page becomes the story.** Until now it was a column of text that read like a policy document, which is exactly the problem the skill exists to solve.

## The eight topics

1. **Vibe:** warm, assured, local, unfussy. References: a Kigali vanity table in morning light; a glossy magazine's beauty pages; a corner shop that knows its customers.
2. **Journey:** who we are and where we are. Then what is on the shelves, and how ordering works. Then exactly what delivery costs from our shop. Then the promises around payment and help. Last, the shop itself.
3. **Energy:** a calm open, a lighter middle, one intense held moment for delivery, then a quiet close.
4. **Feeling and the one moment:** see the feeling curve and the peak below.
5. **One thing no other site does:** the delivery prices spread out from the shop in rings, and you can drag yourself onto them to see what you would pay.
6. **Range:** editorial, close to premium-minimal but warm. The palette and type are the shop's own: plum, coral, cream and gold, with Bodoni Moda and DM Sans.
7. **One world or distinct scenes:** distinct chapters, with hard changes of ground. Nothing is continuous.
8. **Assets:** the shop's existing product and portrait photography in `public/images/marketplace`. Nothing is generated and nothing is spent. None of the photos has transparency, so the hero is layered with framed prints rather than cutouts (see the hero below).

## Hard constraints

- Real facts only. The address, delivery bands and fees, payment networks, return window and support details come from `src/content` and `src/modules/delivery/bands.ts`. There are no statistics, testimonials or counts.
- The page sits inside the shop's header and footer. Its `h1` stays "About BeautyBOX", which the storefront browser tests check.
- No pinned or moving essential copy under reduced motion. Every chapter must read fully with motion off.

## Grammar

**Chaptered editorial**, adapted to a page inside the shop's own header and footer:

- The site header is the chrome. A chapter mark beside each heading does the folio's job.
- Chapters change ground with hard cuts: cream for the title, white for the shelves, cream for ordering, plum for delivery, white for the promises and cream for the close.
- Media sits in its own column with a caption, never under body copy.
- One deliberate departure: the hero is a layered composition of prints, not a type-only title page. The skill's standing preference makes a layered hero the baseline. The shop's brand is its photography, so a title page with no media would undersell it.

**Why the other grammars lost:**

- Filmic one-shot needs footage the shop does not have.
- Live surface would fake a product UI.
- Continuous world has no geography to travel through.
- Typographic poster would discard the photography.
- Gallery fits the range chapter but not a page that has to explain ordering and delivery.
- Split stage has no two-sided argument here.
- Rhythmic cutlist is the wrong energy for a calm local shop.

## Signature move: the delivery rings

Rings spread out from a dot labelled with the shop's address as the visitor scrolls. There is one ring per real distance band, and each one lands with its fee. Then a distance control lets the visitor put themselves on the rings: drag to their distance, and the matching ring lights up while the fee and band are read out. The control works by keyboard and touch. It is computed from `DELIVERY_BANDS`, the same table checkout uses, so the page cannot disagree with the price at checkout.

**Tell-someone sentence:** "It's the site where the delivery prices ripple out from the shop and you drag yourself onto the map to see what you'd pay."

## Journey, feeling curve and peak

| Chapter        | Beat        | Feeling                         | What on screen causes it                                                                                                                                                     |
| -------------- | ----------- | ------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Title          | Recognition | Warmth                          | Prints of real products and faces, spread at three depths, slide apart as you scroll. The headline sits between them.                                                        |
| On our shelves | Range       | Curiosity                       | A rail of departments travels sideways as you scroll down. Each has a photo and a fact label taken from the catalogue.                                                       |
| Ordering       | Substance   | Ease                            | Three short steps on a plain cream ground, each word wiped in by the scroll: fill your basket, check out as a guest, approve on your phone.                                  |
| Delivery       | **Peak**    | Certainty, then a small delight | The ground cuts to plum. The rings spread from the shop and the fees land. Then the visitor drags onto their own ring. This chapter has the longest scroll span on the page. |
| Promises       | Trust       | Reassurance                     | The payment, PIN, private order page and returns facts, set as a compact two-column ledger.                                                                                  |
| The shop       | Commitment  | Resolve                         | Cream ground, the address and one line of running text inviting the visitor into the shop. It holds still.                                                                   |

- **The peak:** "the prices rippled out from the shop, and I slid myself onto the ring and it told me 2,500."
- **Authored silence:** after the cut from the cream Ordering ground to the plum Delivery ground, the first sixth of the pinned span (about a third of a screen on a laptop) shows the copy and the distance control but no rings yet. That pause is deliberate.

## Score

| Chapter        | Device                                                          | Why this one                                          |
| -------------- | --------------------------------------------------------------- | ----------------------------------------------------- |
| Title          | `parallax` (layered prints) plus pointer depth on fine pointers | Depth from overlapping prints at different rates      |
| On our shelves | `pan`                                                           | Sideways travel reads as options                      |
| Ordering       | `reveal`                                                        | Each step is a change of state                        |
| Delivery       | `pin` plus the bespoke rings                                    | It holds while the rings advance: the one held moment |
| Promises       | `flow`                                                          | Administrative facts should be compressed             |
| The shop       | Held close                                                      | The page arrives somewhere and stops                  |

That is five device families, with no family twice in a row.

## Implementation note

The skill ships a vanilla engine, `scrollcraft.js`, that drives `data-sc-*` markup from a page script. This site is a Next.js app with client-side navigation, where a global script started on page load would not start again after a client route change, and React owns the DOM. So the choreography is written as page-local React with one small shared scroll-progress utility, which the approved-collection reference allows. The engine itself is not copied into the app.

## Feel check (12 December 2026)

Done from contact sheets and full-size frames at 1440 × 900, 390 × 844 and 1440 × 900 with reduced motion, after scrolling the page without the brief open.

| Chapter        | Intended           | Felt                                   | Change made                                                                                                                                          |
| -------------- | ------------------ | -------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| Title          | Warmth             | Warmth                                 | None                                                                                                                                                 |
| On our shelves | Curiosity          | Curiosity                              | None                                                                                                                                                 |
| Ordering       | Ease               | Ease                                   | None                                                                                                                                                 |
| Delivery       | Certainty, delight | Certainty, but cluttered at the centre | Labels given a plum halo; fees moved to each band's outer edge; on phones the fees and the 2, 4 and 6 km labels are left to the readout and the list |
| Promises       | Reassurance        | Reassurance                            | None                                                                                                                                                 |
| The shop       | Resolve            | Quiet, holds                           | None                                                                                                                                                 |

- The peak is the largest visual change on the page and holds the most scroll room (280 % of the screen height on wide screens).
- The last screen stands still with content on it before the footer begins.

## Fingerprint

There is one row in the user-level registry, and it is the first, so the gate had no earlier row to clear.

| Grammar                            | Nav                          | Hero                                              | Act sequence                                                                                             | Close                                              | Signature move                      |
| ---------------------------------- | ---------------------------- | ------------------------------------------------- | -------------------------------------------------------------------------------------------------------- | -------------------------------------------------- | ----------------------------------- |
| Chaptered editorial, layered title | The shop's own sticky header | Layered prints at three depths, with pointer lean | parallax, pan (pinned), reveal, pin (peak), flow, held close. Six chapters, about 9 screens at 1440 × 900. | A colophon with the address and running-text links | Delivery rings with a draggable pin |
