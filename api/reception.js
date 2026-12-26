import path from "node:path";
import { createClient } from "@supabase/supabase-js";
import { SLOTS, DEFAULT_SETTINGS, slotStatus } from "../src/lib/availability.js";
import { receptionPdf } from "../src/lib/receptionPdf.js";
import { checkSheetQuery } from "./_sheetLink.js";

const SUPABASE_URL = "https://cnhntxoxrvjajeyvibnu.supabase.co";
const FONT = "node_modules/@expo-google-fonts/noto-sans-jp/400Regular/NotoSansJP_400Regular.ttf"; // vercel.jsonで同梱

const message = (text, status) => new Response(text, { status, headers: { "Content-Type": "text/plain; charset=utf-8" } });

/* 予約係が返したリンクからだけ開ける受付表PDF */
export async function GET(request) {
  const { LINE_CHANNEL_SECRET: secret, SUPABASE_SERVICE_ROLE_KEY: key } = process.env;
  if (!secret || !key) return message("server not configured", 500);
  const date = checkSheetQuery(secret, new URL(request.url).searchParams);
  if (!date) return message("このリンクは使えません。LINEでもう一度「受付表」と送ってください。", 403);

  const db = createClient(SUPABASE_URL, key);
  const [settingsRes, listRes] = await Promise.all([
    db.from("settings").select("data").eq("id", "main").maybeSingle(),
    db.from("reservations").select("date, slot, name, people, counts, total, note, status, checked_in")
      .eq("status", "active").eq("date", date).limit(1000),
  ]);
  if (settingsRes.error || listRes.error) {
    console.error("reception error", settingsRes.error || listRes.error);
    return message("読み込みに失敗しました。少し待ってから開き直してください。", 500);
  }
  const settings = { ...DEFAULT_SETTINGS, ...(settingsRes.data?.data || {}) };
  const reservations = listRes.data;
  const slots = SLOTS.filter((s) => !slotStatus(date, s, reservations, settings).closed || reservations.some((r) => r.slot === s));
  const [y, m, d] = date.split("-").map(Number);
  const title = `やんばるいちご園 受付表　${m}月${d}日（${"日月火水木金土"[new Date(Date.UTC(y, m - 1, d)).getUTCDay()]}）`;

  const pdf = await receptionPdf({ fontPath: path.join(process.cwd(), FONT), title, slots, reservations });
  return new Response(pdf, {
    headers: {
      "Content-Type": "application/pdf",
      "Content-Disposition": `inline; filename="reception_${date}.pdf"; filename*=UTF-8''${encodeURIComponent(`受付表_${date}.pdf`)}`,
      "Cache-Control": "no-store",
      "X-Robots-Tag": "noindex",
    },
  });
}
