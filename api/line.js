import crypto from "node:crypto";
import { createClient } from "@supabase/supabase-js";
import { DEFAULT_SETTINGS } from "../src/lib/availability.js";
import { converse, bookingRow, bookingSummary, isDayFull, applyCommand } from "../src/lib/lineBot.js";
import { GAS_URL } from "../src/lib/prices.js";
import { ACTUAL_WORD } from "../src/lib/actuals.js";
import { compareText, seasonOf, seasonStart, COMPARE_BUTTONS } from "../src/lib/compare.js";
import { sheetQuery } from "./_sheetLink.js";

const SUPABASE_URL = "https://cnhntxoxrvjajeyvibnu.supabase.co";
const SITE_URL = "https://ichigoen-app.vercel.app";
const STATE_LIFETIME = 10 * 60 * 1000; // 途中の会話は10分で忘れる

/* LINE公式アカウントの受け口。LINEからの正しい署名があり、登録済みの人の言葉だけを扱う */
export async function POST(request) {
  const { LINE_CHANNEL_SECRET: secret, LINE_CHANNEL_ACCESS_TOKEN: token, SUPABASE_SERVICE_ROLE_KEY: key } = process.env;
  if (!secret || !token || !key) return new Response("server not configured", { status: 500 });

  const body = await request.text();
  if (!validSignature(body, request.headers.get("x-line-signature"), secret)) {
    return new Response("bad signature", { status: 401 });
  }

  const db = createClient(SUPABASE_URL, key);
  for (const event of JSON.parse(body).events || []) {
    if (event.type !== "message" || event.message.type !== "text" || event.source.type !== "user") continue;
    let answer;
    try {
      answer = await respond(db, event.source.userId, event.message.text);
    } catch (e) {
      console.error("line error", e);
      answer = { reply: "うまくいきませんでした。何も変わっていない可能性があります。「予約状況」で確認してください。" };
    }
    // openExternalBrowser=1：LINE内の画面ではなく、スマホのブラウザで開く
    if (answer.sheetDate) answer.link = { label: "PDFを開く", url: `${SITE_URL}/api/reception?${sheetQuery(secret, answer.sheetDate)}&openExternalBrowser=1` };
    if (answer.adminLink) answer.link = { label: "管理画面を開く", url: `${SITE_URL}/?admin&openExternalBrowser=1` };
    await reply(token, event.replyToken, answer);
    if (answer.settings) answer.notice = `予約の設定を変えました\n\n${answer.reply.split("\n").slice(1).join("\n")}`;
    if (answer.notice) { // 何か変わったときだけ、他の登録者に知らせる
      await notifyOthers(db, token, event.source.userId, answer.notice).catch((e) => console.error("line notify failed", e));
    }
  }
  return new Response("ok");
}

function validSignature(body, signature, secret) {
  const expected = crypto.createHmac("sha256", secret).update(body).digest();
  const given = Buffer.from(signature || "", "base64");
  return given.length === expected.length && crypto.timingSafeEqual(given, expected);
}

/* 小さなメモ置き場（app_secretsテーブル。外部からは読めない） */
async function getNote(db, name) {
  const { data, error } = await db.from("app_secrets").select("value").eq("name", name).maybeSingle();
  if (error) throw error;
  return data?.value ?? null;
}
async function setNote(db, name, value) {
  const { error } = value == null
    ? await db.from("app_secrets").delete().eq("name", name)
    : await db.from("app_secrets").upsert({ name, value });
  if (error) throw error;
}

async function respond(db, userId, text) {
  if (!(await getNote(db, `line_user:${userId}`))) {
    const code = await getNote(db, "line_register_code");
    if (code && text.normalize("NFKC").replace(/\s/g, "") === `登録${code}`) {
      await setNote(db, `line_user:${userId}`, new Date().toISOString());
      return { reply: "登録しました。「使い方」と送ると、できることが分かります。" };
    }
    return { reply: "このアカウントは、まだ使えるように登録されていません。" };
  }

  const today = new Intl.DateTimeFormat("sv-SE", { timeZone: "Asia/Tokyo" }).format(new Date());
  const saved = JSON.parse((await getNote(db, `line_state:${userId}`)) || "null");
  const state = saved && Date.now() - saved.at < STATE_LIFETIME ? saved.state : null;

  // 実績の入力では、過去の日の予約と、登録済みの実績も読む
  const actual = ACTUAL_WORD.test(text) || state?.intent === "actual";
  const result = converse(text, state, {
    settings: await loadSettings(db),
    reservations: await loadReservations(db, actual ? seasonStart(seasonOf(today)) : today),
    past: actual ? await loadPast(db) : [],
    today,
  });
  if (result.settings) await saveSettings(db, result.settings);
  // 会話の続きを先に保存する（「はい」を2回押しても二重に登録しないように）
  await setNote(db, `line_state:${userId}`, result.state ? JSON.stringify({ at: Date.now(), state: result.state }) : null);
  if (result.compare) return { reply: await compare(db, result.compare, today), buttons: COMPARE_BUTTONS };
  if (result.actual) {
    const { error } = await db.from("past_days").upsert(result.actual);
    if (error) throw error;
  }
  return result.book ? book(db, result.book, today) : result;
}

/* 去年との比較。読むだけで何も変えない */
async function compare(db, text, today) {
  const [past, reservations] = await Promise.all([loadPast(db), loadReservations(db, seasonStart(seasonOf(today) - 1))]);
  return compareText(text, { past, reservations, today });
}

async function loadPast(db) {
  const { data, error } = await db.from("past_days").select("date, people, sales").order("date", { ascending: false }).limit(1000);
  if (error) throw error;
  return data;
}

async function saveSettings(db, settings) {
  const { error } = await db.from("settings").upsert({ id: "main", data: settings });
  if (error) throw error;
}

const newId = () => "YIG-" + Array.from({ length: 6 }, () => "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"[crypto.randomInt(32)]).join("");

/* 電話予約の登録。枠を超える場合は、登録したうえでその日の受付を終了する */
async function book(db, b, today) {
  const row = bookingRow(b, newId());
  if (b.over) { // 本人が超過を承知しているので、定員チェックを通さず直接入れる
    const { error } = await db.from("reservations").insert({ ...row, status: "active", checked_in: false, created_at: new Date().toISOString() });
    if (error) throw error;
  } else {
    const { data, error } = await db.rpc("book_reservation", Object.fromEntries(Object.entries(row).map(([k, v]) => [`p_${k}`, v])));
    if (error) throw error;
    if (!data?.[0]?.ok) return { reply: "登録できませんでした。ほかの予約が先に入ったようです。もう一度「電話予約」と送ってください。" };
  }

  const summary = bookingSummary(b);
  let closed = "";
  try {
    let settings = await loadSettings(db);
    const full = isDayFull(b.date, await loadReservations(db, today), settings);
    if (b.over) {
      settings = applyCommand({ intent: "stop", slot: "all", from: b.date, to: b.date }, settings);
      await saveSettings(db, settings);
      closed = "\nこの日の受付は終了しました。";
    }
    // ネット予約が入らなくなったら、園にメール（予約サイトと同じ）
    if (full || b.over) {
      await fetch(GAS_URL, { method: "POST", headers: { "Content-Type": "text/plain;charset=utf-8" }, body: JSON.stringify({ type: "day_full", date: b.date }) });
    }
  } catch (e) {
    console.error("line after booking", e);
    if (b.over && !closed) closed = "\n⚠️受付の終了に失敗しました。「○/○の予約とめて」と送ってください。";
  }
  return { reply: `登録しました✅\n${summary}${closed}`, notice: `電話予約を登録しました\n\n${summary}${closed}` };
}

async function loadSettings(db) {
  const { data, error } = await db.from("settings").select("data").eq("id", "main").maybeSingle();
  if (error) throw error; // 読めないときに初期値で上書きしないよう、必ず止める
  return { ...DEFAULT_SETTINGS, ...(data?.data || {}) };
}

async function loadReservations(db, today) {
  const all = [];
  for (let from = 0; ; from += 1000) {
    const { data, error } = await db.from("reservations").select("date, slot, people, status, counts, total")
      .eq("status", "active").gte("date", today).order("date").order("id").range(from, from + 999);
    if (error) throw error;
    all.push(...data);
    if (data.length < 1000) return all;
  }
}

/* 変更した本人以外の登録者へお知らせ（こちらから送るので、無料枠の通数に数えられる） */
async function notifyOthers(db, token, userId, notice) {
  const { data, error } = await db.from("app_secrets").select("name").like("name", "line_user:%");
  if (error) throw error;
  const others = data.map((r) => r.name.slice("line_user:".length)).filter((id) => id !== userId);
  if (!others.length) return;

  const headers = { Authorization: `Bearer ${token}` };
  const profile = await fetch(`https://api.line.me/v2/bot/profile/${userId}`, { headers });
  const who = profile.ok ? `${(await profile.json()).displayName}さん` : "ほかの方";
  const text = `📣 ${who}が${notice}`;

  for (const to of others) {
    const res = await fetch("https://api.line.me/v2/bot/message/push", {
      method: "POST",
      headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify({ to, messages: [{ type: "text", text: text.slice(0, 4900) }] }),
    });
    if (!res.ok) console.error("line push failed", res.status, await res.text());
  }
}

async function reply(token, replyToken, { reply: text, buttons, link }) {
  const message = link
    ? { type: "template", altText: text.slice(0, 400), template: { type: "buttons", text: text.slice(0, 160), actions: [{ type: "uri", label: link.label, uri: link.url }] } }
    : { type: "text", text: text.slice(0, 4900) };
  if (buttons?.length) {
    message.quickReply = { items: buttons.slice(0, 13).map((b) => ({ type: "action", action: { type: "message", label: b, text: b } })) };
  }
  const res = await fetch("https://api.line.me/v2/bot/message/reply", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
    body: JSON.stringify({ replyToken, messages: [message] }),
  });
  if (!res.ok) console.error("line reply failed", res.status, await res.text());
}
