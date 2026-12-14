/** Only these switches may cross the shopper boundary. */
export const mobileOff = {
  pwaInstall: false,
  pwaBrowse: false,
  pwaCart: false,
  pwaRecovery: false,
  pwaPush: false,
};
export type MobileFlags = typeof mobileOff;
export type MobileConfig = MobileFlags & {
  pushKey: string | null;
  mediaBase: string;
};

export function mobileFlags(settings: MobileFlags): MobileFlags {
  return {
    pwaInstall: settings.pwaInstall,
    pwaBrowse: settings.pwaBrowse,
    pwaCart: settings.pwaCart,
    pwaRecovery: settings.pwaRecovery,
    pwaPush: settings.pwaPush,
  };
}

export const hasMobile = (flags: MobileFlags) =>
  Object.values(mobileFlags(flags)).some(Boolean);
export const invitationDelay = 120 * 60 * 1000;
export function canInvite(
  visits: number,
  added: boolean,
  installed: boolean,
  dismissed: number,
  at: number,
) {
  return (
    !installed &&
    (visits >= 2 || added) &&
    (!dismissed || at - dismissed >= invitationDelay)
  );
}
