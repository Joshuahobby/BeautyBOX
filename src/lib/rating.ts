/** The average of a rating kept as a sum and a count, to one decimal place. Null until there is one. */
export const ratingAverage = (sum: number, count: number): number | null => (count > 0 ? Math.round((sum / count) * 10) / 10 : null);
