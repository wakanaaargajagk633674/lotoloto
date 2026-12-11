import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { generateTickets } from "../src/loto/generator";
import { buildPopularityModel } from "../src/loto/popularity";
import { expectedReturnForCombination } from "../src/loto/popularityCalibration";
import { createSeededRandom } from "../src/loto/random";
import type { Draw } from "../src/loto/types";

/**
 * ロト7 第707回 徹底検討（研究用・サイトには反映しない）。
 * 1) 過去706回の統計監査（偏り・ホット/コールド・前回数字の持ち越し）をウォークフォワードで検定
 * 2) 20口の組み合わせ設計: 「20口のうち少なくとも1口が当たる確率」を最大化（重なりを最小化）
 *    しつつ、人気度モデルで「当たった時に山分けされにくい」口だけを使う
 * 使用データは第706回まで。未来データは使わない。
 */

const TARGET_DRAW = 707;
const TICKETS = 20;
const N = 37;
const PICK = 7;

type Mask = { lo: number; hi: number };
function toMask(nums: number[]): Mask {
  let lo = 0;
  let hi = 0;
  for (const n of nums) {
    if (n <= 31) lo |= 1 << (n - 1);
    else hi |= 1 << (n - 32);
  }
  return { lo: lo >>> 0, hi };
}
function pop(x: number): number {
  x = x - ((x >>> 1) & 0x55555555);
  x = (x & 0x33333333) + ((x >>> 2) & 0x33333333);
  return (((x + (x >>> 4)) & 0x0f0f0f0f) * 0x01010101) >>> 24;
}
function tierOf(t: Mask, mainLo: number, mainHi: number, bLo: number, bHi: number): number {
  const m = pop((t.lo & mainLo) >>> 0) + pop(t.hi & mainHi);
  if (m < 3) return 0;
  const b = pop((t.lo & bLo) >>> 0) + pop(t.hi & bHi);
  if (m === 7) return 1;
  if (m === 6) return b >= 1 ? 2 : 3;
  if (m === 5) return 4;
  if (m === 4) return 5;
  return b >= 1 ? 6 : 0;
}

type Sample = { mLo: Int32Array; mHi: Int32Array; bLo: Int32Array; bHi: Int32Array; size: number };
function sampleDraws(size: number, seed: number): Sample {
  const r = createSeededRandom(seed);
  const s: Sample = { mLo: new Int32Array(size), mHi: new Int32Array(size), bLo: new Int32Array(size), bHi: new Int32Array(size), size };
  const pool = Array.from({ length: N }, (_, i) => i + 1);
  for (let d = 0; d < size; d++) {
    for (let i = 0; i < 9; i++) {
      const j = i + Math.floor(r() * (N - i));
      [pool[i], pool[j]] = [pool[j], pool[i]];
    }
    const mm = toMask(pool.slice(0, 7));
    const bm = toMask(pool.slice(7, 9));
    s.mLo[d] = mm.lo; s.mHi[d] = mm.hi; s.bLo[d] = bm.lo; s.bHi[d] = bm.hi;
  }
  return s;
}
function winVector(t: number[], s: Sample, maxTier = 6): Uint8Array {
  const m = toMask(t);
  const v = new Uint8Array(s.size);
  for (let d = 0; d < s.size; d++) {
    const tier = tierOf(m, s.mLo[d], s.mHi[d], s.bLo[d], s.bHi[d]);
    v[d] = tier > 0 && tier <= maxTier ? 1 : 0;
  }
  return v;
}
function evaluateSet(tickets: number[][], s: Sample) {
  const any6 = new Uint8Array(s.size);
  const any5 = new Uint8Array(s.size);
  let wins = 0;
  for (const t of tickets) {
    const m = toMask(t);
    for (let d = 0; d < s.size; d++) {
      const tier = tierOf(m, s.mLo[d], s.mHi[d], s.bLo[d], s.bHi[d]);
      if (tier > 0) { any6[d] = 1; wins++; }
      if (tier > 0 && tier <= 5) any5[d] = 1;
    }
  }
  const sum = (a: Uint8Array) => a.reduce((x, y) => x + y, 0);
  return { pAny: sum(any6) / s.size, pAny5: sum(any5) / s.size, expWins: wins / s.size };
}

// ---------- 統計 ----------
function chiSquareP(chi: number, df: number): number {
  // Wilson–Hilferty 近似
  const z = (Math.cbrt(chi / df) - (1 - 2 / (9 * df))) / Math.sqrt(2 / (9 * df));
  return 0.5 * erfc(z / Math.SQRT2);
}
function erfc(x: number): number {
  const t = 1 / (1 + 0.5 * Math.abs(x));
  const y = t * Math.exp(-x * x - 1.26551223 + t * (1.00002368 + t * (0.37409196 + t * (0.09678418 + t * (-0.18628806 + t * (0.27886807 + t * (-1.13520398 + t * (1.48851587 + t * (-0.82215223 + t * 0.17087277)))))))));
  return x >= 0 ? y : 2 - y;
}
function normP2(z: number): number { return erfc(Math.abs(z) / Math.SQRT2); }

function frequencyChi(draws: Draw[]) {
  const c = new Array(N + 1).fill(0);
  draws.forEach((d) => d.mainNumbers.forEach((n) => c[n]++));
  const exp = (draws.length * PICK) / N;
  let chi = 0;
  for (let n = 1; n <= N; n++) chi += (c[n] - exp) ** 2 / exp;
  return { chi, p: chiSquareP(chi, N - 1), counts: c, exp };
}

// 7個中、指定集合 K 個との一致数（超幾何）の平均・分散
function hyper(K: number) {
  const mean = (PICK * K) / N;
  const v = PICK * (K / N) * ((N - K) / N) * ((N - PICK) / (N - 1));
  return { mean, v };
}

function walkForwardSignal(draws: Draw[], window: number, pickTop: (freq: number[], gap: number[]) => number[]) {
  let obs = 0, cnt = 0, mean = 0, v = 0;
  for (let t = window; t < draws.length; t++) {
    const freq = new Array(N + 1).fill(0);
    const gap = new Array(N + 1).fill(t);
    for (let k = t - window; k < t; k++) draws[k].mainNumbers.forEach((n) => freq[n]++);
    for (let k = 0; k < t; k++) draws[k].mainNumbers.forEach((n) => (gap[n] = t - 1 - k));
    const set = new Set(pickTop(freq, gap));
    obs += draws[t].mainNumbers.filter((n) => set.has(n)).length;
    const h = hyper(set.size);
    mean += h.mean; v += h.v; cnt++;
  }
  const z = (obs - mean) / Math.sqrt(v);
  return { draws: cnt, observedPerDraw: obs / cnt, expectedPerDraw: mean / cnt, z, p: normP2(z) };
}
const rankBy = (score: (n: number) => number, k: number) =>
  Array.from({ length: N }, (_, i) => i + 1).sort((a, b) => score(b) - score(a) || a - b).slice(0, k);

// ---------- main ----------
async function main(): Promise<void> {
  const all = JSON.parse(await readFile(path.join("data", "processed", "loto7_draws.json"), "utf8")) as Draw[];
  const hist = all.filter((d) => d.drawNumber < TARGET_DRAW).sort((a, b) => a.drawNumber - b.drawNumber);
  const last = hist.at(-1)!;
  const out: string[] = [];
  const log = (s = "") => { console.log(s); out.push(s); };

  log(`# ロト7 第${TARGET_DRAW}回 徹底検討 計算結果`);
  log(`データ: 第1回〜第${last.drawNumber}回（${last.drawDate}）、${hist.length}回分`);
  log();
  log("## A. 統計監査（未来データ不使用・ウォークフォワード）");
  const fAll = frequencyChi(hist);
  const fRecent = frequencyChi(hist.slice(-100));
  log(`- 全期間の出現回数の偏り: χ²=${fAll.chi.toFixed(1)}（自由度36）, p=${fAll.p.toFixed(3)}`);
  log(`- 直近100回の偏り: χ²=${fRecent.chi.toFixed(1)}, p=${fRecent.p.toFixed(3)}`);
  const tests: [string, number, (f: number[], g: number[]) => number[]][] = [
    ["直近50回のホット上位7個", 50, (f) => rankBy((n) => f[n], 7)],
    ["直近50回のコールド下位7個", 50, (f) => rankBy((n) => -f[n], 7)],
    ["直近20回のホット上位7個", 20, (f) => rankBy((n) => f[n], 7)],
    ["間隔が最も長い7個", 50, (_f, g) => rankBy((n) => g[n], 7)],
    ["前回の本数字7個（持ち越し）", 1, (_f, g) => rankBy((n) => -g[n], 7)]
  ];
  for (const [name, w, fn] of tests) {
    const r = walkForwardSignal(hist, w, fn);
    log(`- ${name}: 1回あたり一致 ${r.observedPerDraw.toFixed(3)}個（偶然の期待 ${r.expectedPerDraw.toFixed(3)}個）, z=${r.z.toFixed(2)}, p=${r.p.toFixed(3)}（${r.draws}回で検証）`);
  }
  const totalComb = 10295472;
  const winComb = { 1: 1, 2: 14, 3: 196, 4: 9135, 5: 142100, 6: 242550 };
  const winAll = Object.values(winComb).reduce((a, b) => a + b, 0);
  log(`- 1口の当せん確率（6等以上）: ${winAll}/${totalComb} = ${(100 * winAll / totalComb).toFixed(2)}%（約${Math.round(totalComb / winAll)}口に1口）`);
  log(`  内訳: 5等以上 ${(100 * (winAll - winComb[6]) / totalComb).toFixed(2)}%, 6等 ${(100 * winComb[6] / totalComb).toFixed(2)}%`);

  // 直近の参考買い目の成績（第704回10口）
  log();
  log("## B. 前回の参考買い目の結果");
  const h703 = hist.filter((d) => d.drawNumber <= 703);
  const t704 = generateTickets(h703, { game: "loto7", strategy: "smart_mix", ticketCount: 10, seed: 20261120, candidateTuningMode: "light", randomStrength: 50, highReturnStrength: 50 });
  const d704 = hist.find((d) => d.drawNumber === 704)!;
  const md = toMask(d704.mainNumbers), bd = toMask(d704.bonusNumbers);
  const tiers = t704.map((t) => tierOf(toMask(t.numbers), md.lo, md.hi, bd.lo, bd.hi));
  const hits = t704.map((t) => t.numbers.filter((n) => d704.mainNumbers.includes(n)).length);
  log(`- 第704回 10口: 当せん ${tiers.filter((x) => x > 0).length}口（本数字一致数: ${hits.join(", ")}）`);
  log(`- 10口で1口以上当たる確率は理論上 約${(100 * (1 - (1 - winAll / totalComb) ** 10)).toFixed(0)}%。外れても異常ではない`);

  // ---------- C. 人気度 ----------
  log();
  log("## C. 山分けされにくさ（人気度モデル）");
  const model = buildPopularityModel("loto7", hist);
  if (!model.calibrated) throw new Error("calibrated popularity unavailable");
  const ret = (t: number[]) => expectedReturnForCombination("loto7", t, model.calibrated!, model.prizeBaselines, model.ticketVolume);
  const rr = createSeededRandom(707);
  const randTicket = () => {
    const s = new Set<number>();
    while (s.size < PICK) s.add(1 + Math.floor(rr() * N));
    return [...s].sort((a, b) => a - b);
  };
  const randRatios = Array.from({ length: 5000 }, () => ret(randTicket()).returnRatio).sort((a, b) => a - b);
  const q = (p: number) => randRatios[Math.floor(p * (randRatios.length - 1))];
  const pct = (x: number) => randRatios.findIndex((v) => v >= x) / randRatios.length;
  log(`- 推定販売口数: 約${Math.round(model.ticketVolume).toLocaleString()}口`);
  log(`- ランダムな1口の期待払戻率: 5%点 ${q(0.05).toFixed(3)} / 中央 ${q(0.5).toFixed(3)} / 95%点 ${q(0.95).toFixed(3)}`);
  const popRank = [...model.numberPopularity.entries()].sort((a, b) => a[1] - b[1]);
  log(`- 選ばれにくい数字（推定）: ${popRank.slice(0, 10).map(([n]) => n).join(", ")}`);
  log(`- 選ばれやすい数字（推定）: ${popRank.slice(-10).reverse().map(([n]) => n).join(", ")}`);

  // ---------- D. 20口の設計 ----------
  const prev = new Set(last.mainNumbers);
  const minRatio = q(0.7); // ランダムな口の上位30%以内の払戻率だけ使う
  const isOk = (t: number[]) => {
    const s = [...t].sort((a, b) => a - b);
    if (s.filter((n) => n >= 32).length < 1) return false; // 全部31以下は誕生日型
    if (s.filter((n) => prev.has(n)).length > 2) return false; // 前回数字の追いかけ買いと重なる
    let run = 1;
    for (let i = 1; i < s.length; i++) { run = s[i] === s[i - 1] + 1 ? run + 1 : 1; if (run >= 3) return false; }
    const diffs = new Set(s.slice(1).map((v, i) => v - s[i]));
    if (diffs.size <= 2) return false; // 等差・規則的な並び
    const sum = s.reduce((a, b) => a + b, 0);
    if (sum < 100 || sum > 166) return false; // 合計の中央帯（理論の中央付近±約1.4σ）
    return ret(s).returnRatio >= minRatio;
  };

  const train = sampleDraws(40000, 20261211);
  const rnd = createSeededRandom(911);
  const pickValid = () => { for (;;) { const t = randTicket(); if (isOk(t)) return t; } };
  // 初期解: 数字の使用回数が均等になるよう貪欲に
  let state = Array.from({ length: TICKETS }, pickValid);
  const vec = state.map((t) => winVector(t, train));
  const cover = new Int16Array(train.size);
  vec.forEach((v) => v.forEach((x, d) => (cover[d] += x)));
  let covered = cover.reduce((a, c) => a + (c > 0 ? 1 : 0), 0);
  const ratioSum = () => state.reduce((a, t) => a + ret(t).returnRatio, 0) / TICKETS;
  const LAMBDA = 0.15 * train.size; // 払戻率 +0.01 ≒ 被覆 +0.15%
  let score = covered + LAMBDA * ratioSum();
  const ITER = 200000;
  for (let it = 0; it < ITER; it++) {
    const temp = 40 * (1 - it / ITER) + 0.5;
    const i = Math.floor(rnd() * TICKETS);
    const t = [...state[i]];
    const j = Math.floor(rnd() * PICK);
    let nn = 1 + Math.floor(rnd() * N);
    while (t.includes(nn)) nn = 1 + Math.floor(rnd() * N);
    t[j] = nn;
    t.sort((a, b) => a - b);
    if (!isOk(t)) continue;
    const key = t.join("-");
    if (state.some((s, k) => k !== i && s.join("-") === key)) continue;
    const nv = winVector(t, train);
    let delta = 0;
    const ov = vec[i];
    for (let d = 0; d < train.size; d++) {
      if (ov[d] === nv[d]) continue;
      const c = cover[d];
      if (ov[d] && c === 1) delta--;
      else if (nv[d] && c === 0) delta++;
    }
    const oldR = ret(state[i]).returnRatio, newR = ret(t).returnRatio;
    const dScore = delta + (LAMBDA * (newR - oldR)) / TICKETS;
    if (dScore >= 0 || rnd() < Math.exp(dScore / temp)) {
      for (let d = 0; d < train.size; d++) cover[d] += nv[d] - ov[d];
      covered += delta; vec[i] = nv; state[i] = t; score += dScore;
    }
  }
  state.sort((a, b) => a[0] - b[0] || a[1] - b[1]);

  // ---------- E. 新しい乱数で検証（過学習チェック） ----------
  const test = sampleDraws(200000, 777);
  const oldTwenty = generateTickets(hist, { game: "loto7", strategy: "smart_mix", ticketCount: 20, seed: 20261211, candidateTuningMode: "light", randomStrength: 50, highReturnStrength: 50 }).map((t) => [...t.numbers].sort((a, b) => a - b));
  const randSets: ReturnType<typeof evaluateSet>[] = [];
  for (let k = 0; k < 30; k++) randSets.push(evaluateSet(Array.from({ length: TICKETS }, randTicket), test));
  const avg = (f: (x: ReturnType<typeof evaluateSet>) => number) => randSets.reduce((a, x) => a + f(x), 0) / randSets.length;
  const eNew = evaluateSet(state, test), eOld = evaluateSet(oldTwenty, test);
  const meanR = (ts: number[][]) => ts.reduce((a, t) => a + ret(t).returnRatio, 0) / ts.length;
  const indep = 1 - (1 - winAll / totalComb) ** TICKETS;
  log();
  log("## D. 20口の比較（新しい乱数20万回の抽せんで検証）");
  log("| 買い方 | 1口以上当たる確率 | 5等以上が1口以上 | 当せん口数の期待値 | 平均払戻率 |");
  log("|---|---|---|---|---|");
  log(`| 今回の最適化20口 | ${(100 * eNew.pAny).toFixed(1)}% | ${(100 * eNew.pAny5).toFixed(1)}% | ${eNew.expWins.toFixed(3)} | ${meanR(state).toFixed(3)} |`);
  log(`| 先ほどの20口 | ${(100 * eOld.pAny).toFixed(1)}% | ${(100 * eOld.pAny5).toFixed(1)}% | ${eOld.expWins.toFixed(3)} | ${meanR(oldTwenty).toFixed(3)} |`);
  log(`| ランダム20口（30組の平均） | ${(100 * avg((x) => x.pAny)).toFixed(1)}% | ${(100 * avg((x) => x.pAny5)).toFixed(1)}% | ${avg((x) => x.expWins).toFixed(3)} | ${q(0.5).toFixed(3)}（中央） |`);
  log(`| 参考: 独立と仮定した理論値 | ${(100 * indep).toFixed(1)}% | | ${(TICKETS * winAll / totalComb).toFixed(3)} | |`);

  log();
  log("## E. 第707回 20口（最適化結果）");
  const use = new Map<number, number>();
  state.forEach((t) => t.forEach((n) => use.set(n, (use.get(n) ?? 0) + 1)));
  let maxPair = 0;
  for (let a = 0; a < TICKETS; a++) for (let b = a + 1; b < TICKETS; b++) maxPair = Math.max(maxPair, state[a].filter((n) => state[b].includes(n)).length);
  log("| # | 数字 | 合計 | 奇数 | 32以上 | 前回数字 | 払戻率 | 払戻率の順位(ランダム比) | 1等の同時当せん者見込み |");
  log("|---|---|---|---|---|---|---|---|---|");
  state.forEach((t, i) => {
    const r = ret(t);
    log(`| ${i + 1} | ${t.map((n) => String(n).padStart(2, "0")).join(" ")} | ${t.reduce((a, b) => a + b, 0)} | ${t.filter((n) => n % 2).length} | ${t.filter((n) => n >= 32).length} | ${t.filter((n) => prev.has(n)).length} | ${r.returnRatio.toFixed(3)} | 上位${(100 * (1 - pct(r.returnRatio))).toFixed(0)}% | ${r.expectedCoWinners.toFixed(2)}人 |`);
  });
  log();
  log(`- 使った数字: ${use.size}/37、1つの数字の使用回数 ${Math.min(...use.values())}〜${Math.max(...use.values())}回`);
  log(`- 2口の間で共通する数字は最大 ${maxPair}個`);
  await writeFile(path.join("docs", "research", "2026-12-11_loto7-707-deep-analysis.md"), out.join("\n") + "\n", "utf8");
}
main();
