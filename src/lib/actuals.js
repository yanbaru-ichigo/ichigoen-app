/* 閉園後の実績入力（LINE）。実際に来た合計を past_days に記録する */
import { PRICES } from "./prices.js";
import { seasonOf } from "./compare.js";

const WD = ["日", "月", "火", "水", "木", "金", "土"];
const CATS = [["adult", "大人"], ["elem", "小学生"], ["senior", "シニア"], ["child", "幼児"]];
const KEYS = { 大人: "adult", おとな: "adult", 小学生: "elem", 小学: "elem", シニア: "senior", 幼児: "child" };
const COUNT = /(大人|おとな|小学生|小学|シニア|幼児)\s*(?:が|は)?\s*(\d{1,4})\s*(?:人|名)?/g;
const SALES = /(?:売上げ?|売り上げ|金額)\s*(?:が|は|:)?\s*¥?\s*(\d[\d,]*)\s*円?/;
export const ACTUAL_WORD = /実績/;

const toDate = (iso) => new Date(`${iso}T00:00:00Z`);
const addDays = (iso, n) => new Date(toDate(iso).getTime() + n * 86400000).toISOString().slice(0, 10);
const label = (iso) => `${Number(iso.slice(5, 7))}月${Number(iso.slice(8))}日（${WD[toDate(iso).getUTCDay()]}）`;
const num = (n) => n.toLocaleString("ja-JP");
const pad = (n) => String(n).padStart(2, "0");

/* 実績は過去の日の話なので、月日は今シーズンの中で読む */
function readDate(t, today) {
  if (/一昨日|おととい/.test(t)) return addDays(today, -2);
  if (/昨日|きのう/.test(t)) return addDays(today, -1);
  if (/今日|本日/.test(t)) return today;
  const md = t.match(/(\d{1,2})\s*(?:\/|月)\s*(\d{1,2})/);
  if (md) {
    const year = seasonOf(today) + (Number(md[1]) >= 9 ? 0 : 1);
    const iso = `${year}-${pad(md[1])}-${pad(md[2])}`;
    return Number.isNaN(Date.parse(iso)) || addDays(iso, 0) !== iso ? null : iso;
  }
  const d = t.match(/(\d{1,2})日/);
  if (!d) return null;
  for (let back = 0; back < 62; back++) {
    const iso = addDays(today, -back);
    if (Number(iso.slice(8)) === Number(d[1])) return iso;
  }
  return null;
}

export function readActual(text, today) {
  const got = {};
  let t = ` ${text.normalize("NFKC")} `;
  const sales = t.match(SALES);
  if (sales) { got.sales = Number(sales[1].replace(/,/g, "")); t = t.replace(sales[0], " "); }
  const counts = { adult: 0, elem: 0, senior: 0, child: 0 };
  let given = false;
  t = t.replace(COUNT, (_, word, n) => { counts[KEYS[word]] += Number(n); given = true; return " "; });
  if (!given && /(?:実績は?\s*|^\s*)0\s*(?:人|名)?\s*$/.test(t)) given = true; // 「実績 0」＝来園なし
  if (given) got.counts = counts;
  const date = readDate(t, today);
  if (date) got.date = date;
  return got;
}

const peopleOf = (c) => CATS.reduce((s, [k]) => s + c[k], 0);
const priceOf = (c) => CATS.reduce((s, [k]) => s + c[k] * PRICES[k], 0);
const countText = (c) => CATS.filter(([k]) => c[k]).map(([k, name]) => `${name}${c[k]}`).join("・") || "来園なし";

export function actualFlow(text, state, { reservations, past = [], today }) {
  const got = readActual(text, today);
  const s = { ...(state?.intent === "actual" ? state : { intent: "actual" }), ...got };
  delete s.stage;
  s.date ||= today;
  const ask = (reply) => ({ reply, buttons: ["やめる"], state: s });
  if (s.date > today) {
    delete s.date;
    return ask("先の日の実績は入力できません。日付を送ってください（例：今日、昨日、1/3）。");
  }
  const old = past.find((r) => r.date === s.date);
  if (!s.counts) {
    const now = old ? `登録済み：${old.people}人　${num(old.sales)}円\n直す場合は、人数を送り直してください。` : "人数を送ってください。";
    return ask(`${label(s.date)}の実績\n${now}\n（例：大人20 小学生3 幼児2）`);
  }

  const row = { date: s.date, ...s.counts, people: peopleOf(s.counts), sales: s.sales ?? priceOf(s.counts) };
  const booked = reservations.filter((r) => r.status === "active" && r.date === s.date).reduce((n, r) => n + r.people, 0);
  const diff = row.people - booked;
  const summary = `${label(s.date)}の実績\n${countText(s.counts)}　${row.people}人\n${num(row.sales)}円`;
  return {
    reply: [
      summary,
      `（予約は${booked}人 → ${diff > 0 ? "＋" : diff < 0 ? "－" : "±"}${Math.abs(diff)}人）`,
      old ? `※登録済みの実績（${old.people}人）を上書きします` : "",
      "登録しますか？",
    ].filter(Boolean).join("\n"),
    buttons: ["はい", "いいえ"],
    state: { ...s, stage: "confirm", row, summary },
  };
}
