import DLMM from "@meteora-ag/dlmm";
import BN from "bn.js";
import {
  ComputeBudgetProgram,
  Connection,
  PublicKey,
  sendAndConfirmTransaction,
} from "@solana/web3.js";
import {
  getProfilePools,
  loadConfig,
  loadState,
  parseKeypair,
  resolveProfile,
  saveState,
  sleep,
} from "./config";
import { appendEvent } from "./journal";
import { sendTelegram } from "./telegram";

async function main() {
  const profile = resolveProfile();
  const cfg = loadConfig(profile);
  const user = parseKeypair(cfg.privateKey);
  const connection = new Connection(cfg.rpcUrl, "confirmed");
  const state = loadState(profile);
  const allowedPools = getProfilePools(profile);

  // Lock new entries before attempting to close positions
  state.stopLossTriggered = true;
  saveState(state);

  let closedCount = 0;
  let failedPools: string[] = [];
  for (const [addr, meta] of Object.entries(allowedPools)) {
    try {
      const dlmm = await DLMM.create(connection, new PublicKey(addr));
      const { userPositions } = await dlmm.getPositionsByUserAndLbPair(user.publicKey);
      for (const pos of userPositions) {
        if (cfg.dryRun) {
          console.log(`[${profile}] [DRY_RUN] Найдена позиция ${meta.label} (${pos.publicKey.toBase58()}) — в DRY_RUN закрытие не выполняется.`);
          continue;
        }
        const txs = await dlmm.removeLiquidity({
          user: user.publicKey,
          position: pos.publicKey,
          fromBinId: pos.positionData.lowerBinId,
          toBinId: pos.positionData.upperBinId,
          bps: new BN(10000),
          shouldClaimAndClose: true,
        });
        const list = Array.isArray(txs) ? txs : [txs];
        for (const tx of list) {
          tx.instructions.unshift(
            ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 50_000 })
          );
          tx.feePayer = user.publicKey;
          const { blockhash } = await connection.getLatestBlockhash("confirmed");
          tx.recentBlockhash = blockhash;
          const sig = await sendAndConfirmTransaction(connection, tx, [user], {
            commitment: "confirmed",
          });
          console.log(`[${profile}] Закрыта позиция ${meta.label}: https://solscan.io/tx/${sig}`);
          appendEvent(profile, {
            mode: "live",
            event: "CLOSE_ALL",
            pool: meta.pairKey,
            gasSol: 0.0002,
            txSig: sig,
            note: "Ручное закрытие всех позиций",
          });
        }
        closedCount += 1;
      }
      await sleep(350);
    } catch (e: any) {
      failedPools.push(meta.pairKey);
      console.error(`[${profile}] Ошибка при проверке/закрытии ${meta.label}: ${e?.message || e}`);
    }
  }

  if (cfg.dryRun) {
    console.log(`[${profile}] [DRY_RUN] Завершено без отправки транзакций.`);
    return;
  }

  // Re-verify on-chain that zero positions remain before reporting success
  let remainingCount = 0;
  for (const [addr, meta] of Object.entries(allowedPools)) {
    try {
      const dlmm = await DLMM.create(connection, new PublicKey(addr));
      const { userPositions } = await dlmm.getPositionsByUserAndLbPair(user.publicKey);
      if (userPositions.length > 0) {
        remainingCount += userPositions.length;
        if (!failedPools.includes(meta.pairKey)) failedPools.push(meta.pairKey);
      }
      await sleep(300);
    } catch {
      if (!failedPools.includes(meta.pairKey)) failedPools.push(meta.pairKey);
    }
  }

  if (failedPools.length > 0 || remainingCount > 0) {
    state.lastError = `Неполное закрытие: остались ${remainingCount} поз. (${failedPools.join(", ")})`;
    saveState(state);
    console.error(`[${profile}] ${state.lastError}`);
    await sendTelegram(
      cfg,
      `🔴 <b>ВНИМАНИЕ: закрытие позиций НЕ завершено полностью!</b>\n` +
        `Закрыто: ${closedCount} · Осталось/ошибки: <b>${failedPools.join(", ")}</b>\n` +
        `Новые входы заблокированы. Проверьте кошелёк и повторите закрытие.`
    );
    process.exit(1);
  }

  state.positions = [];
  state.lpUsd = 0;
  state.unclaimedUsd = 0;
  state.lastError = "";
  saveState(state);

  if (closedCount === 0) {
    console.log(`[${profile}] Проверено в сети: открытых позиций не найдено.`);
  } else {
    console.log(
      `[${profile}] Проверено в сети: закрыто позиций ${closedCount}. Средства и залог SOL возвращены на кошелёк.`
    );
    await sendTelegram(
      cfg,
      `🛑 <b>Проверено в сети: закрыты все позиции (${closedCount})</b>\n` +
        `Ликвидность, накопленные комиссии и возвратный залог SOL (~0.058 SOL/позиция) возвращены на кошелёк. Новые входы на блокировке.`
    );
  }
}

main().catch((e) => {
  console.error("Ошибка закрытия позиций:", e.message || e);
  process.exit(1);
});
