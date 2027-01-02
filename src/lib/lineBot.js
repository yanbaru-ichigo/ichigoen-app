/* LINE予約係：話しかけられた言葉を読み取り、足りない点は聞き返し、確認してから営業設定を変える */
import { SLOTS, ALL_SLOTS, STAFF_SLOTS, INITIAL_ACTIVE_SLOTS, resolveDay, slotStatus, publicDayStatus } from "./availability.js";
import { PRICES } from "./prices.js";
import { PHONE_MARK } from "./reception.js";
import { COMPARE_WORD } from "./compare.js";
import { ACTUAL_WORD, actualFlow, readActual } from "./actuals.js";

const MAX_DAYS = 93; // 一度に変更できるのは約3か月まで
const WD = ["日", "月", "火", "水", "木", "金", "土"];
const DATE_EXAMPLE = "（例：1/10、明日、10日、1/10〜1/20、1月全部）";

const HELP = `できること：
・「1/10の予約とめて」
・「1/10の11時は30人までOK」
・「明日の予約状況」
・「去年と比べてどう？」（月別・週別・曜日別）
・「今日の実績」（来園した人数を記録）
・「1/10を再開して」
・「この時間は営業にして」
・「明日の受付表」（PDF）
・「電話予約」（電話で受けた予約の登録）
・「管理画面」
日付や時間が足りないときは、こちらから聞きます。
途中でやめるときは「やめる」と送ってください。`;

/* ---------- 日付の道具（"YYYY-MM-DD"の文字列で扱う） ---------- */
const toDate = (iso) => new Date(`${iso}T00:00:00Z`);
const toIso = (d) => d.toISOString().slice(0, 10);
const addDays = (iso, n) => toIso(new Date(toDate(iso).getTime() + n * 86400000));
const makeIso = (y, m, d) => {
  const t = new Date(Date.UTC(y, m - 1, d));
  return t.getUTCMonth() === m - 1 && t.getUTCDate() === d ? toIso(t) : null;
};
const lastDay = (y, m) => new Date(Date.UTC(y, m, 0)).getUTCDate();
const label = (iso) => `${Number(iso.slice(5, 7))}月${Number(iso.slice(8))}日（${WD[toDate(iso).getUTCDay()]}）`;
const rangeDates = (from, to) => {
  const list = [];
  for (let d = from; d <= to && list.length <= MAX_DAYS; d = addDays(d, 1)) list.push(d);
  return list;
};

const DAY_TOKEN = "(今日|本日|明日|あした|明後日|あさって|\\d{1,2}\\s*/\\s*\\d{1,2}|\\d{1,2}月\\d{1,2}日?|\\d{1,2}日)";

function readDay(token, today, base) {
  const [ty, tm] = today.split("-").map(Number);
  if (/今日|本日/.test(token)) return today;
  if (/明日|あした/.test(token)) return addDays(today, 1);
  if (/明後日|あさって/.test(token)) return addDays(today, 2);
  let m = token.match(/(\d{1,2})\s*(?:\/|月)\s*(\d{1,2})/);
  if (m) {
    const iso = makeIso(ty, +m[1], +m[2]);
    return iso && iso >= today ? iso : makeIso(ty + 1, +m[1], +m[2]);
  }
  m = token.match(/(\d{1,2})/);
  if (!m) return null;
  const [by, bm] = base ? base.split("-").map(Number) : [ty, tm];
  const iso = makeIso(by, bm, +m[1]);
  if (iso && iso >= (base || today)) return iso;
  return makeIso(bm === 12 ? by + 1 : by, bm === 12 ? 1 : bm + 1, +m[1]);
}

function readMonth(y, m, today) {
  if (m < 1 || m > 12) return {};
  const year = makeIso(y, m, lastDay(y, m)) < today ? y + 1 : y;
  const first = makeIso(year, m, 1);
  return { from: first < today ? today : first, to: makeIso(year, m, lastDay(year, m)) };
}

/* ---------- 言葉の読み取り ---------- */
/* 「2月1日月曜日から」「2/1(月)」の曜日は読み飛ばす。残ると期間がつながらない */
const dropWeekday = (t) => t.replace(/(\d{1,2}\/\d{1,2}|\d{1,2}月\d{1,2}日|\d{1,2}日|今日|明日|明後日)\s*(?:\([日月火水木金土](?:曜日?)?\)|[日月火水木金土]曜日?)/g, "$1");
/* 「2月と3月」「2月から3月末まで」「2・3月」のような、月から月まで */
const MONTH_SEP = "(から|〜|~|-|ー|と|・|,|、)";
const MONTH_RANGE = new RegExp(`(?<![\\/\\d])(\\d{1,2})\\s*(?:月(?:いっぱい|全部)?\\s*${MONTH_SEP}?|${MONTH_SEP})\\s*(\\d{1,2})月(?!\\s*\\d)(?:末日?)?(?:まで)?(?:いっぱい|全部|全て|すべて|全体|中)?`);

function readMonthRange(m1, m2, sep, today) {
  if (m1 < 1 || m1 > 12 || m2 < 1 || m2 > 12) return null;
  // 「と」などで並べた場合は、続きの月だけ（「2月と4月」に3月を含めない）
  if (!/から|〜|~|-|ー/.test(sep || "") && m2 !== (m1 % 12) + 1) return null;
  const { to } = readMonth(Number(today.slice(0, 4)), m2, today);
  const from = makeIso(Number(to.slice(0, 4)) - (m1 > m2 ? 1 : 0), m1, 1);
  return { from: from < today ? today : from, to };
}
export function parse(text, today) {
  let t = dropWeekday(text.normalize("NFKC").trim());
  const p = {};
  const take = (re) => {
    const m = t.match(re);
    if (m) t = t.replace(m[0], " ");
    return m;
  };

  if (/使い方|ヘルプ|help/i.test(t)) p.intent = "help";
  else if (/受付表|受け付け表|受付票|受付シート|PDF/i.test(t)) p.intent = "sheet";
  else if (/管理(者)?(画面|ページ)/.test(t)) p.intent = "admin";
  else if (COMPARE_WORD.test(t)) p.intent = "compare";
  else if (ACTUAL_WORD.test(t)) p.intent = "actual";
  else if (/状況|何人|何名|何組|予約(を|は)?(教|見|確認)/.test(t)) p.intent = "status";
  else if (/再開|解除|営業(に|して|する)|開けて|あけて/.test(t)) p.intent = "reopen";
  else if (/定員|\d+\s*(人|名)/.test(t)) p.intent = "capacity";
  else if (/止|とめ|ストップ|stop|停止|休み|休園|休業|閉め|しめて|中止|クローズ/i.test(t)) p.intent = "stop";

  const num = take(/(\d+)\s*(人|名)/);
  if (num) p.capacity = Number(num[1]);

  // 「1日の合計」「1日全体」は日付の1日ではないので先に取り除く
  if (take(/(?<![月\/\d])(1日|一日)\s*の?\s*(合計|全体|全部)|合計|全体で/)) p.scope = "day";
  if (take(/各時間|どの時間も?|毎時間?/)) p.scope = "each";
  if (take(/終日|全日|(?<![月\/\d])(1日|一日)中|全時間|全部の時間|まるごと/)) p.slot = "all";

  const [ty, tm] = today.split("-").map(Number);
  const months = take(MONTH_RANGE);
  if (!months) t = t.replace(/(\d{1,2})月末日?/g, (all, m) => {
    const { to } = readMonth(ty, Number(m), today);
    return to ? `${Number(m)}/${Number(to.slice(8))}` : all;
  });
  const range = !months && take(new RegExp(`${DAY_TOKEN}\\s*(?:から|〜|~|-|ー)\\s*${DAY_TOKEN.slice(0, -1)}|\\d{1,2})(?:まで)?`));
  const month = !months && !range && take(/(今月|来月|(\d{1,2})月(?!\s*\d))(いっぱい|全部|全て|すべて|全体|中)?/);
  const single = !months && !range && !month && take(new RegExp(DAY_TOKEN));
  if (months) {
    Object.assign(p, readMonthRange(Number(months[1]), Number(months[4]), months[2] || months[3], today) || { unclear: true });
  } else if (range) {
    p.from = readDay(range[1], today);
    p.to = p.from && readDay(range[2], today, p.from);
  } else if (month) {
    const m = month[1] === "今月" ? tm : month[1] === "来月" ? (tm % 12) + 1 : Number(month[2]);
    Object.assign(p, readMonth(month[1] === "来月" && tm === 12 ? ty + 1 : ty, m, today));
  } else if (single) {
    p.from = p.to = readDay(single[1], today);
  }
  // 読み取れていない日付が残っていたら、一部だけで決めつけずに聞き返す
  if (new RegExp(`${DAY_TOKEN}|\\d{1,2}月|今月|来月`).test(t)) p.unclear = true;
  if (p.unclear || !p.from || !p.to) { delete p.from; delete p.to; }

  const time = take(/(\d{1,2})\s*(?::\s*(\d{2})|時\s*(半)?)/);
  if (time) {
    let h = Number(time[1]);
    if (h >= 1 && h <= 8) h += 12; // 「1時」は13時
    const slot = `${h}:${time[2] || (time[3] ? "30" : "00")}`;
    if (ALL_SLOTS.includes(slot)) p.slot = slot;
    else p.badTime = slot;
  }
  if (!p.slot && !p.scope && /全体|全部/.test(t)) p.slot = "all";
  return p;
}

/* ---------- 変更内容の反映 ---------- */
export function applyCommand(cmd, settings) {
  const next = JSON.parse(JSON.stringify(settings));
  next.dateSettings ||= {};
  const active = next.activeSlots || INITIAL_ACTIVE_SLOTS;
  const many = cmd.from !== cmd.to; // 期間でまとめての操作
  for (const date of rangeDates(cmd.from, cmd.to)) {
    const ds = (next.dateSettings[date] ||= {});
    const slotOf = (s) => {
      ds.slots ||= {};
      return (ds.slots[s] ||= { mode: "default" });
    };
    const setMode = (s, mode) => {
      const x = slotOf(s);
      x.mode = mode;
      delete x.closed;
    };
    if (cmd.intent === "stop") {
      if (cmd.slot === "all") { ds.closedAll = true; delete ds.openOverride; }
      else setMode(cmd.slot, "closed");
    } else if (cmd.intent === "reopen") {
      const { dayClosed, weekdayClosed } = resolveDay(date, next);
      const stopped = (x) => x && (x.mode === "closed" || x.closed);
      if (cmd.slot === "all") {
        delete ds.closedAll;
        // 期間で再開するときは、定休日は開けない（停止の指定を消すだけ）。1日だけ指定したときは開ける
        if (weekdayClosed && !many) ds.openOverride = true;
        for (const [s, x] of Object.entries(ds.slots || {})) {
          if (stopped(x)) setMode(s, "default");
        }
      } else if (many && dayClosed) {
        // 期間で1つの時間を再開するとき、休みの日は休みのまま
        if (stopped(ds.slots?.[cmd.slot])) setMode(cmd.slot, "default");
      } else {
        delete ds.closedAll;
        if (weekdayClosed) ds.openOverride = true;
        // 休園日に1つの時間だけ開けるときは、他の時間は閉めたままにする
        if (dayClosed) for (const s of ALL_SLOTS) setMode(s, "closed");
        setMode(cmd.slot, "open");
      }
    } else if (cmd.intent === "capacity") {
      if (cmd.scope === "day") ds.dayCapacity = cmd.capacity;
      else for (const s of cmd.scope === "each" ? ALL_SLOTS : [cmd.slot]) slotOf(s).capacity = cmd.capacity;
    }
    // 中身が無くなった設定は残さない（管理画面の「個別設定」に出ないように）
    for (const [s, x] of Object.entries(ds.slots || {})) {
      if ((!x.mode || x.mode === "default") && (x.capacity == null || x.capacity === "") && !x.closed) delete ds.slots[s];
    }
    if (ds.slots && !Object.keys(ds.slots).length) delete ds.slots;
    if (!Object.keys(ds).length) delete next.dateSettings[date];
  }
  return next;
}

/* ---------- 返事の文章 ---------- */
const periodText = (c) => (c.from === c.to ? label(c.from) : `${label(c.from)}〜${label(c.to)}（${rangeDates(c.from, c.to).length}日間）`);
const inCommand = (r, c) => r.status === "active" && r.date >= c.from && r.date <= c.to && (!c.slot || c.slot === "all" || r.slot === c.slot);

function actionText(c) {
  if (c.intent === "stop") return c.slot === "all" ? "終日の受付を停止します。" : `${c.slot}の受付を停止します。`;
  if (c.intent === "reopen") return c.slot === "all" ? "受付を再開します（時間ごとの停止も解除します）。" : `${c.slot}を営業にします。`;
  if (c.scope === "day") return `1日の合計の定員を${c.capacity}人にします。`;
  if (c.scope === "each") return `各時間の定員を${c.capacity}人にします。`;
  return `${c.slot}の定員を${c.capacity}人にします。`;
}

function warnings(c, settings, reservations) {
  const list = [];
  const dates = rangeDates(c.from, c.to);
  const booked = reservations.filter((r) => inCommand(r, c));
  if (c.intent === "stop" && booked.length) {
    const people = booked.reduce((s, r) => s + r.people, 0);
    list.push(`※すでに予約が${booked.length}組（${people}人）あります。予約は残るので、必要ならお客様へ連絡してください。`);
  }
  if (c.intent === "reopen") {
    const days = dates.map((d) => resolveDay(d, settings));
    if (dates.length === 1) {
      if (c.slot !== "all" && days[0].dayClosed) list.push("※休園の日は、この時間だけを営業にします。");
    } else if (c.slot !== "all" && days.some((d) => d.dayClosed)) {
      list.push("※休みの日（定休日・終日停止の日）は、休みのままです。開けるときは1日ずつ送ってください。");
    } else if (days.some((d) => d.weekdayClosed && !d.ds?.openOverride)) {
      list.push("※定休日は休みのままです。開けるときは1日ずつ送ってください。");
    }
  }
  if (c.intent === "capacity") {
    const next = applyCommand(c, settings);
    const over = dates.some((d) => {
      const day = reservations.filter((r) => r.status === "active" && r.date === d);
      if (c.scope === "day") return day.reduce((s, r) => s + r.people, 0) > c.capacity;
      return (c.scope === "each" ? ALL_SLOTS : [c.slot]).some((s) => day.filter((r) => r.slot === s).reduce((n, r) => n + r.people, 0) > c.capacity);
    });
    if (over) list.push("※すでにこの人数より多い予約がある日があります（予約は残ります）。");
    const limit = c.scope !== "day" && dates.map((d) => resolveDay(d, next).dayCapacity).find((n) => n != null && n < c.capacity);
    if (limit != null && limit !== false) list.push(`※1日の合計の上限が${limit}人の日があるため、その人数までしか予約できません。`);
    if (c.scope === "slot" && dates.some((d) => slotStatus(d, c.slot, [], next).closed)) {
      list.push("※この時間は今、受付していません。受け付けるには「営業にして」と送ってください。");
    }
  }
  return list;
}

const CAT_NAMES = [["adult", "大人"], ["elem", "小学生"], ["senior", "シニア"], ["child", "幼児"]];
const sumBy = (list, f) => list.reduce((s, r) => s + (f(r) || 0), 0);
const catText = (list) => CAT_NAMES.map(([k, name]) => [name, sumBy(list, (r) => r.counts?.[k])])
  .filter(([, n]) => n).map(([name, n]) => `${name}${n}`).join("・");
const totalText = (list) => [
  `${list.length}組 ${sumBy(list, (r) => r.people)}人`,
  catText(list),
  `合計金額 ${sumBy(list, (r) => r.total).toLocaleString("ja-JP")}円`,
].filter(Boolean).join("\n");

function statusText(c, settings, reservations) {
  const dates = rangeDates(c.from, c.to);
  const booked = (d, slot) => reservations.filter((r) => r.status === "active" && r.date === d && (!slot || r.slot === slot));
  if (dates.length === 1) {
    const d = dates[0];
    const blocks = ALL_SLOTS.map((s) => ({ s, st: slotStatus(d, s, reservations, settings), list: booked(d, s) }))
      .filter((x) => (!x.st.closed && !STAFF_SLOTS.includes(x.s)) || x.list.length)
      .map((x) => `■${x.s}　${x.list.length}組 ${sumBy(x.list, (r) => r.people)}人${x.st.closed ? "（停止中）" : `（残り${x.st.remaining}人）`}`
        + (x.list.length ? `\n　${catText(x.list)}` : ""));
    if (!blocks.length) return `${label(d)}は休園です。`;
    return `${label(d)}の予約状況\n\n${blocks.join("\n")}\n\n【1日の合計】\n${totalText(booked(d))}`;
  }
  const lines = dates.filter((d) => booked(d).length)
    .map((d) => `${label(d)}　${booked(d).length}組 ${sumBy(booked(d), (r) => r.people)}人　${sumBy(booked(d), (r) => r.total).toLocaleString("ja-JP")}円`);
  const all = reservations.filter((r) => inCommand(r, c));
  return `${periodText(c)}の予約\n\n${lines.join("\n") || "予約はありません。"}\n\n【期間の合計】\n${totalText(all)}`;
}

/* 受付表。リンクはapi/line.jsで付ける */
function sheetReply(date, settings, reservations) {
  const day = reservations.filter((r) => r.status === "active" && r.date === date);
  if (!day.length && SLOTS.every((s) => slotStatus(date, s, [], settings).closed)) {
    return { reply: `${label(date)}は休園で、予約もありません。`, state: null };
  }
  return { reply: `${label(date)}の受付表です。\n予約：${day.length}組 ${sumBy(day, (r) => r.people)}人`, state: null, sheetDate: date };
}

/* ---------- 電話予約の登録 ---------- */
const PHONE_WORD = /電話(で)?(の)?(予約|受付)(を)?(登録|入力|追加)?(して|お願いします)?|予約(の)?(登録|追加)/;
const COUNT_WORD = /(大人|おとな|小学生|小学|シニア|幼児)\s*(?:が|は)?\s*(\d{1,3})\s*(?:人|名)?/g;
const COUNT_KEYS = { 大人: "adult", おとな: "adult", 小学生: "elem", 小学: "elem", シニア: "senior", 幼児: "child" };
const TEL = /0\d{1,4}[-ー‐−\s]?\d{1,4}[-ー‐−\s]?\d{3,4}/;
const peopleOf = (counts) => Object.values(counts).reduce((s, n) => s + n, 0);
const totalOf = (counts) => Object.entries(counts).reduce((s, [k, n]) => s + n * PRICES[k], 0);
const countText = (counts) => CAT_NAMES.filter(([k]) => counts[k]).map(([k, name]) => `${name}${counts[k]}`).join("・");

/* 文の中から、分かる項目をすべて拾う。残りは名前の候補 */
function readBooking(text, today, expect) {
  let t = ` ${dropWeekday(text)} `.replace(PHONE_WORD, " ");
  const got = {};
  const tel = t.match(TEL);
  if (tel) {
    const digits = tel[0].replace(/\D/g, "");
    if (digits.length === 10 || digits.length === 11) { got.phone = tel[0].trim().replace(/[ー‐−\s]/g, "-"); t = t.replace(tel[0], " "); }
  }
  const counts = {};
  t = t.replace(COUNT_WORD, (_, word, n) => { counts[COUNT_KEYS[word]] = (counts[COUNT_KEYS[word]] || 0) + Number(n); return " "; });
  if (peopleOf(counts)) got.counts = counts;
  const day = t.match(new RegExp(DAY_TOKEN));
  if (day) { got.date = readDay(day[1], today) || undefined; t = t.replace(day[0], " "); }
  const time = t.match(/(\d{1,2})\s*(?::\s*(\d{2})|時\s*(半)?)/) || (expect === "slot" && t.match(/^\s*(\d{1,2})()()\s*$/));
  if (time) {
    let h = Number(time[1]);
    if (h >= 1 && h <= 8) h += 12;
    const slot = `${h}:${time[2] || (time[3] ? "30" : "00")}`;
    if (ALL_SLOTS.includes(slot)) got.slot = slot;
    else got.badTime = slot;
    t = t.replace(time[0], " ");
  }
  got.rest = t.replace(/(^|\s)(名前は?|お名前は?|電話番号は?|で|の|を|に|は|から)(?=\s|$)/g, " ")
    .replace(/[、,。]/g, " ").replace(/\s+/g, " ").trim().replace(/\s*(様|さん)$/, "");
  return got;
}

/* 定員を何人超えるか（0以下なら枠に入る） */
function overBy(b, settings, reservations) {
  const st = slotStatus(b.date, b.slot, reservations, settings);
  const people = peopleOf(b.counts);
  const slot = st.booked + people - st.capacity;
  const day = st.dayCapacity != null ? st.dayBooked + people - st.dayCapacity : 0;
  return Math.max(0, slot, day);
}

function confirmBooking(b, settings, reservations) {
  const over = overBy(b, settings, reservations);
  const lines = [
    `${label(b.date)} ${b.slot}〜`,
    `${countText(b.counts)}（${peopleOf(b.counts)}人・${totalOf(b.counts).toLocaleString("ja-JP")}円）`,
    `${b.name} 様`,
    `電話 ${b.phone}`,
    "",
    over
      ? `⚠️当日の予約枠を${over}人超過しますが予約しますか？\nその場合は、この予約をもって${label(b.date)}の予約を終了といたします。`
      : "この内容で登録しますか？",
  ];
  return { reply: lines.join("\n"), buttons: ["はい", "いいえ"], state: { ...b, stage: "confirm", over } };
}

function phoneFlow(text, state, { settings, reservations, today }) {
  if (state?.stage === "confirm" && /^(はい|ok|おっけー?|お願い(します)?)[。!]?$/i.test(text)) {
    const b = { ...state };
    delete b.stage;
    delete b.over;
    if (overBy(b, settings, reservations) > state.over) return confirmBooking(b, settings, reservations); // 確認中に予約が増えた
    if (slotStatus(b.date, b.slot, reservations, settings).closed) return { reply: "この時間は受付が終了したため、登録していません。", state: null };
    return { reply: "登録します。", state: null, book: { ...b, over: state.over } };
  }

  const b = state ? { ...state } : { intent: "phone" };
  delete b.stage;
  delete b.over;
  const expect = state?.expect;
  delete b.expect;
  const ask = (field, reply, buttons = []) => ({ reply, buttons: [...buttons, "やめる"], state: { ...b, expect: field } });

  let note = "";
  if (expect === "name") {
    const name = text.replace(/^(お?名前は?)\s*/, "").replace(/\s*(様|さん)$/, "").trim();
    if (name && name.length <= 40) b.name = name;
    else note = "お名前を40文字までで送ってください。\n";
  } else {
    const got = readBooking(text, today, expect);
    for (const k of ["date", "slot", "counts", "phone"]) if (got[k]) b[k] = got[k];
    if (got.badTime) note = `${got.badTime}の枠はありません。\n`;
    if (!state && got.rest && got.rest.length <= 40) b.name = got.rest;
    if (expect === "counts" && !got.counts) note = /子供|子ども|こども|小人/.test(text)
      ? "お子さまは「小学生」か「幼児」で送ってください。\n"
      : "料金が変わるので、内訳で送ってください。\n";
    if (expect === "phone" && !got.phone) note = "電話番号を読み取れませんでした。\n";
    if (expect === "date" && !got.date) note = "日付を読み取れませんでした。\n";
  }

  if (!b.date) return ask("date", `${note}電話予約を登録します。いつですか？（例：1/10、明日）`, ["今日", "明日"]);
  const open = ALL_SLOTS.filter((s) => !slotStatus(b.date, s, reservations, settings).closed);
  if (!open.length) {
    delete b.date;
    delete b.slot;
    return ask("date", `その日は受付していません。受ける場合は、一度「やめる」と送ってから「○/○を再開して」と送ってください。\n別の日なら日付を送ってください。`);
  }
  if (b.slot && !open.includes(b.slot)) {
    note = `${b.slot}は受付していません。\n`;
    delete b.slot;
  }
  if (!b.slot) {
    const list = open.map((s) => `${s}　残り${slotStatus(b.date, s, reservations, settings).remaining}人`).join("\n");
    return ask("slot", `${note}${label(b.date)}の時間は？\n${list}`, open.slice(0, 12));
  }
  if (!b.counts) return ask("counts", `${note}人数は？（例：大人2 小学生1 シニア1 幼児1）`, ["大人1", "大人2", "大人3", "大人4"]);
  if (!b.name) return ask("name", `${note}お名前は？`);
  if (!b.phone) return ask("phone", `${note}電話番号は？（例：090-1234-5678）`);
  return confirmBooking(b, settings, reservations);
}

/* データベースに入れる形にする */
export const bookingRow = (b, id) => ({
  id, date: b.date, slot: b.slot, counts: { adult: 0, elem: 0, senior: 0, child: 0, ...b.counts },
  people: peopleOf(b.counts), total: totalOf(b.counts), name: b.name, phone: b.phone, email: "", note: PHONE_MARK,
});

export const bookingSummary = (b) => `${label(b.date)} ${b.slot}〜\n${b.name} 様 ${peopleOf(b.counts)}人（${countText(b.counts)}）`;

/* 登録した結果、ネット予約がもう入らないか */
export const isDayFull = (date, reservations, settings) => publicDayStatus(date, reservations, settings) === "full";

/* ---------- 会話の進行 ---------- */
export function converse(text, state, { settings, reservations, past, today }) {
  const t = text.normalize("NFKC").trim();
  if (/^(いいえ|やめる?|やめて|キャンセル)[。!]?$/.test(t)) {
    return { reply: state ? "やめました。何も変えていません。" : "分かりました。", state: null };
  }
  const yes = /^(はい|ok|おっけー?|お願い(します)?)[。!]?$/i.test(t);
  if (state?.stage === "confirm" && state.intent === "actual" && yes) {
    return { reply: `登録しました✅\n${state.summary}`, state: null, actual: state.row, notice: `実績を登録しました\n\n${state.summary}` };
  }
  if (state?.stage === "confirm" && state.intent !== "phone" && /^(はい|ok|おっけー?|お願い(します)?)[。!]?$/i.test(t)) {
    const cmd = { ...state, slot: state.slot || "all" };
    return { reply: `反映しました✅\n${periodText(cmd)}\n${actionText(cmd)}`, state: null, settings: applyCommand(cmd, settings) };
  }

  const p = parse(text, today);
  // 電話予約の入力中。ほかの用事を頼まれたら、そちらに切り替える
  const asksOther = ["help", "admin", "sheet", "status", "compare", "actual"].includes(p.intent);
  const startsPhone = PHONE_WORD.test(t) && !asksOther;
  // 実績の入力中は、人数・売上・日付だけの返事を実績の続きとして受け取る
  const got = state?.intent === "actual" ? readActual(t, today) : {};
  const continues = !startsPhone && !["help", "admin", "sheet", "status", "compare", "stop", "reopen"].includes(p.intent) && Object.keys(got).length > 0;
  if (p.intent === "actual" || continues) {
    return actualFlow(t, state, { reservations, past, today });
  }
  // 合計の数字だけでは記録できない（定員の変更と取り違えないように、ここで聞き返す）
  if (state?.intent === "actual" && /^\d+\s*(人|名)?[。!]?$/.test(t)) {
    return { reply: "合計だけでは登録できません。内訳で送ってください。\n（例：大人20 小学生3 幼児2）", buttons: ["やめる"], state };
  }
  if (state?.intent === "actual") state = null;
  if (startsPhone) return phoneFlow(t, null, { settings, reservations, today });
  if (state?.intent === "phone") {
    if (!asksOther) return phoneFlow(t, state, { settings, reservations, today });
    state = null;
  }
  if (p.intent === "help") return { reply: HELP, state: null };
  if (p.intent === "compare") return { reply: "", state: null, compare: t }; // 本文はapi/line.jsでデータを読んで作る
  if (p.intent === "admin") return { reply: "管理画面を開きます。ログインが必要です。", state: null, adminLink: true };
  const fresh = p.intent && (!state || p.intent !== state.intent || state.stage === "confirm" || p.from);
  if (!fresh && !state) return { reply: `うまく読み取れませんでした。\n\n${HELP}`, state: null };
  const c = fresh ? { ...p } : { ...state, ...p };
  delete c.stage;
  delete c.badTime;
  if (p.unclear) { delete c.from; delete c.to; }
  if (p.from) delete c.unclear;
  const ask = (reply, buttons) => ({ reply, buttons: [...buttons, "やめる"], state: c });

  if (c.intent === "sheet") {
    if (!c.from) return ask("いつの受付表ですか？（例：明日、1/10）", ["今日", "明日"]);
    if (c.from !== c.to) return ask("受付表は1日ずつです。日付を1つ送ってください。", ["今日", "明日"]);
    return sheetReply(c.from, settings, reservations);
  }
  if (!c.from && c.unclear) return ask(`期間がうまく読み取れませんでした。「2/1〜3/31」の形で、もう一度送ってください。`, []);
  if (!c.from) return ask(`いつですか？\n特定の日か、いつからいつまでかを送ってください。\n${DATE_EXAMPLE}`, ["今日", "明日", "今月全部", "来月全部"]);
  if (rangeDates(c.from, c.to).length > MAX_DAYS) return ask("一度に変更できるのは3か月までです。期間を短くしてください。", []);
  if (c.from > c.to) return ask("期間の始まりと終わりが逆のようです。もう一度送ってください。", []);
  if (c.intent === "status") return { reply: statusText({ ...c, slot: "all" }, settings, reservations), state: null };

  const active = settings.activeSlots || INITIAL_ACTIVE_SLOTS;
  const slotButtons = SLOTS.filter((s) => active.includes(s));
  if (p.badTime) return ask(`${p.badTime}の枠はありません。時間を選んでください。`, ["終日", ...slotButtons].slice(0, 12));
  if (c.intent === "capacity") {
    if (c.capacity == null) return ask("何人までにしますか？（例：30人）", ["10人", "20人", "30人"]);
    if (c.capacity > 500) return ask("人数が大きすぎます。もう一度送ってください。", []);
    if (c.slot && c.slot !== "all") c.scope = "slot";
    else if (c.scope !== "day" && c.scope !== "each") {
      return ask(`${c.capacity}人は、どれですか？\n・各時間：1つの時間ごとの定員\n・1日の合計：その日全体の定員\n・時間を指定`, ["各時間", "1日の合計", ...slotButtons].slice(0, 12));
    }
  } else if (!c.slot) {
    return ask("時間はどうしますか？（終日、または時間を選んでください）", ["終日", ...slotButtons].slice(0, 12));
  }

  const notes = warnings(c, settings, reservations);
  return {
    reply: [periodText(c), actionText(c), ...notes, "よろしいですか？"].join("\n"),
    buttons: ["はい", "いいえ"],
    state: { ...c, stage: "confirm" },
  };
}
