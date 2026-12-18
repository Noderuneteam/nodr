/**
 * Run the security engine against the real chain (read-only: eth_simulateV1 and eth_getCode).
 *   RPC_URL=https://... npx tsx scripts/security-smoke.ts
 */
import { createPublicClient, encodeFunctionData, http, maxUint256, parseAbi } from "viem";
import { MAINNET, robinhood } from "@noderune/chain";
import { checkTransaction, simulateWithRpc, type EngineDeps } from "@noderune/security";

const client = createPublicClient({
  chain: robinhood,
  transport: http(process.env.RPC_URL ?? "https://robinhood-rpc.publicnode.com"),
});
const deps: EngineDeps = {
  chain: {
    chainId: 4663,
    getCode: (address) => client.getCode({ address }),
    simulate: (c) => simulateWithRpc(client, c),
  },
  threats: { listedAddresses: async () => new Map() },
};
const abi = parseAbi(["function approve(address,uint256)", "function transfer(address,uint256)"]);
const holder = MAINNET.wethUsdgV3Pool; // holds USDG, so transfers succeed in simulation
const eoa = "0x2222222222222222222222222222222222222222";

const cases = {
  "approve unlimited to EOA": {
    from: holder,
    to: MAINNET.usdg,
    data: encodeFunctionData({ abi, functionName: "approve", args: [eoa, maxUint256] }),
  },
  "approve 5 USDG to Permit2": {
    from: holder,
    to: MAINNET.usdg,
    data: encodeFunctionData({ abi, functionName: "approve", args: [MAINNET.permit2, 5_000_000n] }),
  },
  "transfer 1 USDG": {
    from: holder,
    to: MAINNET.usdg,
    data: encodeFunctionData({ abi, functionName: "transfer", args: [eoa, 1_000_000n] }),
  },
  "transfer more than balance": {
    from: eoa,
    to: MAINNET.usdg,
    data: encodeFunctionData({ abi, functionName: "transfer", args: [holder, 1_000_000n] }),
  },
} as const;

for (const [name, tx] of Object.entries(cases)) {
  const r = await checkTransaction(deps, tx);
  console.log(
    name.padEnd(28),
    r.verdict.padEnd(6),
    r.findings.map((f) => f.code).join(","),
    "| sim:",
    r.simulation?.ok,
    JSON.stringify(r.simulation?.changes, (_, v) => (typeof v === "bigint" ? v.toString() : v)),
  );
}
