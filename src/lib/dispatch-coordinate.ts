/** Precision of a saved dispatch pin, shared by the form and the server. */
export const dispatchCoordinate = (value: number) => Math.round(value * 1e6) / 1e6;
