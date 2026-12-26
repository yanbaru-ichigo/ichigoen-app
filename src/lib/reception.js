/* 日別の受付表（当日の受付で印刷して手書きする）を作る。XLSX は罫線が使える xlsx-js-style を渡す */
export const PHONE_MARK = "【電話予約】"; // 管理画面から登録した電話予約は備考の先頭に付ける

const CATS = ["adult", "elem", "senior", "child"];
const HEAD = ["来園", "支払", "Web\n予約", "電話\n予約", "飛び\n込み", "お名前", "人数", "大人", "小学生", "シニア", "幼児", "料金", "備考"];
const WIDTHS = [4.5, 4.5, 5, 5, 5, 16, 5, 5, 6, 6, 5, 7, 14];
const BLANK_ROWS = 3; // 時間帯ごとの手書き用の空欄行
/* 最終集計の見出しと、それぞれが使う列の範囲 */
const SUMMARY = [["組数", 0, 2], ["大人", 3, 4], ["小学生", 5, 5], ["シニア", 6, 7], ["幼児", 8, 9], ["合計人数", 10, 11], ["売上", 12, 12]];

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
  const merge = (r, from, to) => { if (to > from) merges.push({ s: { r, c: from }, e: { r, c: to } }); };
  const full = (text, style, hpt) => merge(add([text, ...Array(12).fill("")], () => style, hpt), 0, 12);
  const body = (c) => (c === 5 || c === 12 ? left : cell);

  full(title, { font: { bold: true, sz: 14 } }, 24);
  add(HEAD, () => head, 32);
  for (const slot of slots) {
    full(`${slot}〜`, { ...head, alignment: { horizontal: "left", vertical: "center" } }, 20);
    reservations
      .filter((r) => r.status === "active" && r.slot === slot)
      .sort((a, b) => a.name.localeCompare(b.name, "ja"))
      .forEach((r) => {
        const note = r.note || "";
        const phone = note.startsWith(PHONE_MARK);
        add([
          r.checkedIn ? "✓" : "□", "□", phone ? "" : "○", phone ? "○" : "", "", `${r.name} 様`, r.people,
          ...CATS.map((k) => r.counts[k] || 0), r.total, phone ? note.slice(PHONE_MARK.length).trim() : note,
        ], body, 24);
      });
    for (let i = 0; i < BLANK_ROWS; i++) add(["□", "□", ...Array(11).fill("")], body, 24);
  }

  add(Array(13).fill(""), () => null, 12);
  full("最終集計", { font: { bold: true, sz: 12 } }, 20);
  for (const [isHead, style, hpt] of [[true, head, 20], [false, cell, 36]]) {
    const line = Array(13).fill("");
    if (isHead) SUMMARY.forEach(([label, from]) => { line[from] = label; });
    const r = add(line, () => style, hpt);
    SUMMARY.forEach(([, from, to]) => merge(r, from, to));
  }

  const ws = XLSX.utils.aoa_to_sheet(rows);
  rows.forEach((values, r) => values.forEach((_, c) => {
    const style = styles[r](c);
    if (style) ws[XLSX.utils.encode_cell({ r, c })].s = style;
    if (c === 11 && typeof values[c] === "number") ws[XLSX.utils.encode_cell({ r, c })].z = "#,##0";
  }));
  ws["!cols"] = WIDTHS.map((wch) => ({ wch }));
  ws["!rows"] = heights;
  ws["!merges"] = merges;
  ws["!margins"] = { left: 0.25, right: 0.25, top: 0.4, bottom: 0.4, header: 0.2, footer: 0.2 };
  return ws;
}
