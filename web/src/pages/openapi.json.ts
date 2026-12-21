import type { APIRoute } from "astro";
import { OPENAPI } from "../lib/openapi";

export const GET: APIRoute = () =>
  new Response(JSON.stringify(OPENAPI, null, 2), { headers: { "Content-Type": "application/json" } });
