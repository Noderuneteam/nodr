import { generateKeyPairSync } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  billableSeconds,
  chargeFor,
  costPerHourMicro,
  createRunpodProvider,
  diskCostPerHourMicro,
  IMAGES,
  loadComputeConfig,
  parseSshPublicKey,
  pricePerHourMicro,
  ProviderError,
  reservationFor,
  SshKeyError,
} from "./index.js";

const sshString = (b: Buffer) => {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(b.length);
  return Buffer.concat([len, b]);
};
const blob = (...parts: Buffer[]) => Buffer.concat(parts.map(sshString)).toString("base64");

function ed25519Key(): string {
  const { publicKey } = generateKeyPairSync("ed25519");
  const raw = Buffer.from(publicKey.export({ format: "jwk" }).x!, "base64url");
  return `ssh-ed25519 ${blob(Buffer.from("ssh-ed25519"), raw)}`;
}
function rsaKey(bits: number): string {
  const { publicKey } = generateKeyPairSync("rsa", { modulusLength: bits });
  const jwk = publicKey.export({ format: "jwk" });
  const mpint = (b64: string) => {
    const b = Buffer.from(b64, "base64url");
    return b[0]! & 0x80 ? Buffer.concat([Buffer.from([0]), b]) : b;
  };
  return `ssh-rsa ${blob(Buffer.from("ssh-rsa"), mpint(jwk.e!), mpint(jwk.n!))}`;
}

describe("GPU pricing", () => {
  it("prices with markup and bills whole started minutes, capped at the reservation", () => {
    expect(diskCostPerHourMicro(50)).toBe(6_850n); // 50 GB x $0.10 / 730 h, rounded up
    const cost = costPerHourMicro(270_000n, 50); // RTX A5000 $0.27/h + disk
    expect(cost).toBe(276_850n);
    const price = pricePerHourMicro(cost, 13_000);
    expect(price).toBe(359_905n);
    expect(reservationFor(3600, price)).toBe(price);
    const start = new Date("2027-01-01T00:00:00Z");
    expect(billableSeconds(start, new Date(start.getTime() + 1_000), 3600)).toBe(60); // one minute at least
    expect(billableSeconds(start, new Date(start.getTime() + 61_000), 3600)).toBe(120);
    expect(billableSeconds(start, new Date(start.getTime() + 9_000_000), 3600)).toBe(3600);
    expect(billableSeconds(start, new Date(start.getTime() - 5_000), 3600)).toBe(60);
    expect(chargeFor(3600, price)).toBe(reservationFor(3600, price));
    expect(chargeFor(0, price)).toBe(0n);
    expect(() => pricePerHourMicro(cost, 9_999)).toThrow();
    expect(() => reservationFor(90, price)).toThrow();
  });

  it("never charges more than it reserved, for any length", () => {
    const price = 5_707_123n;
    for (let minutes = 10; minutes <= 1440; minutes += 37) {
      const max = minutes * 60;
      for (const used of [1, 59, 60, 61, max - 1, max, max + 1, max * 3]) {
        const start = new Date(0);
        expect(chargeFor(billableSeconds(start, new Date(used * 1000), max), price)).toBeLessThanOrEqual(
          reservationFor(max, price),
        );
      }
    }
  });
});

describe("SSH public keys", () => {
  it("accepts real ed25519 and 2048-bit RSA keys and drops the comment", () => {
    const ed = ed25519Key();
    expect(parseSshPublicKey(`${ed} user@laptop`)).toBe(ed);
    expect(parseSshPublicKey(`  ${ed}\t`)).toBe(ed);
    const rsa = rsaKey(2048);
    expect(parseSshPublicKey(rsa)).toBe(rsa);
  });

  it("rejects weak, malformed or smuggled keys", () => {
    const ed = ed25519Key();
    const [, b64] = ed.split(" ");
    const bad = [
      rsaKey(1024),
      `ssh-dss ${b64}`,
      `ssh-rsa ${b64}`, // type does not match the key data
      `ssh-ed25519 ${b64!.slice(0, -4)}`,
      `ssh-ed25519 not*base64`,
      `${ed}\nssh-ed25519 ${b64}`, // a second key on another line
      `${ed}\0`,
      "ssh-ed25519",
      "x".repeat(5000),
      `ssh-ed25519 ${blob(Buffer.from("ssh-ed25519"), Buffer.alloc(31))}`,
      `ssh-ed25519 ${blob(Buffer.from("ssh-ed25519"), Buffer.alloc(32), Buffer.from("extra"))}`,
    ];
    for (const k of bad) expect(() => parseSshPublicKey(k), k.slice(0, 40)).toThrow(SshKeyError);
  });
});

describe("compute config", () => {
  it("defaults to off, admins only, and refuses an ambiguous machine prefix", () => {
    const c = loadComputeConfig({});
    expect(c.COMPUTE_PROVIDER).toBe("off");
    expect(c.COMPUTE_ACCESS).toBe("admins");
    expect(c.capitalMicro).toBe(100_000_000n);
    expect(() => loadComputeConfig({ COMPUTE_POD_PREFIX: "noderune-" })).toThrow(/COMPUTE_POD_PREFIX/);
    expect(() => loadComputeConfig({ COMPUTE_MARKUP_BPS: "9000" })).toThrow(/COMPUTE_MARKUP_BPS/);
  });
});

describe("Runpod adapter", () => {
  const KEY = "not-a-real-key";
  function fake(
    handler: (method: string, url: string, body: any, headers: Record<string, string>) => [number, unknown],
  ) {
    const calls: { method: string; url: string; body: any; headers: Record<string, string> }[] = [];
    const f = (async (url: string, init: RequestInit) => {
      const headers = init.headers as Record<string, string>;
      const body = init.body ? JSON.parse(init.body as string) : undefined;
      calls.push({ method: init.method!, url, body, headers });
      const [status, json] = handler(init.method!, url, body, headers);
      return new Response(json === undefined ? null : JSON.stringify(json), { status });
    }) as unknown as typeof fetch;
    return {
      calls,
      provider: createRunpodProvider({
        apiKey: KEY,
        prefix: "noderune-stg-",
        fetch: f,
        baseUrl: "https://rp.test/v2",
      }),
    };
  }

  it("launches one GPU on Secure Cloud with only the renter's key, idempotently", async () => {
    const { calls, provider } = fake(() => [201, { id: "abc123def456" }]);
    const stopAt = new Date("2027-01-01T01:20:00Z");
    const r = await provider.launch({
      clientRef: "11111111-2222-3333-4444-555555555555",
      gpuTypeId: "NVIDIA RTX A5000",
      image: "runpod/pytorch:x",
      minCudaVersion: "12.8",
      diskGb: 50,
      sshPublicKey: "ssh-ed25519 AAAA",
      stopAt,
    });
    expect(r.id).toBe("abc123def456");
    const c = calls[0]!;
    expect(c.method).toBe("POST");
    expect(c.url).toBe("https://rp.test/v2/pods");
    expect(c.headers["idempotency-key"]).toBe("noderune-stg-11111111-2222-3333-4444-555555555555");
    expect(c.headers.authorization).toBe(`Bearer ${KEY}`);
    expect(c.body).toEqual({
      name: "noderune-stg-11111111-2222-3333-4444-555555555555",
      image: "runpod/pytorch:x",
      gpu: { id: "NVIDIA RTX A5000", count: 1, minCudaVersion: "12.8" },
      cloud: "SECURE",
      disk: 50,
      ports: ["22/tcp"],
      env: { PUBLIC_KEY: "ssh-ed25519 AAAA", RUNPOD_API_KEY: "disabled" },
      stopAt: stopAt.toISOString(),
    });
  });

  it("makes, lists, attaches and removes kept disks", async () => {
    const ref = "11111111-2222-4333-8444-555555555555";
    const { calls, provider } = fake((method, url) => {
      if (method === "DELETE") return [url.endsWith("gone123") ? 404 : 204, undefined];
      if (method === "GET")
        return [
          200,
          {
            networkVolumes: [
              { id: "vol1234567", name: `noderune-stg-${ref}` },
              { id: "other12345", name: "someone-elses" },
              { id: "prod123456", name: `noderune-prd-${ref}` },
            ],
            pagination: { hasNextPage: false },
          },
        ];
      return [201, { id: "vol1234567" }];
    });
    const made = await provider.createVolume({ clientRef: ref, sizeGb: 50, dataCenter: "EU-RO-1" });
    expect(made).toEqual({ id: "vol1234567" });
    expect(calls[0]!.body).toEqual({
      name: `noderune-stg-${ref}`,
      size: 50,
      dataCenter: "EU-RO-1",
      type: "STANDARD",
    });
    expect(await provider.listVolumes()).toEqual([{ id: "vol1234567", clientRef: ref }]);
    await provider.deleteVolume("vol1234567");
    await provider.deleteVolume("gone123");
    await provider.launch({
      clientRef: ref,
      gpuTypeId: "NVIDIA RTX A5000",
      image: "i",
      minCudaVersion: null,
      diskGb: 50,
      sshPublicKey: "k",
      volume: { id: "vol1234567", dataCenter: "EU-RO-1" },
      stopAt: new Date(),
    });
    expect(calls.at(-1)!.body).toMatchObject({
      disk: 50,
      mounts: { network: [{ volumeId: "vol1234567", path: "/workspace" }] },
      dataCenterIds: ["EU-RO-1"],
    });
  });

  it("starts a ready-made setup through the image's own start script", async () => {
    const { calls, provider } = fake(() => [201, { id: "abc123def456" }]);
    const setups = IMAGES.filter((i) => i.setup);
    for (const i of setups) {
      await provider.launch({
        clientRef: "11111111-2222-3333-4444-555555555555",
        gpuTypeId: "cpu5c",
        image: i.image,
        setup: i.setup,
        minCudaVersion: i.minCudaVersion,
        diskGb: 20,
        sshPublicKey: "ssh-ed25519 AAAA",
        stopAt: new Date("2027-01-01T01:20:00Z"),
      });
    }
    expect(setups.length).toBeGreaterThan(0);
    for (const [n, i] of setups.entries()) {
      expect((calls[n]!.body as { cmd: string[] }).cmd).toEqual(["bash", "-c", i.setup]);
      expect(i.setup!.endsWith("exec /start.sh")).toBe(true);
      expect(i.about).toBeTruthy();
    }
  });

  it("maps refusals to codes and never puts the key or the body in errors", async () => {
    const cases: [number, unknown, string][] = [
      [409, { detail: "usage tier limit" }, "no_capacity"],
      [
        400,
        { detail: "There are no longer any instances available with the requested specifications." },
        "no_capacity",
      ],
      [422, { detail: "Request validation failed." }, "rejected"],
      [401, {}, "unauthorized"],
      [429, {}, "rate_limited"],
      [503, {}, "unavailable"],
      [201, { id: "../../etc" }, "bad_response"],
    ];
    for (const [status, json, code] of cases) {
      const { provider } = fake(() => [status, json]);
      const err = await provider
        .launch({
          clientRef: "x",
          gpuTypeId: "g",
          image: "i",
          minCudaVersion: null,
          diskGb: 20,
          sshPublicKey: "k",
          stopAt: new Date(),
        })
        .catch((e) => e);
      expect(err).toBeInstanceOf(ProviderError);
      expect((err as ProviderError).code).toBe(code);
      expect(String(err.message)).not.toContain(KEY);
      expect(String(err.message)).not.toContain("instances");
    }
  });

  const U1 = "11111111-1111-4111-8111-111111111111";
  const U3 = "33333333-3333-4333-8333-333333333333";

  it("cancels a queued (202) launch and any pod it made before refusing it", async () => {
    const { calls, provider } = fake((method) => {
      if (method === "POST") return [202, { id: "queuedpod1", podId: "madepod1", status: "QUEUED" }];
      return [204, undefined];
    });
    const err = await provider
      .launch({
        clientRef: U1,
        gpuTypeId: "g",
        image: "i",
        minCudaVersion: null,
        diskGb: 20,
        sshPublicKey: "k",
        stopAt: new Date(),
      })
      .catch((e) => e);
    expect((err as ProviderError).code).toBe("no_capacity");
    expect(calls.filter((c) => c.method === "DELETE").map((c) => c.url)).toEqual([
      "https://rp.test/v2/queued-pods/queuedpod1",
      "https://rp.test/v2/pods/madepod1",
    ]);
    // A cancel that fails is not final: the next pass looks for the machine again.
    const failing = fake((method) => (method === "POST" ? [202, { id: "queuedpod1" }] : [500, {}]));
    const err2 = await failing.provider
      .launch({
        clientRef: U1,
        gpuTypeId: "g",
        image: "i",
        minCudaVersion: null,
        diskGb: 20,
        sshPublicKey: "k",
        stopAt: new Date(),
      })
      .catch((e) => e);
    expect((err2 as ProviderError).code).toBe("unavailable");
  });

  it("unlocks a pod the renter locked, then deletes it, and reports lock, disk and image", async () => {
    let locked = true;
    const { calls, provider } = fake((method, url, body) => {
      if (method === "GET")
        return [
          200,
          {
            id: "lockpod1",
            name: `noderune-stg-${U1}`,
            status: "RUNNING",
            locked,
            disk: 20,
            image: "runpod/base:3.1.0-ubuntu2404",
          },
        ];
      if (method === "PATCH") {
        locked = body.locked;
        return [200, {}];
      }
      if (method === "DELETE") return locked ? [400, { detail: "pod is locked" }] : [204, undefined];
      return [500, {}];
    });
    expect(await provider.get("lockpod1")).toMatchObject({
      locked: true,
      diskGb: 20,
      image: "runpod/base:3.1.0-ubuntu2404",
    });
    await provider.terminate("lockpod1");
    expect(calls.filter((c) => c.method !== "GET").map((c) => [c.method, c.body])).toEqual([
      ["DELETE", undefined],
      ["PATCH", { locked: false }],
      ["DELETE", undefined],
    ]);
  });

  it("refuses a partial machine list and ignores another deployment sharing the prefix start", async () => {
    const endless = fake(() => [200, { pods: [], pagination: { hasNextPage: true, nextCursor: "same" } }]);
    await expect(endless.provider.list()).rejects.toMatchObject({ code: "bad_response" });
    const f: typeof fetch = async () =>
      new Response(
        JSON.stringify({
          pods: [{ id: "prdpod1", name: `noderune-stg-${U1}`, status: "RUNNING" }],
          pagination: { hasNextPage: false },
        }),
        { status: 200 },
      );
    const st = createRunpodProvider({
      apiKey: KEY,
      prefix: "noderune-st-",
      fetch: f,
      baseUrl: "https://rp.test/v2",
    });
    expect(await st.list()).toEqual([]);
    expect(() => createRunpodProvider({ apiKey: KEY, prefix: "bad.*prefix", fetch: f })).toThrow();
  });

  it("reads machines, treats 404 as gone, terminates idempotently and lists only its prefix", async () => {
    const pod = (id: string, name: string, status = "RUNNING") => ({
      id,
      name,
      status,
      startedAt: "2027-01-01T00:01:00Z",
      ssh: { direct: { host: "1.2.3.4", port: 40022, username: "root", command: "ssh" }, proxy: null },
      runtime: { gpus: [{ util: 12 }, { util: 94 }] },
    });
    const { calls, provider } = fake((method, url) => {
      if (method === "GET" && url.endsWith("/pods/abcdef1"))
        return [200, pod("abcdef1", `noderune-stg-${U1}`)];
      if (method === "GET" && url.endsWith("/pods/missing1")) return [404, {}];
      if (method === "DELETE") return [url.endsWith("gone12") ? 404 : 204, undefined];
      if (url.includes("/pods?") && !url.includes("cursor")) {
        return [
          200,
          {
            pods: [
              pod("abcdef1", `noderune-stg-${U1}`),
              pod("owner01", "my-own-pod"),
              pod("short01", "noderune-stg-not-a-job"),
              pod("other01", `noderune-stg-x${U1}`),
            ],
            pagination: { hasNextPage: true, nextCursor: "c2" },
          },
        ];
      }
      if (url.includes("cursor=c2"))
        return [
          200,
          {
            pods: [pod("abcdef2", "noderune-prd-job9"), pod("abcdef3", `noderune-stg-${U3}`, "EXITED")],
            pagination: { hasNextPage: false, nextCursor: null },
          },
        ];
      if (url.endsWith("/billing/balance"))
        return [200, { balanceAmount: 193.2299182756, billingMode: "PREPAID" }];
      return [500, {}];
    });
    expect(await provider.get("abcdef1")).toEqual({
      id: "abcdef1",
      clientRef: U1,
      state: "running",
      startedAt: new Date("2027-01-01T00:01:00Z"),
      ssh: { host: "1.2.3.4", port: 40022, username: "root" },
      locked: false,
      diskGb: null,
      image: null,
      gpuUse: 94,
    });
    expect(await provider.get("missing1")).toBeNull();
    expect(await provider.get("../x")).toBeNull();
    await provider.terminate("abcdef1");
    await provider.terminate("gone12");
    const listed = await provider.list();
    expect(listed.map((m) => [m.id, m.clientRef, m.state])).toEqual([
      ["abcdef1", U1, "running"],
      ["abcdef3", U3, "exited"],
    ]);
    expect(await provider.balanceMicro()).toBe(193_229_918n);
    expect(calls.filter((c) => c.method === "DELETE").length).toBe(2);
  });

  it("keeps only Secure Cloud GPUs with a price from the catalog, plus CPU sizes", async () => {
    const { provider } = fake((_m, url) =>
      url.endsWith("/catalog/cpus")
        ? [
            200,
            {
              cpus: [
                {
                  id: "cpu3c",
                  name: "Compute-Optimized",
                  price: { securePerVcpu: 0.03 },
                  ramGbPerVcpu: 2,
                  vcpu: { min: 2, max: 4 },
                },
                { id: "BAD ID", price: { securePerVcpu: 1 } },
              ],
            },
          ]
        : [
            200,
            {
              gpus: [
                {
                  id: "NVIDIA RTX A5000",
                  name: "RTX A5000",
                  memory: 24,
                  secure: true,
                  community: true,
                  price: { secure: 0.27, community: 0.16 },
                  availability: "LOW",
                },
                {
                  id: "Community only",
                  name: "C",
                  memory: 8,
                  secure: false,
                  community: true,
                  price: { secure: 0, community: 0.1 },
                },
                {
                  id: "Odd",
                  name: "O",
                  memory: 8,
                  secure: true,
                  community: false,
                  price: { secure: "x", community: 0 },
                },
              ],
            },
          ],
    );
    expect(await provider.catalog()).toEqual([
      {
        gpuTypeId: "NVIDIA RTX A5000",
        name: "RTX A5000",
        memoryGb: 24,
        costPerHourMicro: 270_000n,
        availability: "low",
        diskAvailability: "none",
      },
      {
        gpuTypeId: "cpu:cpu3c:2",
        name: "2 vCPU, 4 GB RAM",
        memoryGb: 4,
        costPerHourMicro: 60_000n,
        availability: "unknown",
        diskAvailability: "none",
      },
      {
        gpuTypeId: "cpu:cpu3c:4",
        name: "4 vCPU, 8 GB RAM",
        memoryGb: 8,
        costPerHourMicro: 120_000n,
        availability: "unknown",
        diskAvailability: "none",
      },
    ]);
  });

  it("launches an Agent Box as a CPU-only machine and refuses malformed CPU ids", async () => {
    const { calls, provider } = fake(() => [201, { id: "cpupod123" }]);
    const base = {
      clientRef: "j",
      image: "runpod/base:3.1.0-ubuntu2404",
      minCudaVersion: null,
      diskGb: 40,
      sshPublicKey: "ssh-ed25519 AAAA",
      stopAt: new Date(),
    };
    await provider.launch({ ...base, gpuTypeId: "cpu:cpu3c:4" });
    expect(calls[0]!.body.cpu).toEqual({ id: "cpu3c", vcpuCount: 4 });
    expect(calls[0]!.body.gpu).toBeUndefined();
    const err = await provider.launch({ ...base, gpuTypeId: "cpu:cpu3c:3" }).catch((e) => e);
    expect((err as ProviderError).code).toBe("rejected");
    expect(calls).toHaveLength(1);
  });
});
