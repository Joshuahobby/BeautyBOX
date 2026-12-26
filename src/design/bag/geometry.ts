import bagBack from "./bag-back.webp";
import bagFront from "./bag-front.webp";

export type BagLayerImage = {
  readonly src: string;
  readonly width: number;
  readonly height: number;
};

/**
 * Pixel-aligned 640x640 studio-rendered 2-layer Deep Plum BeautyBOX shopping bag.
 * `back` holds the floor shadow, rear coral handle, and cream interior lining.
 * `front` holds the matte deep plum body, left gusset, reversed BeautyBOX lockup,
 * eyelets, and front coral handle.
 */
export const BAG_ASSETS = {
  back: bagBack as BagLayerImage,
  front: bagFront as BagLayerImage,
  width: 640,
  height: 640,
  /** Horizontal center of the bag mouth opening as a ratio of canvas width. */
  mouthCenterXRatio: 0.545,
  /** Vertical top lip center of the bag mouth opening as a ratio of canvas height. */
  mouthTopYRatio: 0.352,
  /** Vertical interior floor depth as a ratio of canvas height. */
  interiorBottomYRatio: 0.84,
  /**
   * Static CSS clip-path keeping flying cards unclipped above the bag and strictly
   * inside the interior walls once they slip behind `bag-front.webp`.
   * Kept in sync with `BagDropOverlay.module.css` (DR-039 strict CSP: no inline style props).
   */
  clipPolygon:
    "polygon(-100vw -100vh, 100vw -100vh, 100vw 33%, 81.5% 33%, 81.5% 83%, 28% 87%, 27.5% 37.5%, -100vw 37.5%)",
} as const;
