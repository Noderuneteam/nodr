import { getAddress, stringToHex } from "viem/utils";
import { createSiweMessage } from "viem/siwe";
import type { Eip1193 } from "./installed";

// Signing in with a text message. Kept apart from the wallet kit, so that an installed wallet doesn't wait for it.

export class SignInError extends Error {}

/** The address with its usual capitals, which the message must carry. */
export const proper = (address: string): string => getAddress(address);

/** For a wallet in this browser, without any library in between. */
export const askDirectly = (provider: Eip1193, address: string) => async (message: string) =>
  (await provider.request({ method: "personal_sign", params: [stringToHex(message), address] })) as string;

/** Signs the visitor in with a plain text message. Returns the address the server accepted. */
export async function signIn(
  address: string,
  nonceAsked: Promise<Response | null>,
  sign: (message: string) => Promise<string>,
  signed: () => void,
): Promise<string> {
  const asked = await nonceAsked;
  const terms = asked?.ok
    ? ((await asked.json().catch(() => null)) as {
        nonce: string;
        domain: string;
        uri: string;
        chainId: number;
      } | null)
    : null;
  if (!terms)
    throw new SignInError(
      asked?.status === 429
        ? "Too many tries. Wait a minute."
        : "Noderune could not be reached. Try again in a moment.",
    );
  const { nonce, domain, uri, chainId } = terms;
  // The wallet shows this name to the person signing. It must be the site they are looking at.
  if (domain !== location.host || uri !== location.origin)
    throw new SignInError("Sign-in is not open on this address.");
  const message = createSiweMessage({
    address: getAddress(address),
    chainId,
    domain,
    nonce,
    uri,
    version: "1",
    statement: "Sign in to Noderune. This moves nothing and gives no access to your funds.",
  });
  let signature: string;
  try {
    signature = await sign(message);
  } catch (err) {
    throw err instanceof SignInError
      ? err
      : new SignInError("The message was not signed, so you are not signed in.");
  }
  signed();
  const res = await fetch("/api/v1/auth/verify", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ message, signature }),
    signal: AbortSignal.timeout(20_000),
  }).catch(() => null);
  const session = res?.ok ? ((await res.json().catch(() => null)) as { address: string } | null) : null;
  if (!session)
    throw new SignInError(
      res?.status === 401
        ? "The signature was not accepted. Try again."
        : "Sign-in did not go through. Try again in a moment.",
    );
  return session.address;
}
