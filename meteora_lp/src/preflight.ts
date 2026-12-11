import DLMM, { StrategyType } from "@meteora-ag/dlmm";
import { Connection } from "@solana/web3.js";
import { getWalletBalances, loadConfig, parseKeypair, recommendedMaxPools } from "./config";

/**
 * Pre-flight check before starting live Meteora LP bot.
 * Verifies: private key format, RPC connectivity, wallet balance, SOL reserve,
 * and Meteora quoteCreatePosition safety guard. Never prints the private key.
 */
async function main() {
  const cfg = loadConfig();
  const user = parseKeypair(cfg.privateKey);
  const t0 = Date.now();
  const connection = new Connection(cfg.rpcUrl, "confirmed");
  await connection.getSlot("confirmed");
  const rpcMs = Date.now() - t0;

  const balances = await getWalletBalances(connection, user.publicKey);
  const dlmm = await DLMM.create(connection, cfg.defaultPoolAddress);
  const { activeBin } = await dlmm.getPositionsByUserAndLbPair(user.publicKey);
  const solPrice = Number(dlmm.fromPricePerLamport(Number(activeBin.price)));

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
    wallet: user.publicKey.toBase58(),
    rpcMs,
    solPriceUsd: Number(solPrice.toFixed(2)),
    solBalance: Number(balances.sol.toFixed(4)),
    usdcBalance: Number(balances.usdc.toFixed(2)),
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
