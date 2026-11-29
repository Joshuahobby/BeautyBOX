import localFont from "next/font/local";

// Fonts of the marketplace design (DR-070), all self-hosted under SIL OFL 1.1 because the
// production CSP allows no third-party font hosts. Licences sit beside the files in
// src/design/fonts. Shared by the root layout and the global error page, which renders
// its own document.

// Interface text: DM Sans, Latin subset, variable weight and optical size (as the design
// loads it from Google Fonts: opsz 9-40, wght 400-700).
export const uiFont = localFont({
  src: "../design/fonts/DMSans-latin-opsz-wght.woff2",
  weight: "100 1000",
  style: "normal",
  display: "swap",
  variable: "--font-dm-sans",
  fallback: ["system-ui", "Segoe UI", "Arial", "sans-serif"],
});

// Display headings: Bodoni Moda.
export const editorial = localFont({
  src: "../design/fonts/BodoniModa-latin.woff2",
  weight: "400 900",
  display: "swap",
  variable: "--font-editorial",
  fallback: ["Georgia", "serif"],
});

// The BeautyBOX wordmark only: Inter 700.
export const wordmark = localFont({
  src: "../design/fonts/Inter-latin-700.woff2",
  weight: "700",
  style: "normal",
  display: "swap",
  variable: "--font-wordmark",
  fallback: ["Avenir Next", "Segoe UI", "Arial", "sans-serif"],
});

export const fontVariables =
  uiFont.variable + " " + editorial.variable + " " + wordmark.variable;
