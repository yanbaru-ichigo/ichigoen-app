import path from "node:path";
import crypto from "node:crypto";
import { createClient } from "@supabase/supabase-js";
import { DEFAULT_SETTINGS, sheetSlots } from "../src/lib/availability.js";
import { receptionPdf } from "../src/lib/receptionPdf.js";
import { checkSheetQuery } from "./_sheetLink.js";

const SUPABASE_URL = "https://cnhntxoxrvjajeyvibnu.supabase.co";
const FONT = "node_modules/@expo-google-fonts/noto-sans-jp/400Regular/NotoSansJP_400Regular.ttf"; // vercel.jsonで同梱

const message = (text, status) => new Response(text, { status, headers: { "Content-Type": "text/plain; charset=utf-8" } });

const dayLabel = (date) => {
  const [y, m, d] = date.split("-").map(Number);
  return `${m}月${d}日（${"日月火水木金土"[new Date(Date.UTC(y, m - 1, d)).getUTCDay()]}）`;
};

/* その日の受付表。載せる時間が無い日（休園）は pdf が null */
async function buildSheet(db, date) {
  const [settingsRes, listRes] = await Promise.all([
    db.from("settings").select("data").eq("id", "main").maybeSingle(),
    db.from("reservations").select("id, date, slot, name, phone, people, counts, total, note, status, checked_in")
      .eq("status", "active").eq("date", date).limit(1000),
  ]);
  if (settingsRes.error || listRes.error) throw settingsRes.error || listRes.error;
  const settings = { ...DEFAULT_SETTINGS, ...(settingsRes.data?.data || {}) };
  const reservations = listRes.data;
  const slots = sheetSlots(date, reservations, settings);
  const label = dayLabel(date);
  const pdf = slots.length
    ? await receptionPdf({ fontPath: path.join(process.cwd(), FONT), title: `やんばるいちご園 受付表　${label}`, slots, reservations })
    : null;
  return { label, pdf, count: reservations.length, people: reservations.reduce((n, r) => n + r.people, 0) };
}

/* 予約係が返したリンクからだけ開ける受付表PDF */
export async function GET(request) {
  const { LINE_CHANNEL_SECRET: secret, SUPABASE_SERVICE_ROLE_KEY: key } = process.env;
  if (!secret || !key) return message("server not configured", 500);
  const date = checkSheetQuery(secret, new URL(request.url).searchParams);
  if (!date) return message("このリンクは使えません。LINEでもう一度「受付表」と送ってください。", 403);

  try {
    const { pdf } = await buildSheet(createClient(SUPABASE_URL, key), date);
    if (!pdf) return message("この日は休園で、予約もありません。", 200);
    return new Response(pdf, {
      headers: {
        "Content-Type": "application/pdf",
        "Content-Disposition": `inline; filename="reception_${date}.pdf"; filename*=UTF-8''${encodeURIComponent(`受付表_${date}.pdf`)}`,
        "Cache-Control": "no-store",
        "X-Robots-Tag": "noindex",
      },
    });
  } catch (e) {
    console.error("reception error", e);
    return message("読み込みに失敗しました。少し待ってから開き直してください。", 500);
  }
}

/* 毎朝のメール（GAS）用。合言葉（app_secretsのmail_token）が合うときだけ、今日の分を返す */
export async function POST(request) {
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!key) return message("server not configured", 500);
  const { token } = await request.json().catch(() => ({}));
  if (!token || typeof token !== "string") return message("unauthorized", 401);

  try {
    const db = createClient(SUPABASE_URL, key);
    const secret = await db.from("app_secrets").select("value").eq("name", "mail_token").maybeSingle();
    if (secret.error) throw secret.error;
    const hash = (v) => crypto.createHash("sha256").update(v).digest();
    if (!secret.data?.value || !crypto.timingSafeEqual(hash(token), hash(secret.data.value))) return message("unauthorized", 401);

    const date = new Date(Date.now() + 9 * 3600 * 1000).toISOString().slice(0, 10);
    const { label, pdf, count, people } = await buildSheet(db, date);
    return Response.json(
      pdf ? { date, label, count, people, pdf: pdf.toString("base64") } : { closed: true },
      { headers: { "Cache-Control": "no-store" } });
  } catch (e) {
    console.error("reception mail error", e);
    return message("error", 500);
  }
}
