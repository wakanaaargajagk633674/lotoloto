import { readFile } from "node:fs/promises";
import path from "node:path";
import { generateTickets } from "../src/loto/generator";
import { STRATEGY_LABELS } from "../src/loto/constants";
import type { Draw } from "../src/loto/types";

// ロト7 第704回（2026-11-20）向け 10口の参考買い目。第703回までのデータのみ使用。
async function main(): Promise<void> {
  const draws = JSON.parse(await readFile(path.join("data", "processed", "loto7_draws.json"), "utf8")) as Draw[];
  const tickets = generateTickets(draws, {
    game: "loto7",
    strategy: "smart_mix",
    ticketCount: 10,
    seed: 20261120,
    candidateTuningMode: "light",
    randomStrength: 50,
    highReturnStrength: 50
  });
  const pairs = new Map<string, number>();
  const counts = new Map<number, number>();
  tickets.forEach((t, i) => {
    const n = [...t.numbers].sort((a, b) => a - b);
    n.forEach((x) => counts.set(x, (counts.get(x) ?? 0) + 1));
    for (let a = 0; a < n.length; a++) for (let b = a + 1; b < n.length; b++) {
      const k = `${n[a]}-${n[b]}`; pairs.set(k, (pairs.get(k) ?? 0) + 1);
    }
    const sum = n.reduce((s, x) => s + x, 0);
    const odd = n.filter((x) => x % 2).length;
    console.log(`${i + 1}\t${n.map((x) => String(x).padStart(2, "0")).join(" ")}\t${STRATEGY_LABELS[t.strategy]}\t合計${sum}\t奇数${odd}\t${t.explanations[0] ?? ""}`);
  });
  console.log(`使った数字の種類: ${counts.size}/37, 最多重複: ${Math.max(...counts.values())}回, 2回以上重なるペア: ${[...pairs.values()].filter((v) => v > 1).length}`);
  const last = draws.at(-1)!;
  console.log(`データ: 第${last.drawNumber}回（${last.drawDate}）まで`);
}
main();
