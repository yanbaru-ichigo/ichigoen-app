/* 去年との比較。今年は予約の人数、去年は手帳の実績（past_daysテーブル）を使う */
const WD = ["日", "月", "火", "水", "木", "金", "土"];

const toDate = (iso) => new Date(`${iso}T00:00:00Z`);
const addDays = (iso, n) => new Date(toDate(iso).getTime() + n * 86400000).toISOString().slice(0, 10);
const md = (iso) => `${Number(iso.slice(5, 7))}/${Number(iso.slice(8))}`;
const label = (iso) => `${Number(iso.slice(5, 7))}月${Number(iso.slice(8))}日（${WD[toDate(iso).getUTCDay()]}）`;
const mondayOf = (iso) => addDays(iso, -((toDate(iso).getUTCDay() + 6) % 7));
const num = (n) => n.toLocaleString("ja-JP");

/* シーズンは9月〜翌8月。2026-12-31も2027-03-01も「2026」 */
export const seasonOf = (iso) => Number(iso.slice(0, 4)) - (Number(iso.slice(5, 7)) >= 9 ? 0 : 1);
export const seasonStart = (year) => `${year}-09-01`;
const inSeason = (y, m) => {
  return `${m >= 9 ? y : y + 1}-${String(m).padStart(2, "0")}`;
};

// 2025-26シーズンは手帳の記録が全日そろっている（それ以降は、実績が無い日は予約の人数）
const NOTEBOOK_SEASON = 2025;

/* 日ごとの合計 { "2026-01-03": { people, sales } } */
function byDay(rows, sales) {
  const days = {};
  for (const r of rows) {
    const d = (days[r.date] ||= { people: 0, sales: 0 });
    d.people += r.people || 0;
    d.sales += r[sales] || 0;
  }
  return days;
}

const sum = (days, ok) => Object.entries(days).filter(([d]) => ok(d))
  .reduce((a, [, v]) => ({ people: a.people + v.people, sales: a.sales + v.sales, days: a.days + (v.people ? 1 : 0) }), { people: 0, sales: 0, days: 0 });

const rate = (now, before) => (before ? `（去年の${Math.round((now / before) * 100)}%）` : "");
const pair = (now, before) => `今年　${num(now.people)}人　${num(now.sales)}円\n去年　${num(before.people)}人　${num(before.sales)}円\n${rate(now.people, before.people)}`.trim();

export const COMPARE_BUTTONS = ["月別で比較", "週別で比較", "曜日別で比較"];
export const COMPARE_WORD = /去年|昨年|前年|比較|比べ|くらべ|曜日別|曜日ごと|週別|週ごと|月別|月ごと/;

/* past: {date, people, sales} の配列。reservations: 去年のシーズン以降の有効な予約 */
export function compareText(text, { past, reservations, today }) {
  const t = text.normalize("NFKC");
  const year = seasonOf(today);
  const booked = byDay(reservations, "total");
  const actual = byDay(past, "sales");
  const pick = (days, y) => Object.fromEntries(Object.entries(days).filter(([d]) => seasonOf(d) === y));
  // そのシーズンの日ごとの数字。実績がある日は、予約より実績を使う
  const season = (y) => (y === NOTEBOOK_SEASON ? pick(actual, y) : { ...pick(booked, y), ...pick(actual, y) });
  const now = season(year);
  const before = season(year - 1);
  if (!Object.keys(before).length) return "去年のデータがまだ登録されていません。";
  const entered = Object.keys(pick(actual, year)).length;
  const note = [
    entered ? `※今年は、実績を入れた${entered}日は実績、ほかの日は予約の人数です。` : "※今年は予約の人数です（飛び込みは含みません）。",
    year - 1 === NOTEBOOK_SEASON ? "去年は実際の来園人数です。" : "",
  ].join("");

  const day = t.match(/(\d{1,2})\s*(?:\/|月)\s*(\d{1,2})/);
  const monthWord = !day && t.match(/(今月|来月|(\d{1,2})月(?!別|ご))/);
  const thisMonth = Number(today.slice(5, 7));
  const m = monthWord && (monthWord[1] === "今月" ? thisMonth : monthWord[1] === "来月" ? (thisMonth % 12) + 1 : Number(monthWord[2]));
  const month = m >= 1 && m <= 12 ? inSeason(year, m) : null;
  const lastMonth = month && `${Number(month.slice(0, 4)) - 1}${month.slice(4)}`;
  const scope = month ? `${m}月の` : "";

  if (/曜日/.test(t)) {
    const lines = [0, 2, 3, 4, 6, 1, 5].map((w) => {
      const on = (d, prefix) => toDate(d).getUTCDay() === w && (!prefix || d.startsWith(prefix));
      const a = sum(now, (d) => d <= today && on(d, month));
      const b = sum(before, (d) => on(d, lastMonth));
      if (!a.days && !b.days) return null;
      const avg = (x) => (x.days ? `平均${num(Math.round(x.people / x.days))}人（${x.days}日で${num(x.people)}人）` : "まだありません");
      return `■${WD[w]}曜\n今年　${avg(a)}\n去年　${avg(b)}`;
    }).filter(Boolean);
    return `📊 ${scope}曜日別の比較\n\n${lines.join("\n")}\n\n${note}\n今年は今日までの分です。`;
  }

  if (/週別|週ごと/.test(t)) {
    const weeks = new Set([
      ...Object.keys(now).map(mondayOf),
      ...Object.keys(before).map((d) => mondayOf(addDays(d, 364))),
    ]);
    const lines = [...weeks].sort()
      .filter((w) => !month || w.startsWith(month) || addDays(w, 6).startsWith(month))
      .map((w) => {
        const a = sum(now, (d) => d >= w && d <= addDays(w, 6));
        const b = sum(before, (d) => d >= addDays(w, -364) && d <= addDays(w, -358));
        return `${md(w)}〜　${num(a.people)}人／${num(b.people)}人`;
      });
    return `📊 ${scope}週別の比較（人数）\n週（月曜から）　今年／去年\n\n${lines.join("\n") || "データがありません。"}\n\n${note}\nこれからの週は、予約が増えると変わります。`;
  }

  if (/月別|月ごと/.test(t)) {
    const months = [9, 10, 11, 12, 1, 2, 3, 4, 5, 6, 7, 8].map((n) => {
      const key = inSeason(year, n);
      const a = sum(now, (d) => d.startsWith(key));
      const b = sum(before, (d) => d.startsWith(`${Number(key.slice(0, 4)) - 1}${key.slice(4)}`));
      return a.people || b.people ? { n, a, b } : null;
    }).filter(Boolean);
    const total = (k) => months.reduce((s, x) => s + x[k].people, 0);
    return `📊 月別の比較（人数）\n　　今年／去年\n\n${months.map((x) => `${x.n}月　${num(x.a.people)}人／${num(x.b.people)}人`).join("\n")}\n\n合計　${num(total("a"))}人／${num(total("b"))}人\n\n${note}\n今月から先の今年の数字は、これからも増えます。`;
  }

  // 1日の比較は、曜日をそろえて364日前と比べる
  const relative = /明日|あした/.test(t) ? 1 : /昨日|きのう/.test(t) ? -1 : /今日|本日/.test(t) ? 0 : null;
  const date = day ? `${inSeason(year, Number(day[1]))}-${day[2].padStart(2, "0")}` : relative != null ? addDays(today, relative) : null;
  if (date) {
    const old = addDays(date, -364);
    return `📊 ${label(date)}\n去年は${label(old)}と比べます（同じ曜日）\n\n${pair(sum(now, (d) => d === date), sum(before, (d) => d === old))}\n\n${note}`;
  }

  if (/今週|来週/.test(t)) {
    const w = addDays(mondayOf(today), /来週/.test(t) ? 7 : 0);
    return `📊 ${md(w)}〜${md(addDays(w, 6))}の週\n\n${pair(sum(now, (d) => d >= w && d <= addDays(w, 6)), sum(before, (d) => d >= addDays(w, -364) && d <= addDays(w, -358)))}\n\n${note}`;
  }

  if (month) {
    return `📊 ${m}月\n\n${pair(sum(now, (d) => d.startsWith(month)), sum(before, (d) => d.startsWith(lastMonth)))}\n\n${note}`;
  }

  const sameDay = `${Number(today.slice(0, 4)) - 1}${today.slice(4)}`;
  const block = (title, key) => `■${title}\n${pair(sum(now, (d) => d.startsWith(key)), sum(before, (d) => d.startsWith(`${Number(key.slice(0, 4)) - 1}${key.slice(4)}`)))}`;
  const next = addDays(`${today.slice(0, 7)}-28`, 4).slice(0, 7);
  return [
    "📊 去年との比較",
    `■今日まで（去年の同じ日まで）\n${pair(sum(now, (d) => d <= today), sum(before, (d) => d <= sameDay))}`,
    block(`${thisMonth}月全体`, today.slice(0, 7)),
    block(`${Number(next.slice(5))}月全体（今年は予約受付中）`, next),
    note,
  ].join("\n\n");
}
