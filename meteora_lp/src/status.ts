import DLMM from "@meteora-ag/dlmm";
import { Connection, PublicKey } from "@solana/web3.js";
import {
  ALLOWED_POOLS,
  getWalletBalances,
  loadConfig,
  parseKeypair,
  recommendedMaxPools,
} from "./config";

async function main() {
  const asJson = process.argv.includes("--json");
  const cfg = loadConfig();
  const user = parseKeypair(cfg.privateKey);
  const connection = new Connection(cfg.rpcUrl, "confirmed");

  let solPrice = 0;
  try {
    const res = await fetch(
      "https://dlmm.datapi.meteora.ag/pools/BGm1tav58oGcsQJehL9WXBFXF7D27vZsKefj4xJKD5Y",
      { signal: AbortSignal.timeout(6000) }
    );
    if (res.ok) {
      const d = (await res.json()) as any;
      solPrice = Number(d.current_price || 0);
    }
  } catch {
    // fallback below
  }

  const balances = await getWalletBalances(connection, user.publicKey);
  const positions: any[] = [];
  let totalLpUsd = 0;
  let totalUnclaimedUsd = 0;

  for (const [addr, meta] of Object.entries(ALLOWED_POOLS)) {
    try {
      const dlmm = await DLMM.create(connection, new PublicKey(addr));
      const { activeBin, userPositions } = await dlmm.getPositionsByUserAndLbPair(user.publicKey);
      if (solPrice <= 0 && meta.pairKey === "SOL-USDC") {
        solPrice = Number(dlmm.fromPricePerLamport(Number(activeBin.price)));
      }
      if (userPositions.length === 0) continue;

      const poolRatio = Number(dlmm.fromPricePerLamport(Number(activeBin.price)));
      const yUsd = meta.ySymbol === "SOL" ? solPrice : 1.0;
      const xUsd = poolRatio * yUsd;
      let lpUsd = 0;
      let unclaimedUsd = 0;
      for (const pos of userPositions) {
        const d = pos.positionData;
        lpUsd +=
          (Number(d.totalXAmount) / 10 ** meta.xDecimals) * xUsd +
          (Number(d.totalYAmount) / 10 ** meta.yDecimals) * yUsd;
        unclaimedUsd +=
          (Number(d.feeX) / 10 ** meta.xDecimals) * xUsd +
          (Number(d.feeY) / 10 ** meta.yDecimals) * yUsd;
      }
      const first = userPositions[0].positionData;
      const inRange = activeBin.binId >= first.lowerBinId && activeBin.binId <= first.upperBinId;
      totalLpUsd += lpUsd;
      totalUnclaimedUsd += unclaimedUsd;
      positions.push({
        poolAddress: addr,
        pair: meta.pairKey,
        label: meta.label,
        lpUsd: Number(lpUsd.toFixed(2)),
        unclaimedUsd: Number(unclaimedUsd.toFixed(4)),
        inRange,
        binRange: `[${first.lowerBinId}..${first.upperBinId}]`,
      });
    } catch {
      // ignore transient RPC error
    }
  }

  const walletUsd = balances.sol * solPrice + balances.usdc;
  const totalUsd = walletUsd + totalLpUsd + totalUnclaimedUsd;
  const targetPools = cfg.maxPoolsOverride ?? recommendedMaxPools(totalUsd);
  const reserveOk = balances.sol >= cfg.minSolReserve;

  const out = {
    wallet: user.publicKey.toBase58(),
    solPriceUsd: Number(solPrice.toFixed(2)),
    solBalance: Number(balances.sol.toFixed(4)),
    usdcBalance: Number(balances.usdc.toFixed(2)),
    walletUsd: Number(walletUsd.toFixed(2)),
    lpUsd: Number(totalLpUsd.toFixed(2)),
    unclaimedUsd: Number(totalUnclaimedUsd.toFixed(4)),
    totalUsd: Number(totalUsd.toFixed(2)),
    minSolReserve: cfg.minSolReserve,
    reserveOk,
    targetPools,
    positions,
  };

  if (asJson) {
    console.log("JSON_RESULT:" + JSON.stringify(out));
    return;
  }

  console.log("========================================");
  console.log(`Кошелёк:       ${out.wallet}`);
  console.log(`Цена SOL:      $${out.solPriceUsd.toFixed(2)}`);
  console.log(`На кошельке:   ${out.solBalance} SOL + $${out.usdcBalance} USDC (~$${out.walletUsd})`);
  console.log(
    `Резерв SOL:    ${out.reserveOk ? "OK" : "МАЛО"} (нужно >= ${out.minSolReserve} SOL на залог и газ)`
  );
  console.log(`В пулах LP:    $${out.lpUsd} (комиссии к сбору: $${out.unclaimedUsd})`);
  console.log(`ИТОГО оценка:  $${out.totalUsd} | Рекомендуемо пулов: до ${out.targetPools}`);
  console.log("========================================");
  for (const p of positions) {
    console.log(
      `  • ${p.label}: $${p.lpUsd} | ${p.inRange ? "В диапазоне" : "Вне диапазона"} | комиссии $${p.unclaimedUsd}`
    );
  }
}

main().catch((e) => {
  console.error("Ошибка статуса Meteora:", e.message || e);
  process.exit(1);
});
