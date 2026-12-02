import styles from "./Layout.module.css";

/** The supplied modular B icon with the founder's spelling "BeautyBOX" (DR-068), set as in
 * the marketplace design (DR-070): Inter 700 text, "BOX" in coral. The icon paths are copied
 * unchanged from src/design/brand/BeautyBox_Platform_Hub_Icon.svg. */
export function Wordmark({ reversed = false, width, height }: { reversed?: boolean; width?: number; height?: number }) {
  const w = width ?? (reversed ? 33 : 35);
  const h = height ?? (reversed ? 34 : 36);
  return (
    <>
      <svg
        aria-hidden="true"
        className={styles.logoIcon}
        viewBox="20 18 140 144"
        width={w}
        height={h}
      >
        <path
          d="M20 18h55v63H20zM20 99h55v63H20z"
          fill={reversed ? "#F7F2EC" : "#221720"}
        />
        <path
          d="M75 18h27c35 0 58 18 58 44 0 12-5 23-15 31-10-8-23-12-43-12H75V18zM75 99h27c20 0 33-4 43-12 10 8 15 19 15 31 0 26-23 44-58 44H75V99z"
          fill="#E2614e"
        />
        <rect
          x="66"
          y="72"
          width="36"
          height="36"
          rx="8"
          fill={reversed ? "#3D0F25" : "#F7F2EC"}
        />
      </svg>
      <span
        className={reversed ? styles.footWord : styles.word}
        aria-hidden="true"
      >
        Beauty<span>BOX</span>
      </span>
    </>
  );
}
