import { MirrorNodeAccountBalanceQuery } from "@hiero-ledger/sdk";
import { buildClient } from "../lib/client.js";

const client = buildClient();

try {
  // The SDK retired the consensus-node AccountBalanceQuery; balances now come from the mirror node (a few seconds behind consensus).
  const balance = await new MirrorNodeAccountBalanceQuery()
    .setAccountId(process.env.OPERATOR_ID)
    .execute(client);

  console.log(`✅ Connected to Hedera testnet`);
  console.log(`   Account: ${process.env.OPERATOR_ID}`);
  console.log(`   Balance: ${balance.hbars.toString()}`);
} finally {
  client.close();
}
