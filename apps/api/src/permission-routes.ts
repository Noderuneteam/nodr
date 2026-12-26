import { z } from "zod";
import type { Db } from "@noderune/db";
import { addressField, readJson, type App, type RouteKit } from "./http.js";
import {
  PermissionsUnavailableError,
  readPermissions,
  type PermissionOptions,
  type PermissionReads,
} from "./permissions.js";

const body = z.strictObject({ address: addressField });

/** At once, for everyone together: each check makes a handful of wide reads. */
const MAX_RUNNING = 4;

/**
 * Who may take tokens out of a wallet. Open to everyone, no sign-in. The address arrives in the
 * body, so it is in no access log, and it is neither stored nor logged here.
 */
export function registerPermissionRoutes(
  app: App,
  kit: RouteKit,
  db: Db,
  reads: PermissionReads | undefined,
  o: PermissionOptions,
): void {
  let running = 0;
  app.post("/api/v1/permissions", kit.limitIp("permissions", 12), async (c) => {
    if (!reads) return c.json({ error: "permissions_unavailable" }, 503);
    const { address } = body.parse(await readJson(c));
    if (running >= MAX_RUNNING) return c.json({ error: "busy" }, 503);
    running++;
    try {
      return c.json(await readPermissions(db, reads, o, address));
    } catch (err) {
      if (err instanceof PermissionsUnavailableError)
        return c.json({ error: "permissions_unavailable" }, 503);
      throw err;
    } finally {
      running--;
    }
  });
}
