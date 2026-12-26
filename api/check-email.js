import { resolveMx, resolve4 } from "node:dns/promises";

/* ドメインがメールを受け取れるかだけを返す（アドレス全体は受け取らない） */
export default async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store");
  const { domain } = req.query;
  if (typeof domain !== "string" || domain.length > 253 || !/^([a-z0-9-]+\.)+[a-z]{2,}$/i.test(domain)) {
    res.status(400).json({ error: "domain is required" });
    return;
  }
  res.status(200).json({ ok: await acceptsMail(domain) });
}

async function acceptsMail(domain) {
  try {
    const mx = await resolveMx(domain);
    return mx.some((r) => r.exchange !== "" && r.exchange !== ".");
  } catch (e) {
    if (e.code === "ENOTFOUND") return false;
    if (e.code !== "ENODATA") return true; // 通信の不調などで確認できないときは通す
  }
  try {
    await resolve4(domain); // MXが無くてもAレコードがあれば届くことがある
    return true;
  } catch (e) {
    return !(e.code === "ENOTFOUND" || e.code === "ENODATA");
  }
}
