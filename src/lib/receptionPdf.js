/* LINEから開く受付表PDF（A4縦）。並びは管理画面のExcel（reception.js）と同じ。電話番号は載せない */
import PDFDocument from "pdfkit";
import { PHONE_MARK } from "./reception.js";

const HEAD = ["来園", "支払", "Web\n予約", "電話\n予約", "飛び\n込み", "お名前", "人数", "大人", "小学生", "シニア", "幼児", "料金", "備考"];
const WIDTHS = [4.5, 4.5, 5, 5, 5, 16, 5, 5, 6, 6, 5, 7, 14];
const SUMMARY = [["組数", 0, 2], ["大人", 3, 4], ["小学生", 5, 5], ["シニア", 6, 7], ["幼児", 8, 9], ["合計人数", 10, 11], ["売上", 12, 12]];
const CATS = ["adult", "elem", "senior", "child"];
const BLANK_ROWS = 3;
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
    values.forEach((v, c) => box(c, c, h, v, { align: c === 5 || c === 12 ? "left" : "center" }));
    y += h;
  };

  doc.fontSize(14).fillColor("#000000").text(title, MARGIN, y, { lineBreak: false });
  y += 26;
  header();
  for (const slot of slots) {
    room(19 + 23); // 時間帯の見出しだけがページの最後に残らないようにする
    box(0, 12, 19, `${slot}〜`, { fill: GRAY, align: "left", size: 10 });
    y += 19;
    reservations
      .filter((r) => r.status === "active" && r.slot === slot)
      .sort((a, b) => a.name.localeCompare(b.name, "ja"))
      .forEach((r) => {
        const note = r.note || "";
        const phone = note.startsWith(PHONE_MARK);
        row([
          r.checked_in ? "✓" : "□", "□", phone ? "" : "○", phone ? "○" : "", "", `${r.name} 様`, r.people,
          ...CATS.map((k) => r.counts?.[k] || 0), (r.total || 0).toLocaleString("ja-JP"),
          phone ? note.slice(PHONE_MARK.length).trim() : note,
        ]);
      });
    for (let i = 0; i < BLANK_ROWS; i++) row(["□", "□", ...Array(11).fill("")]);
  }

  if (y + 90 > bottom) { doc.addPage(); y = MARGIN; }
  y += 10;
  doc.fontSize(12).fillColor("#000000").text("最終集計", MARGIN, y, { lineBreak: false });
  y += 20;
  SUMMARY.forEach(([name, from, to]) => box(from, to, 18, name, { fill: GRAY }));
  y += 18;
  SUMMARY.forEach(([, from, to]) => box(from, to, 36, ""));

  doc.end();
  return done;
}
