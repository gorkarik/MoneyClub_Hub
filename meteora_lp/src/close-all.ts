import DLMM from "@meteora-ag/dlmm";
import BN from "bn.js";
import {
  ComputeBudgetProgram,
  Connection,
  PublicKey,
  sendAndConfirmTransaction,
} from "@solana/web3.js";
import { ALLOWED_POOLS, loadConfig, loadState, parseKeypair, saveState } from "./config";
import { appendEvent } from "./journal";
import { sendTelegram } from "./telegram";

async function main() {
  const cfg = loadConfig();
  const user = parseKeypair(cfg.privateKey);
  const connection = new Connection(cfg.rpcUrl, "confirmed");
  const state = loadState();

  let closedCount = 0;
  for (const [addr, meta] of Object.entries(ALLOWED_POOLS)) {
    try {
      const dlmm = await DLMM.create(connection, new PublicKey(addr));
      const { userPositions } = await dlmm.getPositionsByUserAndLbPair(user.publicKey);
      for (const pos of userPositions) {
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
          console.log(`Закрыта позиция ${meta.label}: https://solscan.io/tx/${sig}`);
          appendEvent({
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
    } catch (e: any) {
      console.error(`Ошибка при проверке/закрытии ${meta.label}: ${e?.message || e}`);
    }
  }

  state.positions = [];
  state.lpUsd = 0;
  state.unclaimedUsd = 0;
  saveState(state);

  if (closedCount === 0) {
    console.log("Открытых позиций не найдено.");
  } else {
    console.log(`Готово: закрыто позиций ${closedCount}. Средства и залог SOL возвращены на кошелёк.`);
    await sendTelegram(
      cfg,
      `🛑 <b>Закрыты все позиции Meteora (${closedCount})</b>\n` +
        `Ликвидность, накопленные комиссии и возвратный залог SOL (~0.058 SOL/позиция) возвращены на ваш кошелёк.`
    );
  }
}

main().catch((e) => {
  console.error("Ошибка закрытия позиций:", e.message || e);
  process.exit(1);
});
