import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { OPENAPI } from "./openapi";

const read = (path: string) => readFileSync(new URL(`../../../${path}`, import.meta.url), "utf8");
const gpu = read("apps/api/src/gpu-api-routes.ts");
const ai = read("apps/api/src/ai-api-routes.ts");
const between = (s: string, from: string, to: string) => s.split(from)[1]!.split(to)[0]!;
const names = (s: string) => [...s.matchAll(/^ {2}([A-Za-z_]+):/gm)].map((m) => m[1]);
const { schemas } = OPENAPI.components;

describe("openapi.json says what the server does", () => {
  it("has every route, and no other", () => {
    const routes = (code: string, constant: string, base: string) =>
      [...code.matchAll(new RegExp(`app\\.(get|post)\\(\\s*\`\\$\\{${constant}\\}([^\`]+)\``, "g"))].map(
        (m) => `${m[1]} ${base}${m[2]!.replace(/:(\w+)/g, "{$1}")}`,
      );
    const said = Object.entries(OPENAPI.paths).flatMap(([p, ways]) =>
      Object.keys(ways).map((w) => `${w} ${p}`),
    );
    expect(said.sort()).toEqual(
      [...routes(gpu, "GPU_API_PATH", "/api/gpu/v1"), ...routes(ai, "AI_API_PATH", "/api/ai/v1")].sort(),
    );
  });
  it("has the fields of an order", () => {
    expect(Object.keys(schemas.Order.properties)).toEqual(
      names(between(gpu, "const order = z.object({", "});")),
    );
  });
  it("has the fields of a rental", () => {
    const view = between(gpu, "const view = (j: Job) => ({", "});").replace(
      /^ {2}\.\.\..*$/m,
      "  howToRunAScript:",
    );
    expect(Object.keys(schemas.Rental.properties)).toEqual(names(view));
  });
  it("names every refusal", () => {
    const why = between(gpu, "const WHY: Record<string, string> = {", "\n};");
    expect([...schemas.Refusal.properties.error.examples].sort()).toEqual(names(why).sort());
  });
  it("points only at things that exist", () => {
    const refs = [...JSON.stringify(OPENAPI).matchAll(/"#\/components\/schemas\/(\w+)"/g)].map((m) => m[1]!);
    expect(refs.filter((r) => !(r in schemas))).toEqual([]);
    expect(Object.keys(schemas).filter((s) => !refs.includes(s))).toEqual([]);
  });
});
