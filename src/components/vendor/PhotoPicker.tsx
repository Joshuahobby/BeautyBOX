"use client";

import { useEffect, useRef, useState, type Dispatch, type SetStateAction } from "react";
import { ArrowLeft, ArrowRight, Camera, ImageIcon, Images } from "lucide-react";
import { Button } from "@/components/ui/Button";
import { ApiError } from "@/lib/api-client";
import { prepareUploadFiles, UploadFileError } from "@/lib/image-resize";
import { MAX_PRODUCT_PHOTOS, PRODUCT_PHOTO_MAX_EDGE } from "@/lib/vendor-product-form";
import { uploadProductPhoto } from "@/lib/vendor-upload";
import styles from "./Vendor.module.css";

// The composer's photos (spec 3.2 and 7.1). Each photo is scaled down and uploaded on its own, one
// after another, and becomes part of the draft as soon as it is kept, so a phone that drops the
// page loses at most the photo in progress. Every photo says where it is (role="status") and can be
// cancelled or tried again; single-tap buttons reorder them (WCAG 2.5.7, no dragging needed).

export type PhotoState = "waiting" | "preparing" | "uploading" | "done" | "failed";
export type PhotoItem = { key: string; state: PhotoState; uploadId?: string; url?: string; error?: string };

/** The kept photos, cover first: what the draft and the product use. */
export const keptPhotoIds = (photos: readonly PhotoItem[]) => photos.flatMap((photo) => (photo.state === "done" && photo.uploadId ? [photo.uploadId] : []));

const FAILED = "This photo could not be uploaded. Check your connection and try again.";

function statusText(photo: PhotoItem, position: number): string {
  switch (photo.state) {
    case "waiting":
      return `Photo ${position} is waiting to upload`;
    case "preparing":
      return `Preparing photo ${position}`;
    case "uploading":
      return `Uploading photo ${position}`;
    case "done":
      return `Photo ${position} uploaded`;
    case "failed":
      return `Photo ${position} not uploaded. ${photo.error ?? FAILED}`;
  }
}

function move<T>(list: readonly T[], from: number, to: number): T[] {
  const next = [...list];
  const [item] = next.splice(from, 1);
  next.splice(to, 0, item!);
  return next;
}

export function PhotoPicker({
  photos,
  setPhotos,
  expectedSellerId,
  disabled,
  error,
}: {
  photos: PhotoItem[];
  setPhotos: Dispatch<SetStateAction<PhotoItem[]>>;
  expectedSellerId: string;
  disabled?: boolean;
  error?: string;
}) {
  const camera = useRef<HTMLInputElement>(null);
  const gallery = useRef<HTMLInputElement>(null);
  const files = useRef(new Map<string, File>());
  const controllers = useRef(new Map<string, AbortController>());
  const busy = useRef(false);
  const [notice, setNotice] = useState("");
  const room = MAX_PRODUCT_PHOTOS - photos.length;

  const update = (key: string, change: Partial<PhotoItem>) =>
    setPhotos((current) => current.map((photo) => (photo.key === key ? { ...photo, ...change } : photo)));
  const drop = (key: string) => {
    files.current.delete(key);
    controllers.current.get(key)?.abort();
    controllers.current.delete(key);
    setPhotos((current) => current.filter((photo) => photo.key !== key));
  };

  async function upload(key: string) {
    const file = files.current.get(key);
    if (!file) {
      update(key, { state: "failed", error: "Choose this photo again." });
      return;
    }
    const controller = new AbortController();
    controllers.current.set(key, controller);
    busy.current = true;
    try {
      update(key, { state: "preparing", error: undefined });
      const [prepared] = await prepareUploadFiles([file], undefined, { allowPdf: false, maxEdge: PRODUCT_PHOTO_MAX_EDGE });
      if (controller.signal.aborted) return;
      update(key, { state: "uploading" });
      const result = await uploadProductPhoto(prepared!, expectedSellerId, controller.signal);
      if (controller.signal.aborted) return;
      if (result.rejectReason || !result.url) {
        update(key, { state: "failed", error: result.rejectReason ?? FAILED });
        return;
      }
      files.current.delete(key);
      update(key, { state: "done", uploadId: result.uploadId, url: result.url });
    } catch (caught) {
      if (controller.signal.aborted) return;
      const message = caught instanceof UploadFileError || caught instanceof ApiError ? caught.message : FAILED;
      update(key, { state: "failed", error: message });
    } finally {
      controllers.current.delete(key);
      busy.current = false;
      // The next waiting photo starts from the effect below, once this one's state is in.
      setPhotos((current) => [...current]);
    }
  }

  // Strictly one photo at a time: decoding several large pictures together runs a low-memory phone out of memory.
  useEffect(() => {
    if (busy.current || photos.some((photo) => photo.state === "preparing" || photo.state === "uploading")) return;
    const next = photos.find((photo) => photo.state === "waiting");
    if (next) void upload(next.key);
    // upload() reads only refs and stable setters.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [photos]);

  // Leaving the page stops what is still being sent.
  useEffect(() => {
    const running = controllers.current;
    return () => running.forEach((controller) => controller.abort());
  }, []);

  function add(list: FileList | null) {
    const chosen = Array.from(list ?? []);
    if (!chosen.length) return;
    const accepted = chosen.slice(0, Math.max(0, room));
    setNotice(chosen.length > accepted.length ? `You can add up to ${MAX_PRODUCT_PHOTOS} photos. ${chosen.length - accepted.length} not added.` : "");
    const items = accepted.map((file): PhotoItem => {
      const key = crypto.randomUUID();
      files.current.set(key, file);
      return { key, state: "waiting" };
    });
    setPhotos((current) => [...current, ...items]);
  }

  return (
    <div className={styles.stack}>
      <p className={styles.lead}>
        Add up to {MAX_PRODUCT_PHOTOS} photos. The first photo is the cover. Include one clear photo of the label showing the ingredients, expiry date and batch number.
      </p>
      <div className={styles.actions}>
        <Button variant="secondary" onClick={() => camera.current?.click()} disabled={disabled || room <= 0}>
          <Camera size={18} aria-hidden="true" /> Take photo
        </Button>
        <Button variant="secondary" onClick={() => gallery.current?.click()} disabled={disabled || room <= 0}>
          <Images size={18} aria-hidden="true" /> Choose from phone
        </Button>
      </div>
      {/* Two inputs, never one with a forced camera: "Choose from phone" reaches the gallery and downloads (spec 3.2). */}
      <input
        ref={camera}
        type="file"
        accept="image/*"
        capture="environment"
        hidden
        tabIndex={-1}
        onChange={(event) => {
          add(event.target.files);
          event.target.value = "";
        }}
      />
      <input
        ref={gallery}
        type="file"
        accept="image/*"
        multiple
        hidden
        tabIndex={-1}
        onChange={(event) => {
          add(event.target.files);
          event.target.value = "";
        }}
      />
      <p className={`label-text ${styles.progressText}`}>
        {photos.length} of {MAX_PRODUCT_PHOTOS} photos
      </p>
      {notice ? (
        <p className="label-text" role="status">
          {notice}
        </p>
      ) : null}
      {error ? (
        <p id="product-photos-error" className="label-text u-danger">
          {error}
        </p>
      ) : null}
      {photos.length ? (
        <ol className={styles.photoList}>
          {photos.map((photo, index) => {
            const position = index + 1;
            const working = photo.state === "waiting" || photo.state === "preparing" || photo.state === "uploading";
            return (
              <li key={photo.key} className={styles.photoCard}>
                <div className={styles.photoHead}>
                  {photo.state === "done" && photo.url ? (
                    <img className={styles.photoThumb} src={photo.url} alt={`Photo ${position} of ${photos.length}`} width={72} height={72} />
                  ) : (
                    <span className={styles.photoPlaceholder} aria-hidden="true">
                      <ImageIcon size={24} />
                    </span>
                  )}
                  <div className={styles.photoText}>
                    {index === 0 ? <span className={styles.badgeOk}>Cover</span> : null}
                    <p role="status" className={`label-text ${photo.state === "failed" ? "u-danger" : ""}`}>
                      {statusText(photo, position)}
                    </p>
                  </div>
                </div>
                <div className={styles.photoActions} role="group" aria-label={`Photo ${position}`}>
                  {working ? (
                    <Button variant="secondary" onClick={() => drop(photo.key)}>
                      Cancel
                    </Button>
                  ) : null}
                  {photo.state === "failed" ? (
                    <Button variant="secondary" onClick={() => update(photo.key, { state: "waiting", error: undefined })} disabled={disabled}>
                      Retry
                    </Button>
                  ) : null}
                  {index > 0 ? (
                    <Button variant="secondary" onClick={() => setPhotos((current) => move(current, index, index - 1))} disabled={disabled}>
                      <ArrowLeft size={16} aria-hidden="true" /> Move left
                    </Button>
                  ) : null}
                  {index < photos.length - 1 ? (
                    <Button variant="secondary" onClick={() => setPhotos((current) => move(current, index, index + 1))} disabled={disabled}>
                      Move right <ArrowRight size={16} aria-hidden="true" />
                    </Button>
                  ) : null}
                  {index > 0 && photo.state === "done" ? (
                    <Button variant="secondary" onClick={() => setPhotos((current) => move(current, index, 0))} disabled={disabled}>
                      Set as cover
                    </Button>
                  ) : null}
                  {!working ? (
                    <Button variant="secondary" onClick={() => drop(photo.key)} disabled={disabled}>
                      Remove
                    </Button>
                  ) : null}
                </div>
              </li>
            );
          })}
        </ol>
      ) : null}
    </div>
  );
}
