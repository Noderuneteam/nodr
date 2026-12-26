/**
 * Error text that is safe to log or store. viem's full messages include the RPC
 * URL (which may carry an API key) and the raw request body, so only the short
 * message is kept, URLs are masked, and long hex blobs are cut.
 */
export function safeErrorText(err: unknown): string {
  let text: string;
  if (err && typeof err === "object" && "shortMessage" in err && typeof err.shortMessage === "string") {
    text = err.shortMessage;
    // What the provider itself said: "Invalid parameters" alone hides that it wants an account, for one.
    if ("details" in err && typeof err.details === "string" && !text.includes(err.details))
      text = `${text.split("\n")[0]} (${err.details.split("\n")[0]!.slice(0, 160)})`;
  } else if (err instanceof Error) {
    text = err.message.split("\n")[0] ?? err.message;
  } else {
    text = String(err);
  }
  return text
    .replace(/\b[a-z][a-z0-9+.-]*:\/\/[^\s"'<>]+/gi, "<url>")
    .replace(/0x[0-9a-fA-F]{130,}/g, "<hex>")
    .slice(0, 300);
}
