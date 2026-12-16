import DLMM, { StrategyType } from "@meteora-ag/dlmm";
import { Connection, PublicKey } from "@solana/web3.js";
import {
  SOL_USDC_REF_POOL,
  getWalletBalances,
  loadConfig,
  parseKeypair,
  recommendedMaxPools,
  resolveProfile,
} from "./config";

async function main() {
  const profile = resolveProfile();
  const cfg = loadConfig(profile);
  const user = parseKeypair(cfg.privateKey);
  if (!cfg.rpcUrl) {
    throw new Error("METEORA_RPC_URL пустой в .env");
  }
  const t0 = Date.now();
  const connection = new Connection(cfg.rpcUrl, "confirmed");
  await connection.getSlot("confirmed");
  const rpcMs = Date.now() - t0;

  const balances = await getWalletBalances(connection, user.publicKey, profile);
  const refSolDlmm = await DLMM.create(connection, new PublicKey(SOL_USDC_REF_POOL));
  const { activeBin: solBin } = await refSolDlmm.getPositionsByUserAndLbPair(user.publicKey);
  const solPrice = Number(refSolDlmm.fromPricePerLamport(Number(solBin.price)));

  const dlmm = await DLMM.create(connection, cfg.defaultPoolAddress);
  const { activeBin } = await dlmm.getPositionsByUserAndLbPair(user.publicKey);

  const quote = await dlmm.quoteCreatePosition({
    strategy: {
      minBinId: activeBin.binId - cfg.rangeBinsEachSide,
      maxBinId: activeBin.binId + cfg.rangeBinsEachSide,
      strategyType: StrategyType.Spot,
    },
  });

  const totalUsd = balances.sol * solPrice + balances.usdc;
  const maxPools = cfg.maxPoolsOverride ?? recommendedMaxPools(totalUsd);
  const result = {
    ok: balances.sol >= cfg.minSolReserve && quote.binArrayCost <= 0.001,
    profile,
    wallet: user.publicKey.toBase58(),
    rpcMs,
    solPriceUsd: Number(solPrice.toFixed(2)),
    solBalance: Number(balances.sol.toFixed(4)),
    usdcBalance: Number(balances.usdc.toFixed(2)),
    tokens: Object.fromEntries(
      Object.entries(balances.tokens).filter(([, v]) => v > 0.0001)
    ),
    totalUsd: Number(totalUsd.toFixed(2)),
    minSolReserve: cfg.minSolReserve,
    reserveOk: balances.sol >= cfg.minSolReserve,
    positionRentSol: Number(quote.positionCost.toFixed(4)),
    binArrayCostSol: Number(quote.binArrayCost.toFixed(4)),
    targetPools: maxPools,
  };

  console.log("JSON_RESULT:" + JSON.stringify(result));
}

main().catch((e) => {
  console.error("PREFLIGHT_ERROR:" + (e.message || e));
  process.exit(1);
});
