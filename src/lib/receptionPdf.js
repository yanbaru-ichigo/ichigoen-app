/* 受付表PDF（A4縦）。LINEと毎朝のメールで使う。並びは管理画面のExcel（reception.js）と共通 */
import PDFDocument from "pdfkit";
import { HEAD, WIDTHS, LEFT_COLS, SUMMARY, BLANK_ROWS, reservationRow, blankRow, bookedSummary } from "./reception.js";

const MARGIN = 20;
const GRAY = "#E7E6E6";

export function receptionPdf({ fontPath, title, slots, reservations }) {
  const doc = new PDFDocument({ size: "A4", margin: 0, font: fontPath });
  const done = new Promise((resolve, reject) => {
    const chunks = [];
    doc.on("data", (c) => chunks.push(c));
    doc.on("end", () => resolve(Buffer.concat(chunks)));
    doc.on("error", reject);
  });

  const unit = (doc.page.width - MARGIN * 2) / WIDTHS.reduce((a, b) => a + b, 0);
  const x = WIDTHS.reduce((list, w) => [...list, list[list.length - 1] + w * unit], [MARGIN]);
  const bottom = doc.page.height - MARGIN;
  let y = MARGIN;

  // 1マス描く。文字は折り返し、入りきらないときは小さくする
  const box = (from, to, h, text, { fill, align = "center", size = 9 } = {}) => {
    const left = x[from], w = x[to + 1] - left;
    if (fill) doc.rect(left, y, w, h).fill(fill);
    doc.lineWidth(0.6).rect(left, y, w, h).stroke("#000000");
    const s = String(text ?? "");
    if (!s) return;
    const opt = { width: w - 4, align, lineGap: -2 };
    let fs = size;
    doc.fontSize(fs);
    while (fs > 4 && doc.heightOfString(s, opt) > h - 2) doc.fontSize((fs -= 0.5));
    const top = y + Math.max(1, (h - doc.heightOfString(s, opt)) / 2);
    // 見出しの改行は1行ずつ中央にそろえる
    const lines = s.split("\n");
    const step = doc.currentLineHeight(true) - 2;
    doc.fillColor("#000000");
    if (lines.length > 1 && align === "center") lines.forEach((line, i) => doc.text(line, left + 2, top + step * i, { ...opt, lineBreak: false }));
    else doc.text(s, left + 2, top, opt);
  };
  const header = () => {
    HEAD.forEach((t, c) => box(c, c, 30, t, { fill: GRAY, size: 8 }));
    y += 30;
  };
  const room = (h) => {
    if (y + h <= bottom) return;
    doc.addPage();
    y = MARGIN;
    header();
  };
  const row = (values, h = 23) => {
    room(h);
    values.forEach((v, c) => box(c, c, h, v, { align: LEFT_COLS.includes(c) ? "left" : "center", size: c === 1 ? 8 : 9 }));
    y += h;
  };

  doc.fontSize(14).fillColor("#000000").text(title, MARGIN, y, { lineBreak: false });
  y += 26;
  header();
  for (const slot of slots) {
    room(19 + 23); // 時間帯の見出しだけがページの最後に残らないようにする
    box(0, HEAD.length - 1, 19, `${slot}〜`, { fill: GRAY, align: "left", size: 10 });
    y += 19;
    reservations
      .filter((r) => r.status === "active" && r.slot === slot)
      .sort((a, b) => a.name.localeCompare(b.name, "ja"))
      .forEach((r) => row(reservationRow(r).map((v, c) => (HEAD[c] === "料金" ? v.toLocaleString("ja-JP") : v))));
    for (let i = 0; i < BLANK_ROWS; i++) row(blankRow());
  }

  // 2つの集計は、同じページにまとめる
  if (y + 160 > bottom) { doc.addPage(); y = MARGIN; }
  const summary = (title, values, h) => {
    doc.fontSize(12).fillColor("#000000").text(title, MARGIN, y, { lineBreak: false });
    y += 18;
    SUMMARY.forEach(([name, from, to]) => box(from, to, 18, name, { fill: GRAY }));
    y += 18;
    SUMMARY.forEach(([, from, to], i) => box(from, to, h, values[i]?.toLocaleString("ja-JP") ?? "", { size: 11 }));
    y += h;
  };
  y += 8;
  summary("予約時点の集計", bookedSummary(reservations), 22);
  y += 8;
  summary("最終集計", [], 32);

  doc.end();
  return done;
}
