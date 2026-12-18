import type { Queryable } from "./db.js";

/** Take or renew a lease. False while another holder has it. A crashed holder loses it after `seconds`. */
export async function takeLease(
  q: Queryable,
  name: string,
  holder: string,
  seconds: number,
): Promise<boolean> {
  const { rows } = await q.query(
    `INSERT INTO worker_leases (name, holder, until) VALUES ($1, $2, now() + make_interval(secs => $3))
     ON CONFLICT (name) DO UPDATE SET holder = EXCLUDED.holder, until = EXCLUDED.until
       WHERE worker_leases.holder = EXCLUDED.holder OR worker_leases.until < now()
     RETURNING name`,
    [name, holder, seconds],
  );
  return rows.length === 1;
}

/** Hand it back on a clean stop, so the next copy does not have to wait. */
export async function dropLease(q: Queryable, name: string, holder: string): Promise<void> {
  await q.query("DELETE FROM worker_leases WHERE name = $1 AND holder = $2", [name, holder]);
}
