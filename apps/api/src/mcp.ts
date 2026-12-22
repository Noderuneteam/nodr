import { z } from "zod";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { readJson, type AppContext } from "./http.js";

const PROTOCOLS = ["2025-11-25", "2025-06-18", "2025-03-26"];

/** A refusal that says what to do about it, for programs and agents alike. */
export class ApiRefusal extends Error {
  constructor(
    readonly status: ContentfulStatusCode,
    readonly body: { error: string; message: string } & Record<string, unknown>,
  ) {
    super(body.message);
  }
}

export interface Tool {
  name: string;
  description: string;
  inputSchema: object;
  annotations: { readOnlyHint: boolean; destructiveHint?: boolean; idempotentHint?: boolean };
}
export const text = (description: string) => ({ type: "string", description });
export const whole = (description: string) => ({ type: "integer", description });
export const schema = (properties: object, required: string[] = []) => ({
  type: "object",
  properties,
  required,
  additionalProperties: false,
});

const rpc = z.object({
  id: z.union([z.string(), z.number()]).optional(),
  method: z.string(),
  params: z
    .object({
      name: z.string().optional(),
      arguments: z.record(z.string(), z.unknown()).optional(),
      protocolVersion: z.string().optional(),
    })
    .optional(),
});

/** Answers JSON, or the refusal that was thrown. */
export const answer =
  (status: 200 | 201 | 202, work: (c: AppContext) => Promise<object>) => async (c: AppContext) => {
    try {
      return c.json(await work(c), status);
    } catch (err) {
      if (err instanceof ApiRefusal) return c.json(err.body, err.status);
      throw err;
    }
  };

/** The Model Context Protocol over HTTP: one answer per request, nothing kept between them. */
export const mcpServer =
  <Who>(o: {
    name: string;
    tools: Tool[];
    who(c: AppContext): Promise<Who>;
    call(who: Who, tool: string, args: Record<string, unknown>): Promise<object>;
  }) =>
  async (c: AppContext) => {
    let who: Who;
    try {
      who = await o.who(c);
    } catch (err) {
      if (!(err instanceof ApiRefusal)) throw err;
      if (err.status === 401) c.header("WWW-Authenticate", "Bearer");
      return c.json(err.body, err.status);
    }
    const parsed = rpc.safeParse(await readJson(c).catch(() => null));
    if (!parsed.success)
      return c.json({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "Not understood." } }, 400);
    const { id, method, params } = parsed.data;
    // A message without an id wants no answer.
    if (id === undefined) return c.body(null, 202);
    const result = (r: object) => c.json({ jsonrpc: "2.0", id, result: r });
    const problem = (code: number, message: string) =>
      c.json({ jsonrpc: "2.0", id, error: { code, message } });

    if (method === "initialize")
      return result({
        protocolVersion: PROTOCOLS.find((v) => v === params?.protocolVersion) ?? PROTOCOLS[0],
        capabilities: { tools: {} },
        serverInfo: { name: o.name, version: "1.1.0" },
      });
    if (method === "ping") return result({});
    if (method === "tools/list") return result({ tools: o.tools });
    if (method !== "tools/call") return problem(-32601, "There is no such method here.");
    const name = params?.name ?? "";
    if (!o.tools.some((t) => t.name === name)) return problem(-32602, "There is no such tool here.");
    const said = (body: object, isError: boolean) =>
      result({ content: [{ type: "text", text: JSON.stringify(body, null, 2) }], isError });
    try {
      return said(await o.call(who, name, params?.arguments ?? {}), false);
    } catch (err) {
      if (err instanceof ApiRefusal) return said(err.body, true);
      throw err;
    }
  };
