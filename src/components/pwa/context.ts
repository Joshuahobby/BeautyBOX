"use client";
import { createContext, useContext } from "react";
import { mobileOff, type MobileConfig } from "@/pwa/config";
import type { Language } from "@/pwa/locale";

export type MobileState = {
  config: MobileConfig;
  lang: Language;
  t: (en: string, fr: string) => string;
  setLanguage: (lang: Language) => void;
  online: boolean;
  installed: boolean;
  invitation: boolean;
  canPrompt: boolean;
  install: () => Promise<void>;
  dismiss: () => void;
  updateReady: boolean;
  update: () => Promise<void>;
  note: string;
};
export const MobileContext = createContext<MobileState>({
  config: { ...mobileOff, mediaBase: "", pushKey: null },
  lang: "en",
  t: (en) => en,
  setLanguage: () => {},
  online: true,
  installed: false,
  invitation: false,
  canPrompt: false,
  install: async () => {},
  dismiss: () => {},
  updateReady: false,
  update: async () => {},
  note: "",
});
export const useMobile = () => useContext(MobileContext);
