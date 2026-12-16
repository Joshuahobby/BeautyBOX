// Compares the name on a seller's ID or certificate with the name on the payout account, so staff
// see a difference before any money is sent. Order, case, accents and punctuation do not matter.

const words = (name: string) =>
  name.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean).sort().join(" ");

export function holderNamesDiffer(identityName: string | null, payoutName: string | null): boolean {
  if (!identityName || !payoutName) return false;
  return words(identityName) !== words(payoutName);
}
