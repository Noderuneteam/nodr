/**
 * Gateway releases this build accepts. Values come from `measurements.json` of each GitHub release
 * of Dstack-TEE/private-ai-gateway, and `composeHash` was checked against the SHA-256 of that
 * release's `app_compose.json`. Never copy a value from the endpoint being verified.
 *
 * The gateway stops being accepted when it moves to a release that is not listed: the AI then
 * switches off until the new release is reviewed and added here.
 * Notices: https://docs.redpill.ai/guides/release-measurements
 */
export interface AttestedRelease {
  name: string;
  /** sha256(app_compose), measured into RTMR3: which software runs. */
  composeHash: string;
  /** Virtual firmware, kernel, and initrd plus kernel command line: which OS image runs. */
  mrtd: string;
  rtmr1: string;
  rtmr2: string;
}

export const ACCEPTED_RELEASES: readonly AttestedRelease[] = [
  {
    name: "gateway-stable-2026-12-07",
    composeHash: "86024c7ab23ad594a0dd03dbb89868e028b048f6819f6863c03c7f15acefacc1",
    mrtd: "20038376b145055508e1a8538a864857e8180f989ea8aac4954d432c494872aa48e6946b381fe6bb28d8b9e703ed65d3",
    rtmr1: "786417fa26b5d90d1289025506055e511ff09fd608f4727bb3cf159279a52af23117b6248024d0b186aceabebf6f86ec",
    rtmr2: "255b32bf5ea23ac7f1d2b94926a500abb532d6f640d26dd5c07eff7011bac2f271420a433a4c0041cad889009296ffae",
  },
  {
    // Rollout 2026-12-20 05:00-09:00 UTC; both releases serve during the window.
    name: "gateway-stable-2026-12-19",
    composeHash: "13af36ec0cfa0862bed46d765e7a0a9e2a77e18e91f084922677b250cb146641",
    mrtd: "2a674327c50218dba880066b349b8d559d749ed68dce33fd651c184a877d084b07a9e583767a7ad5da13ed91deec2b70",
    rtmr1: "21d36d7a206505748362d8d6621add7d1ffd286f9f0621a9186f78f4cf83d7534453349f8ba88e4855e43c083628c33a",
    rtmr2: "d234c5ee806a40c0290470f72eba805ef56d002a03b671b663370d9567a4fde7e0e9b16860a12bf4c5bbafa75f5a85a6",
  },
  {
    // Rolled out 2026-12-24 22:45 UTC on short notice. Same OS image and launcher as 2026-12-19; only the
    // gateway source moved (a4b52d38 to 6f5a0d93). Its new log lines name requests, never their content.
    name: "gateway-stable-2026-12-24",
    composeHash: "9eb88e1681f6e177beb1fb61835f5d1bc4511970f5450798902df42082e057c6",
    mrtd: "2a674327c50218dba880066b349b8d559d749ed68dce33fd651c184a877d084b07a9e583767a7ad5da13ed91deec2b70",
    rtmr1: "21d36d7a206505748362d8d6621add7d1ffd286f9f0621a9186f78f4cf83d7534453349f8ba88e4855e43c083628c33a",
    rtmr2: "d234c5ee806a40c0290470f72eba805ef56d002a03b671b663370d9567a4fde7e0e9b16860a12bf4c5bbafa75f5a85a6",
  },
];

export interface QuoteMeasurements {
  mrtd: string;
  rtmr1: string;
  rtmr2: string;
  /** TD attribute bit 0: the host may inspect the enclave's memory. */
  debug: boolean;
}

/**
 * Measurement registers of a TDX quote (version 4 or 5, TD report body at the v4 layout).
 * This only reads fields: the quote's signature must already be verified.
 */
export function readTdxQuote(quoteHex: string): QuoteMeasurements | null {
  const hex = quoteHex.replace(/^0x/, "").toLowerCase();
  if (!/^(?:[0-9a-f]{2})+$/.test(hex)) return null;
  const q = Buffer.from(hex, "hex");
  if (q.length < 48 + 584) return null;
  const version = q.readUInt16LE(0);
  if (q.readUInt32LE(4) !== 0x81) return null; // TEE type: TDX
  // v5 puts a 2-byte body type and a 4-byte size between the header and the body.
  const body = version === 4 ? 48 : version === 5 ? 54 : -1;
  if (body < 0 || q.length < body + 584) return null;
  if (version === 5) {
    const type = q.readUInt16LE(48); // 2: TDX 1.0, 3: TDX 1.5. Both begin with the fields read here.
    const size = q.readUInt32LE(50);
    if ((type !== 2 && type !== 3) || size < 584 || q.length < body + size) return null;
  }
  const reg = (offset: number) => q.subarray(body + offset, body + offset + 48).toString("hex");
  return { mrtd: reg(136), rtmr1: reg(376), rtmr2: reg(424), debug: (q[body + 120]! & 1) === 1 };
}

/** The accepted release this quote and compose hash belong to, or null. All values must be of one release. */
export function matchRelease(
  composeHash: string,
  m: QuoteMeasurements | null,
  releases: readonly AttestedRelease[],
): AttestedRelease | null {
  if (!m || m.debug) return null;
  const compose = composeHash.replace(/^(0x|sha256:)/, "").toLowerCase();
  return (
    releases.find(
      (r) => r.composeHash === compose && r.mrtd === m.mrtd && r.rtmr1 === m.rtmr1 && r.rtmr2 === m.rtmr2,
    ) ?? null
  );
}
