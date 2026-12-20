import type { APIRoute } from "astro";
import { EXTENSION } from "../../lib/extension-zip";

export const GET: APIRoute = () =>
  new Response(new Uint8Array(EXTENSION), { headers: { "Content-Type": "application/zip" } });
