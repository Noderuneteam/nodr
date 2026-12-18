import { useSyncExternalStore } from "react";
import { accountState, lostSession, onAccount, SIGNED_OUT } from "../scripts/account";

/** The wallet button in the header owns this state; every tool on the page follows it. */
export const useAccount = () => useSyncExternalStore(onAccount, accountState, () => SIGNED_OUT);

export class ApiError extends Error {
  constructor(
    /** HTTP status, or 0 when no answer arrived. */
    readonly status: number,
    /** The API's error code, or "offline" / "rate_limited" / "unknown". */
    readonly code: string,
    readonly data: Record<string, unknown> = {},
  ) {
    super(code);
  }
}

export async function api<T>(
  path: string,
  o: {
    method?: "GET" | "POST" | "DELETE";
    body?: unknown;
    signal?: AbortSignal;
    timeoutMs?: number;
    /** Asks as a stranger: no cookie, no address. */ anonymous?: boolean;
  } = {},
): Promise<T> {
  const limit = AbortSignal.timeout(o.timeoutMs ?? 20_000);
  const address = o.anonymous ? null : accountState().address;
  let res: Response;
  try {
    res = await fetch(`/api/v1/${path}`, {
      method: o.method ?? (o.body === undefined ? "GET" : "POST"),
      // Whose account this page shows. The API refuses if the session has become somebody else's.
      headers: {
        ...(address ? { "x-account": address } : {}),
        ...(o.body === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(o.body === undefined ? {} : { body: JSON.stringify(o.body) }),
      ...(o.anonymous ? { credentials: "omit" as const } : {}),
      signal: o.signal ? AbortSignal.any([o.signal, limit]) : limit,
    });
  } catch (err) {
    if (o.signal?.aborted) throw err;
    throw new ApiError(0, "offline");
  }
  const data = (await res.json().catch(() => null)) as Record<string, unknown> | null;
  if (res.ok && data !== null) return data as T;
  if (res.status === 401) lostSession();
  throw new ApiError(
    res.status,
    res.status === 429 && !data?.["error"] ? "rate_limited" : String(data?.["error"] ?? "unknown"),
    data ?? {},
  );
}

/** What went wrong, in words. `known` covers the codes one tool can meet; the rest is the same everywhere. */
export function say(err: unknown, known: Record<string, string> = {}): string {
  if (!(err instanceof ApiError))
    return err instanceof Error && err.message.length < 320
      ? err.message
      : "That did not work. Try again in a moment.";
  if (known[err.code]) return known[err.code]!;
  if (err.code === "offline") return "Noderune could not be reached. Check your connection and try again.";
  if (err.code === "rate_limited")
    return "That was a lot of requests in one minute. Wait a minute, then try again.";
  if (err.code === "other_account")
    return "Another tab is signed in with a different wallet, so nothing was done here. Sign in again to go on.";
  if (err.status === 401) return "You were signed out. Sign in again to go on.";
  if (err.status === 400 || err.status === 422)
    return "Part of this could not be read. Look it over and try again.";
  return "That did not work. Nothing was changed. Try again in a moment.";
}
