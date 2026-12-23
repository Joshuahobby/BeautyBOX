"use client";

import { ApiError, NETWORK_MESSAGE, newIdempotencyKey, type api, type FieldError } from "@/lib/api-client";
import { payoutFailureMessage } from "./marketplace-labels";

// Payout requests from Staff -> Finance (contract CC-54). A refused payout answers with the usual
// error and one more field, `payoutCode`, saying which rule refused it. The shared `api` client
// does not keep that field, so payout dialogs send through this copy of it, which does. Everything
// else is the same on purpose: same origin, one Idempotency-Key per intent, never cached, and a
// reply that is not JSON counts as an unknown outcome.

export class PayoutApiError extends ApiError {
  constructor(
    status: number,
    code: string,
    message: string,
    fieldErrors: FieldError[],
    requestId: string | null,
    reason: string | undefined,
    readonly payoutCode: string | null,
  ) {
    super(status, code, message, fieldErrors, requestId, reason);
    this.name = "PayoutApiError";
  }
}

export const payoutRequest: typeof api = async <T>(path: string, options: Parameters<typeof api>[1] = {}): Promise<T> => {
  const method = options.method ?? "GET";
  const headers: Record<string, string> = { Accept: "application/json" };
  if (method !== "GET") {
    headers["Content-Type"] = "application/json";
    headers["Idempotency-Key"] = options.idempotencyKey ?? newIdempotencyKey();
  }
  let response: Response;
  try {
    response = await fetch(`/api/v1${path}`, {
      method,
      headers,
      body: method === "GET" ? undefined : JSON.stringify(options.body ?? {}),
      credentials: "same-origin",
      cache: "no-store",
      signal: options.signal,
      keepalive: options.keepalive,
    });
  } catch (error) {
    if ((error as Error).name === "AbortError") throw error;
    throw new ApiError(0, "NETWORK", NETWORK_MESSAGE);
  }
  if (response.status === 204) return undefined as T;
  const text = await response.text();
  let data: unknown = null;
  try {
    data = text ? (JSON.parse(text) as unknown) : null;
  } catch {
    throw new ApiError(response.ok ? 0 : response.status, "UNCERTAIN", "We could not confirm whether that worked. Check the record before trying again.");
  }
  if (!response.ok) {
    const e = (data ?? {}) as { code?: string; message?: string; fieldErrors?: FieldError[]; requestId?: string; reason?: string; payoutCode?: unknown };
    throw new PayoutApiError(
      response.status,
      e.code ?? "INTERNAL_ERROR",
      e.message ?? "Something went wrong. Please try again.",
      e.fieldErrors ?? [],
      e.requestId ?? null,
      e.reason,
      typeof e.payoutCode === "string" ? e.payoutCode : null,
    );
  }
  return data as T;
};

/** What a payout dialog shows for a refused request: the plain-English text of its payout code. */
export function describePayoutError(error: ApiError): string {
  return payoutFailureMessage(error instanceof PayoutApiError ? error.payoutCode : null, error.message);
}
