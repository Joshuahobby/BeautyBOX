import styles from "./BagIcon.module.css";

/**
 * The small twin of the photographic BeautyBOX bag (src/design/bag): a boutique tote that
 * is wider than tall, with one rope handle arc. Drawn on a 24 x 24 grid.
 */
export const BAG_GLYPH = {
  viewBox: "0 0 24 24",
  body: { x: 2.9, y: 9.4, width: 18.2, height: 11.7 },
  bodyPath: "M2.9 9.4h18.2v10.7a1 1 0 0 1-1 1H3.9a1 1 0 0 1-1-1z",
  /** The rope handle. On the outline it stops at the top edge of the bag. */
  handle: "M8 9.4V6.8a4 4 0 0 1 8 0v2.6",
  /** On the filled bag the rope runs down the front to its eyelets, as in the photo. */
  handleOnFront: "M8 12.4V6.8a4 4 0 0 1 8 0v5.6",
  handleTop: 2.8,
  handleWidth: 8,
} as const;

/**
 * The cart icon. An empty cart is an outline; a cart with items is filled cream with a
 * coral handle, so the big bag visibly becomes this one when it arrives. Decorative: the
 * control around it carries the name. Presentation attributes and classes only (DR-039).
 */
export function BagIcon({ filled, size = 22 }: { filled: boolean; size?: number }) {
  return (
    <svg
      className={styles.icon + (filled ? " " + styles.filled : "")}
      data-bag-icon={filled ? "filled" : "outline"}
      width={size}
      height={size}
      viewBox={BAG_GLYPH.viewBox}
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      <path className={styles.body} d={BAG_GLYPH.bodyPath} />
      <path
        className={styles.handle}
        d={filled ? BAG_GLYPH.handleOnFront : BAG_GLYPH.handle}
      />
    </svg>
  );
}
