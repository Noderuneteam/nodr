import type { APIRoute } from "astro";

// Every page that is meant to be found. The account page is private, and the 404 page is not a place.
const files = Object.keys(import.meta.glob("./**/*.{astro,md}"));

export const GET: APIRoute = ({ site }) => {
  const paths = files
    .map(
      (f) =>
        f
          .slice(1)
          .replace(/\.(astro|md)$/, "")
          .replace(/\/index$/, "") || "/",
    )
    .filter((p) => !["/404", "/account", "/admin"].includes(p))
    .sort();
  const urls = paths.map((p) => `  <url><loc>${new URL(p, site).href}</loc></url>`).join("\n");
  return new Response(
    `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls}\n</urlset>\n`,
    { headers: { "Content-Type": "application/xml" } },
  );
};
