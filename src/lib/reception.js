/* 日別の受付表（当日の受付で印刷して手書きする）を作る。XLSX は罫線が使える xlsx-js-style を渡す */
export const PHONE_MARK = "【電話予約】"; // 管理画面から登録した電話予約は備考の先頭に付ける

const CATS = ["adult", "elem", "senior", "child"];
/* 列の並び。PDF（receptionPdf.js）もここを使う */
export const HEAD = ["来園", "支払\n方法", "Web\n予約", "電話\n予約", "飛び\n込み", "予約No", "お名前", "電話\n下4桁", "人数", "大人", "小学生", "シニア", "幼児", "料金", "備考"];
export const WIDTHS = [4, 8.5, 4.5, 4.5, 4.5, 11, 12.5, 5.5, 4.5, 4.5, 5.5, 5.5, 4.5, 6.5, 8.5];
export const LEFT_COLS = [HEAD.indexOf("お名前"), HEAD.indexOf("備考")]; // 左寄せの列
const PRICE_COL = HEAD.indexOf("料金");
const LAST = HEAD.length - 1;
export const BLANK_ROWS = 3; // 時間帯ごとの手書き用の空欄行
/* 最終集計の見出しと、それぞれが使う列の範囲 */
export const SUMMARY = [["組数", 0, 2], ["大人", 3, 4], ["小学生", 5, 5], ["シニア", 6, 6], ["幼児", 7, 8], ["合計人数", 9, 11], ["売上", 12, 14]];
const PAYMENT = "現・カード"; // 受付で○を付ける

/* 電話番号は下4桁だけ載せる */
export const phoneTail = (phone) => String(phone ?? "").normalize("NFKC").replace(/\D/g, "").slice(-4);

export function reservationRow(r) {
  const note = r.note || "";
  const phone = note.startsWith(PHONE_MARK);
  return [
    r.checkedIn || r.checked_in ? "✓" : "□", PAYMENT, phone ? "" : "○", phone ? "○" : "", "",
    r.id || "", `${r.name} 様`, phoneTail(r.phone), r.people,
    ...CATS.map((k) => r.counts?.[k] || 0), r.total || 0, phone ? note.slice(PHONE_MARK.length).trim() : note,
  ];
}
export const blankRow = () => HEAD.map((_, c) => (c === 0 ? "□" : c === 1 ? PAYMENT : ""));

export function receptionSheet(XLSX, title, slots, reservations) {
  const rows = [], merges = [], heights = [], styles = [];
  const thin = { style: "thin", color: { rgb: "000000" } };
  const box = { top: thin, bottom: thin, left: thin, right: thin };
  const center = { horizontal: "center", vertical: "center", wrapText: true };
  const gray = { patternType: "solid", fgColor: { rgb: "E7E6E6" } };
  const cell = { border: box, alignment: center };
  const head = { border: box, alignment: center, fill: gray, font: { bold: true } };
  const left = { border: box, alignment: { ...center, horizontal: "left" } };
  const add = (values, style, hpt) => {
    rows.push(values);
    styles.push(style);
    heights.push({ hpt });
    return rows.length - 1;
  };
  const blanks = () => Array(LAST).fill("");
  const merge = (r, from, to) => { if (to > from) merges.push({ s: { r, c: from }, e: { r, c: to } }); };
  const full = (text, style, hpt) => merge(add([text, ...blanks()], () => style, hpt), 0, LAST);
  const small = { ...cell, font: { sz: 9 } };
  const body = (c) => (LEFT_COLS.includes(c) ? left : c === 1 ? small : cell);

  full(title, { font: { bold: true, sz: 14 } }, 24);
  add(HEAD, () => head, 32);
  for (const slot of slots) {
    full(`${slot}〜`, { ...head, alignment: { horizontal: "left", vertical: "center" } }, 20);
    reservations
      .filter((r) => r.status === "active" && r.slot === slot)
      .sort((a, b) => a.name.localeCompare(b.name, "ja"))
      .forEach((r) => add(reservationRow(r), body, 24));
    for (let i = 0; i < BLANK_ROWS; i++) add(blankRow(), body, 24);
  }

  add(HEAD.map(() => ""), () => null, 12);
  full("最終集計", { font: { bold: true, sz: 12 } }, 20);
  for (const [isHead, style, hpt] of [[true, head, 20], [false, cell, 36]]) {
    const line = HEAD.map(() => "");
    if (isHead) SUMMARY.forEach(([label, from]) => { line[from] = label; });
    const r = add(line, () => style, hpt);
    SUMMARY.forEach(([, from, to]) => merge(r, from, to));
  }

  const ws = XLSX.utils.aoa_to_sheet(rows);
  rows.forEach((values, r) => values.forEach((_, c) => {
    const style = styles[r](c);
    if (style) ws[XLSX.utils.encode_cell({ r, c })].s = style;
    if (c === PRICE_COL && typeof values[c] === "number") ws[XLSX.utils.encode_cell({ r, c })].z = "#,##0";
  }));
  ws["!cols"] = WIDTHS.map((wch) => ({ wch }));
  ws["!rows"] = heights;
  ws["!merges"] = merges;
  ws["!margins"] = { left: 0.25, right: 0.25, top: 0.4, bottom: 0.4, header: 0.2, footer: 0.2 };
  return ws;
}
