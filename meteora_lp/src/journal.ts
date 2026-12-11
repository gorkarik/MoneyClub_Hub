import fs from "fs";
import path from "path";
import { LOG_DIR } from "./config";

const EVENTS_CSV = path.join(LOG_DIR, "meteora_events.csv");
const SNAPSHOTS_CSV = path.join(LOG_DIR, "meteora_snapshots.csv");

const EVENTS_HEADER =
  "ts,iso,mode,event,pool,amount_usd,fees_usd,gas_sol,tx_sig,note\n";
const SNAPSHOTS_HEADER =
  "ts,iso,mode,sol_price,wallet_usd,lp_usd,unclaimed_usd,total_usd,hodl_usd,in_range_count,positions_count,sol_balance,usdc_balance\n";

function csvEscape(v: string | number | undefined | null): string {
  const s = String(v ?? "");
  if (s.includes(",") || s.includes('"') || s.includes("\n")) {
    return `"${s.replace(/"/g, '""')}"`;
  }
  return s;
}

function ensureFile(filePath: string, header: string): void {
  fs.mkdirSync(LOG_DIR, { recursive: true });
  if (!fs.existsSync(filePath)) {
    fs.writeFileSync(filePath, header, "utf-8");
  }
}

export function appendEvent(params: {
  mode: "live" | "dry_run";
  event: string;
  pool: string;
  amountUsd?: number;
  feesUsd?: number;
  gasSol?: number;
  txSig?: string;
  note?: string;
}): void {
  ensureFile(EVENTS_CSV, EVENTS_HEADER);
  const ts = Math.floor(Date.now() / 1000);
  const iso = new Date(ts * 1000).toISOString();
  const row = [
    ts,
    iso,
    params.mode,
    params.event,
    params.pool,
    (params.amountUsd ?? 0).toFixed(4),
    (params.feesUsd ?? 0).toFixed(4),
    (params.gasSol ?? 0).toFixed(6),
    params.txSig ?? "",
    params.note ?? "",
  ]
    .map(csvEscape)
    .join(",");
  fs.appendFileSync(EVENTS_CSV, row + "\n", "utf-8");
}

export function appendSnapshot(params: {
  mode: "live" | "dry_run";
  solPrice: number;
  walletUsd: number;
  lpUsd: number;
  unclaimedUsd: number;
  totalUsd: number;
  hodlUsd: number;
  inRangeCount: number;
  positionsCount: number;
  solBalance: number;
  usdcBalance: number;
}): void {
  ensureFile(SNAPSHOTS_CSV, SNAPSHOTS_HEADER);
  const ts = Math.floor(Date.now() / 1000);
  const iso = new Date(ts * 1000).toISOString();
  const row = [
    ts,
    iso,
    params.mode,
    params.solPrice.toFixed(4),
    params.walletUsd.toFixed(4),
    params.lpUsd.toFixed(4),
    params.unclaimedUsd.toFixed(4),
    params.totalUsd.toFixed(4),
    params.hodlUsd.toFixed(4),
    params.inRangeCount,
    params.positionsCount,
    params.solBalance.toFixed(6),
    params.usdcBalance.toFixed(4),
  ]
    .map(csvEscape)
    .join(",");
  fs.appendFileSync(SNAPSHOTS_CSV, row + "\n", "utf-8");
}
