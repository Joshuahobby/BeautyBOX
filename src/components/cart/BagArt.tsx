import { BAG_ASSETS } from "@/design/bag/geometry";
import styles from "./BagArt.module.css";

const SIZES = { large: 120, small: 28 } as const;

/**
 * The open BeautyBOX bag as a still picture: the two layers of the add-to-cart bag
 * (DR-209), stacked. Decorative, so it has no name. The files are the ones the bag drop
 * already fetches, so this costs no new bytes. Plain images with a size (DR-039).
 */
export function BagArt({ size = "large" }: { size?: keyof typeof SIZES }) {
  const px = SIZES[size];
  return (
    <span className={styles.art + " " + styles[size]} aria-hidden="true">
      <img
        className={styles.layer}
        src={BAG_ASSETS.back.src}
        width={px}
        height={px}
        alt=""
        loading="lazy"
        decoding="async"
        draggable={false}
      />
      <img
        className={styles.layer}
        src={BAG_ASSETS.front.src}
        width={px}
        height={px}
        alt=""
        loading="lazy"
        decoding="async"
        draggable={false}
      />
    </span>
  );
}
