import { ApiError } from "@/lib/api-client";

/** The sign-in behind this request had ended. */
export const sessionOver = (error: unknown) => error instanceof ApiError && error.reason === "SESSION_ENDED";
