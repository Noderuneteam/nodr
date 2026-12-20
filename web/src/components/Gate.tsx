import type { ReactNode } from "react";
import { useAccount } from "../lib/session";
import { connectOrSignIn } from "../scripts/account";

/** Shows its children once someone is signed in. Until then: the next step, beside an example of what comes out. */
export default function Gate({
  why,
  example,
  children,
}: {
  why: string;
  example?: ReactNode;
  children: ReactNode;
}) {
  const a = useAccount();
  if (a.signedIn) return <>{children}</>;
  const label =
    a.busy === "open"
      ? "Connecting…"
      : a.busy === "sign"
        ? "Waiting for your wallet…"
        : a.address
          ? "Sign in"
          : "Connect wallet";
  return (
    <div className="gate">
      <div className="gate-do">
        <p className="gate-why">{why}</p>
        {a.busy === "check" ? (
          <p className="aside" role="status">
            One moment, checking that you’re still signed in…
          </p>
        ) : (
          <>
            <button
              type="button"
              className="button"
              aria-disabled={a.busy !== null}
              onClick={connectOrSignIn}
            >
              {label}
            </button>
            <p className="aside" role="status">
              {a.says ??
                (a.address
                  ? "Your wallet shows a short text message. Signing it is free and moves nothing."
                  : "Pick your wallet, then sign a short text message. It’s free and moves nothing.")}
            </p>
          </>
        )}
      </div>
      {example && (
        <figure className="gate-example">
          <figcaption>An example, not your data</figcaption>
          {example}
        </figure>
      )}
    </div>
  );
}
