/* 受付表PDFのリンクに付ける署名。期限が切れると使えない（ファイル名が_で始まるので公開されない） */
import crypto from "node:crypto";

const LIFETIME = 60 * 60 * 1000; // 1時間
const sign = (secret, date, exp) => {
  const key = crypto.createHmac("sha256", secret).update("reception-link").digest();
  return crypto.createHmac("sha256", key).update(`${date}|${exp}`).digest("base64url");
};

export function sheetQuery(secret, date, now = Date.now()) {
  const exp = String(now + LIFETIME);
  return new URLSearchParams({ d: date, e: exp, s: sign(secret, date, exp) }).toString();
}

export function checkSheetQuery(secret, params, now = Date.now()) {
  const date = params.get("d") || "", exp = params.get("e") || "";
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !/^\d+$/.test(exp)) return null;
  const expected = Buffer.from(sign(secret, date, exp));
  const given = Buffer.from(params.get("s") || "");
  if (given.length !== expected.length || !crypto.timingSafeEqual(given, expected)) return null;
  return Number(exp) > now ? date : null;
}
