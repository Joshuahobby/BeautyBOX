import "server-only";
import {
  sendNotification,
  type PushSubscription,
  type RequestOptions,
} from "web-push";
import { serverEnv } from "@/server/env";

/** Transport only. Do not log endpoints, keys, payloads or provider errors. */
export async function sendAlert(
  subscription: PushSubscription,
  payload: string,
  options: RequestOptions,
) {
  if (serverEnv().APP_ENV === "test") return false;
  await sendNotification(subscription, payload, options);
  return true;
}
