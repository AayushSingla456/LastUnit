export const TTL = 30_000;
type Hold = { id: string; shopper: number; expiresAt: number };
export function initial(gen: string, attempts: number) {
  return {
    gen,
    attempts,
    sales: 0,
    soldTo: null as number | null,
    hold: (attempts
      ? { id: gen + "-1", shopper: 1, expiresAt: TTL }
      : null) as Hold | null,
    waiting: Math.max(0, attempts - 1),
  };
}
export type Stock = ReturnType<typeof initial>;

// Shopper numbers are admission order. The active FIFO is the contiguous
// suffix following the holder. Only one pointer advances on expiry.
export function decide(
  s: Stock,
  kind: "confirm" | "expire",
  received: number,
  processed: number,
  id = s.hold?.id,
) {
  const h = s.hold;
  if (!h || h.id !== id) return "stale";
  if (received < h.expiresAt) {
    if (kind === "expire") return "early";
    s.soldTo = h.shopper;
    s.sales++;
    s.waiting = 0;
    s.hold = null;
    return "sold";
  }
  if (!s.waiting) {
    s.hold = null;
    return "expired";
  }
  s.waiting--;
  const shopper = h.shopper + 1;
  s.hold = { id: s.gen + "-" + shopper, shopper, expiresAt: processed + TTL };
  return "promoted";
}
