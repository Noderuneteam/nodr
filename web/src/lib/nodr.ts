/** One sentence on where a wallet stands, and what happens next without doing anything. */
export function standing(o: {
  holder: boolean;
  average: number;
  needed: number;
  held: number | null;
}): string {
  const min = o.needed.toLocaleString("en-US");
  if (o.holder)
    return o.held !== null && o.held < o.needed
      ? `You hold less than ${min} now, so this ends once your average falls below it.`
      : "The lower price and the extra answers are already on. There is nothing to claim.";
  if (o.held === null) return `At an average of ${min} over 7 days you count as a holder.`;
  if (o.held >= o.needed)
    return "You hold enough now. Your average catches up by itself within days, so leave the tokens where they are.";
  if (o.held === 0 && o.average === 0)
    return `Hold an average of ${min} over 7 days and you count as a holder. Every tool works without it too.`;
  const missing = Math.ceil(o.needed - o.held).toLocaleString("en-US");
  return `You hold ${missing} less than it takes. We look about once an hour and take the average of 7 days.`;
}
