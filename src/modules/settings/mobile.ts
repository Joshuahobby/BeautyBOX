import "server-only";
import { cache } from "react";
import { createECDH } from "node:crypto";
import { currentSettings } from "./settings";
import { mobileFlags, mobileOff, type MobileConfig } from "@/pwa/config";
import { publicMediaBase } from "@/modules/catalog/media";
import { serverEnv } from "@/server/env";

// A broken or missing optional key must never prevent checkout or email.
export function vapid() {
  const {
    VAPID_PRIVATE_KEY: privateKey,
    VAPID_PUBLIC_KEY: publicKey,
    VAPID_SUBJECT: subject,
  } = serverEnv();
  if (
    !privateKey ||
    !publicKey ||
    !subject ||
    !/^[a-zA-Z0-9_-]{43}$/.test(privateKey) ||
    !/^[a-zA-Z0-9_-]{87}$/.test(publicKey) ||
    !/^(mailto:[^\s@]+@[^\s@]+|https:\/\/[^\s]+)$/.test(subject)
  )
    return null;
  try {
    if (
      Buffer.from(privateKey, "base64url").toString("base64url") !== privateKey
    )
      return null;
    const pair = createECDH("prime256v1");
    pair.setPrivateKey(Buffer.from(privateKey, "base64url"));
    if (pair.getPublicKey().toString("base64url") !== publicKey) return null;
    return { subject, publicKey, privateKey };
  } catch {
    return null;
  }
}

export const shopperConfig = cache(async (): Promise<MobileConfig> => {
  const settings = await currentSettings();
  const flags = mobileFlags(settings);
  // A locked storefront may never be reopened through a public offline fallback.
  if (process.env.SITE_GATE === "on") return disabledConfig;
  const pushKey = flags.pwaPush ? (vapid()?.publicKey ?? null) : null;
  return {
    ...flags,
    pwaPush: Boolean(pushKey),
    pushKey,
    mediaBase: publicMediaBase(),
  };
});

export const disabledConfig: MobileConfig = {
  ...mobileOff,
  pushKey: null,
  mediaBase: "",
};
