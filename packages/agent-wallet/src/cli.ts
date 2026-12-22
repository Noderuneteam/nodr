// The Noderune agent wallet tool: lets a program pay from a wallet you own, inside limits you set.
// The agent's key is made on this machine and stays here. Every payment is checked before it is signed.
// No packages needed: node wallet-2.mjs help
//
// Published at https://noderune.com/machine/wallet-2.mjs. Machines check its hash before running it.

import { homedir } from "node:os";
import { join } from "node:path";
import { explain, serveMcp } from "./mcp.js";
import { openWallet } from "./wallet.js";

const HELP = `wallet address                          this agent's address, for https://noderune.com/agents
wallet use <wallet>                     pay from this wallet from now on
wallet status                           what is in it, and what is left for today
wallet pay <amount> <currency> <to>     currency: USDG, ETH or a token's address
       [--site <website>]               also check the website that asked for it
wallet topup <amount> <currency>        add USDG or ETH to your owner's balance on noderune.com
wallet mcp                              let an agent do this itself (Model Context Protocol)

For Claude Code:  claude mcp add wallet -- wallet mcp
For Codex:        codex mcp add wallet -- wallet mcp`;

const env = process.env;
const wallet = openWallet({
  home: env.NODERUNE_HOME ?? join(homedir(), ".noderune"),
  rpcUrl: env.NODERUNE_RPC ?? "https://rpc.mainnet.chain.robinhood.com",
  apiUrl: env.NODERUNE_API ?? "https://noderune.com",
  ...(env.NODERUNE_FACTORY ? { factory: env.NODERUNE_FACTORY as `0x${string}` } : {}),
});

async function main([command, ...args]: string[]): Promise<void> {
  const show = (v: object) => console.log(JSON.stringify(v, null, 2));
  if (command === "address" && args.length === 0) return console.log(wallet.address());
  if (command === "use" && args.length === 1) return show(await wallet.use(args[0]!));
  if (command === "status" && args.length === 0) return show(await wallet.status());
  if (command === "topup" && args.length === 2) return show(await wallet.topUp(args[0]!, args[1]!));
  if (command === "mcp" && args.length === 0) return serveMcp(wallet, process.stdin, process.stdout);
  if (command === "pay" && (args.length === 3 || (args.length === 5 && args[3] === "--site")))
    return show(
      await wallet.pay({
        amount: args[0]!,
        currency: args[1]!,
        to: args[2]!,
        ...(args[4] ? { site: args[4] } : {}),
      }),
    );
  console.log(HELP);
  if (command !== undefined && command !== "help") process.exitCode = 1;
}

main(process.argv.slice(2)).catch((err: unknown) => {
  console.error(explain(err));
  process.exitCode = 1;
});
