/** Live figures from the API. On any failure the caller keeps the text already on the page. */
export async function load<T>(path: string): Promise<T | null> {
  try {
    const res = await fetch(`/api/v1/${path}`, { signal: AbortSignal.timeout(10_000) });
    return res.ok ? ((await res.json()) as T) : null;
  } catch {
    return null;
  }
}

export interface Offer {
  id: string;
  kind: string;
  name: string;
  memoryGb: number;
  diskGb: number;
  pricePerHourUsd: string;
  availability: string;
}
export const offerName = (o: Offer) => (o.kind === "gpu" ? `${o.name}, ${o.memoryGb} GB` : o.name);
export interface Offers {
  enabled: boolean;
  access: string;
  maxMinutes: number;
  offers: Offer[];
}
