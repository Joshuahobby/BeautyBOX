import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { GoogleSignInButton } from "@/components/vendor/GoogleSignInButton";

// Render the button after the seller taps it, without a shared form check.
vi.mock("react", async importOriginal => {
  const react = await importOriginal<typeof import("react")>();
  return { ...react, useState: (initial: unknown) => react.useState(initial === "idle" ? "check" : initial) };
});
vi.mock("@/components/vendor/TurnstileWidget", () => ({ TurnstileWidget: ({ action }: { action: string }) => action }));

it.each([["signup", "vendor_signup"], ["signin", "vendor_google"]] as const)("uses the %s check on its own", (purpose, action) => {
  expect(renderToStaticMarkup(createElement(GoogleSignInButton, { purpose, onError: () => {} }))).toContain(action);
});
