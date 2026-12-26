/* 予約時のメールアドレス入力ミスを防ぐための処理 */

/* 全角文字・空白・「。」などを直し、@より後ろは小文字にそろえる */
export function normalizeEmail(value) {
  const s = value.normalize("NFKC").replace(/\s/g, "").replace(/[。｡]/g, ".").replace(/[、､,]/g, ".");
  const at = s.lastIndexOf("@");
  return at < 0 ? s : s.slice(0, at + 1) + s.slice(at + 1).toLowerCase();
}

/* 携帯メールの古いアドレス（連続ドットなど）は通すため、@より前は厳しく見ない */
export function isEmailFormat(value) {
  return /^[^@\s]+@([a-z0-9-]+\.)+[a-z]{2,}$/.test(value);
}

const COMMON = [
  "gmail.com", "yahoo.co.jp", "icloud.com", "outlook.com", "outlook.jp", "hotmail.com", "hotmail.co.jp",
  "docomo.ne.jp", "ezweb.ne.jp", "softbank.ne.jp", "i.softbank.jp", "yahoo.com",
];
const REAL = ["ymail.com", "email.com"]; // よく似ているが実在するドメイン

/* 1文字の違い（抜け・余分・打ち間違い・前後の入れ替わり）かどうか */
function oneEdit(a, b) {
  if (a === b || Math.abs(a.length - b.length) > 1) return false;
  let i = 0;
  while (i < a.length && a[i] === b[i]) i++;
  if (a.length === b.length) {
    return a.slice(i + 1) === b.slice(i + 1) || (a[i] === b[i + 1] && a[i + 1] === b[i] && a.slice(i + 2) === b.slice(i + 2));
  }
  const [long, short] = a.length > b.length ? [a, b] : [b, a];
  return long.slice(i + 1) === short.slice(i);
}

/* 打ち間違いらしいドメインなら、正しそうなアドレスを返す */
export function suggestEmail(value) {
  const at = value.lastIndexOf("@");
  if (at < 0) return null;
  const domain = value.slice(at + 1);
  if (COMMON.includes(domain) || REAL.includes(domain)) return null;
  const fixed = domain.replace(/\.(con|cmo|cpm|ocm|vom|xom|comm)$/, ".com").replace(/\.(ne|co)(p|jo|j)$|\.(ne|co)jp$/, (m) => `.${m.replace(/\./g, "").slice(0, 2)}.jp`);
  const hit = COMMON.includes(fixed) ? fixed : COMMON.find((c) => oneEdit(fixed, c));
  const next = hit || (fixed !== domain ? fixed : null);
  return next ? value.slice(0, at + 1) + next : null;
}

/* ドメインがメールを受け取れるかをサーバーで確認する。確認できないときは通す */
export async function domainAcceptsMail(value) {
  const domain = value.slice(value.lastIndexOf("@") + 1);
  try {
    const res = await fetch(`/api/check-email?domain=${encodeURIComponent(domain)}`, { signal: AbortSignal.timeout(5000) });
    if (!res.ok) return true;
    return (await res.json()).ok !== false;
  } catch {
    return true;
  }
}
