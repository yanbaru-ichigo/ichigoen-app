import { useState, useEffect } from "react";
import { createClient } from "@supabase/supabase-js";
import * as XLSX from "xlsx";
import XLSXStyle from "xlsx-js-style";
import {
  SLOTS,
  ALL_SLOTS,
  sheetSlots,
  dayFrame,
  INITIAL_ACTIVE_SLOTS,
  DEFAULT_SETTINGS,
  numOr,
  wdOf,
  resolveDay,
  slotStatus,
  dayAvailability,
  webClosed,
  WEB_CLOSE_HOUR,
} from "./lib/availability.js";
import { receptionSheet, PHONE_MARK } from "./lib/reception.js";
import { PRICES, GAS_URL } from "./lib/prices.js";
import { applyChanges } from "./lib/merge.js";
import { normalizeEmail, isEmailFormat, suggestEmail, domainAcceptsMail } from "./lib/email.js";

/* ============ Supabase ============ */
const SUPABASE_URL = "https://cnhntxoxrvjajeyvibnu.supabase.co";
const SUPABASE_ANON_KEY =
  "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6ImNuaG50eG94cnZqYWpleXZpYm51Iiwicm9sZSI6ImFub24iLCJpYXQiOjE3ODMxNTE4NzUsImV4cCI6MjA5ODcyNzg3NX0.gskPbydZS8zsuE8GdCpYR_RVS0Ta1104HFImDjVP-LQ";
const supabase = createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
  auth: { persistSession: false },
});
const ADMIN_EMAIL = "yanbaru.1066@gmail.com";

/* ============ GAS連携 ============ */

/**
 * GAS にメール送信リクエストを送る（補助機能）。
 * no-cors モードで送信し、エラーが起きても予約処理には影響させない。
 */
async function sendToGAS(payload) {
  try {
    await fetch(GAS_URL, {
      method: "POST",
      mode: "no-cors",
      headers: { "Content-Type": "text/plain" },
      body: JSON.stringify(payload),
    });
  } catch (e) {
    console.warn("GAS通知の送信に失敗しましたが、予約処理は正常に完了しています。", e);
  }
}

/* ============ 基本設定 ============ */
const FARM = {
  name: "やんばるいちご園",
  email: "yanbaru.1066@gmail.com",
  tel: "080-7806-1077",
  telHours: "9:00〜17:00（月曜・金曜定休）",
  mapUrl: "https://www.google.com/maps/place/%E3%82%84%E3%82%93%E3%81%B0%E3%82%8B%E3%81%84%E3%81%A1%E3%81%94%E5%9C%92/@26.4844974,127.9817773,17z/data=!3m1!4b1!4m6!3m5!1s0x34e501daa8c7b7f7:0xa8d5085d9fda8e06!8m2!3d26.4844974!4d127.9817773!16s%2Fg%2F11fqg74ds2?hl=ja",
  instagram: "https://www.instagram.com/yanbaruichigoen/",
};
const CATS = [
  { key: "adult", label: "大人（中学生以上）", price: PRICES.adult },
  { key: "elem", label: "小学生", price: PRICES.elem },
  { key: "senior", label: "シニア（75歳以上）", price: PRICES.senior },
  { key: "child", label: "幼児（2歳〜6歳）", price: PRICES.child },
];
const TERMS = [
  "40分間の時間の中で食べ放題です",
  "転倒防止のためサンダルやハイヒールでのご来園はご遠慮ください",
  "いちごの生育状況などにより実施できない場合がありますのでご了承ください",
];
const WEEKDAYS = ["日", "月", "火", "水", "木", "金", "土"];

/* ============ Supabase ストレージ ============ */

/* DB行 → アプリ内オブジェクトへの変換（snake_case → camelCase） */
function rowToReservation(row) {
  return {
    id: row.id,
    date: row.date,
    slot: row.slot,
    counts: row.counts,
    total: row.total,
    people: row.people,
    name: row.name,
    phone: row.phone,
    email: row.email,
    note: row.note || "",
    status: row.status,
    checkedIn: row.checked_in,
    createdAt: row.created_at,
  };
}

async function fetchReservations() {
  const { data, error } = await supabase.from("reservations").select("*");
  if (error) {
    console.error("reservations fetch error", error);
    return [];
  }
  return (data || []).map(rowToReservation);
}

/* 公開向け空き状況（○/△/×の判定結果のみ。定員・予約人数の生データはサーバー側で止める） */
async function fetchPublicAvailability(month, date, party) {
  const params = new URLSearchParams({ month, ...party });
  if (date) params.set("date", date);
  try {
    const res = await fetch(`/api/public-availability?${params.toString()}`);
    if (!res.ok) throw new Error("bad status " + res.status);
    return await res.json();
  } catch (e) {
    console.error("public availability fetch error", e);
    return { days: {}, slots: date ? {} : null };
  }
}

/* 自己キャンセル：予約番号＋電話番号が一致するactiveな予約のみ照会 */
async function lookupReservationForCancel(id, phone) {
  const { data, error } = await supabase.rpc("lookup_reservation_for_cancel", {
    p_id: id,
    p_phone: phone,
  });
  if (error) {
    console.error("lookup_reservation_for_cancel error", error);
    return null;
  }
  return data?.[0] ?? null;
}

/* 自己キャンセル：同条件でキャンセルを実行し、更新後の行を返す */
async function cancelReservationRpc(id, phone) {
  const { data, error } = await supabase.rpc("cancel_reservation", {
    p_id: id,
    p_phone: phone,
  });
  if (error) {
    console.error("cancel_reservation error", error);
    return null;
  }
  return data?.[0] ?? null;
}

/* 予約登録：定員チェックと登録をSupabase側で1トランザクションに行う（オーバーブッキング対策） */
async function bookReservation(r) {
  const { data, error } = await supabase.rpc("book_reservation", {
    p_id: r.id,
    p_date: r.date,
    p_slot: r.slot,
    p_counts: r.counts,
    p_total: r.total,
    p_people: r.people,
    p_name: r.name,
    p_phone: r.phone,
    p_email: r.email,
    p_note: r.note,
  });
  if (error) {
    console.error("book_reservation error", error);
    return { ok: false, reason: "error" };
  }
  return data?.[0] ?? { ok: false, reason: "error" };
}

/* 休業日の臨時予約。受付していない日は book_reservation が断るので、管理者の権限で直接登録する。
   営業設定は変えないので、お客様の予約画面は休業のまま */
async function insertClosedDayReservation(r) {
  const { error } = await supabase.from("reservations").insert({
    id: r.id, date: r.date, slot: r.slot, counts: r.counts, total: r.total, people: r.people,
    name: r.name, phone: r.phone, email: r.email, note: r.note,
    status: "active", checked_in: false, created_at: r.createdAt,
  });
  if (error) {
    console.error("closed day insert error", error);
    return { ok: false, reason: "error" };
  }
  return { ok: true };
}

async function updateReservation(id, fields) {
  // fields は DB カラム名（snake_case）で渡す
  const { error } = await supabase.from("reservations").update(fields).eq("id", id);
  if (error) {
    console.error("reservation update error", error);
    return false;
  }
  return true;
}

async function fetchSettings() {
  const { data, error } = await supabase
    .from("settings")
    .select("*")
    .eq("id", "main")
    .single();
  if (error || !data) {
    // 設定が未登録のときはデフォルト値を返す
    return { ...DEFAULT_SETTINGS };
  }
  return { ...DEFAULT_SETTINGS, ...data.data };
}

async function upsertSettings(settingsData) {
  const { error } = await supabase
    .from("settings")
    .upsert({ id: "main", data: settingsData });
  if (error) {
    console.error("settings upsert error", error);
    return false;
  }
  return true;
}

/* ============ 日付ヘルパー ============ */
function fmtDate(d) {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${dd}`;
}
function todayStr() {
  return fmtDate(new Date());
}
/* 予約人数とその日の枠。枠を超えた日は赤く表示 */
function PeopleOfFrame({ people, frame }) {
  if (frame == null) return <>{people}名<span className="muted">／停止</span></>;
  return <span className={people > frame ? "over" : ""}>{people}<span className="muted">／{frame}名</span></span>;
}

/* 一覧用の短い日付（例：2/6（土）） */
function mdDate(iso) {
  const [y, m, d] = iso.split("-").map(Number);
  return `${m}/${d}（${WEEKDAYS[new Date(y, m - 1, d).getDay()]}）`;
}

function jpDate(iso) {
  if (!iso) return "";
  const [y, m, d] = iso.split("-").map(Number);
  const w = WEEKDAYS[new Date(y, m - 1, d).getDay()];
  return `${y}年${m}月${d}日（${w}）`;
}
function yen(n) {
  return n.toLocaleString("ja-JP") + "円";
}

/* ============ 予約計算 ============ */
function calcTotal(counts) {
  return CATS.reduce((s, c) => s + (counts[c.key] || 0) * c.price, 0);
}
function calcPeople(counts) {
  return CATS.reduce((s, c) => s + (counts[c.key] || 0), 0);
}
function breakdownLines(counts) {
  return CATS.filter((c) => (counts[c.key] || 0) > 0).map(
    (c) => `${c.label} × ${counts[c.key]}名 … ${yen(counts[c.key] * c.price)}`
  );
}

function genId() {
  const s = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  let id = "";
  for (let i = 0; i < 6; i++) id += s[Math.floor(Math.random() * s.length)];
  return "YIG-" + id;
}

/* ============ メール文面 ============ */
function contactBlock() {
  return `${FARM.name}
メール：${FARM.email}
電話：${FARM.tel}
📍 Googleマップ: ${FARM.mapUrl}
📷 Instagram: ${FARM.instagram}`;
}
function customerMail(r) {
  return `${FARM.name}へのご予約、ありがとうございました。
下記にてご予約を承りました。

予約番号：${r.id}
予約名：${r.name} 様
予約日時：${jpDate(r.date)} ${r.slot}
予約内訳：
${breakdownLines(r.counts).map((l) => "　" + l).join("\n")}
　合計：${r.people}名　${yen(r.total)}

キャンセルの場合は下記よりお願いいたします。
キャンセルURL: https://yanbaru-ichigo.example.com/cancel/${r.id}

${contactBlock()}`;
}
function adminNewMail(r) {
  return `【新規予約】${FARM.name} 予約システム

予約番号：${r.id}
予約日時：${jpDate(r.date)} ${r.slot}
予約名：${r.name} 様
電話番号：${r.phone}
メール：${r.email}
内訳：
${breakdownLines(r.counts).map((l) => "　" + l).join("\n")}
合計：${r.people}名　${yen(r.total)}
備考：${r.note || "（なし）"}`;
}
function customerCancelMail(r) {
  return `${FARM.name}です。
下記のご予約のキャンセルを承りました。

予約番号：${r.id}
予約名：${r.name} 様
予約日時：${jpDate(r.date)} ${r.slot}

またのご予約を心よりお待ちしております。

${contactBlock()}`;
}
function adminCancelMail(r) {
  return `【キャンセル】${FARM.name} 予約システム

予約番号：${r.id}
予約日時：${jpDate(r.date)} ${r.slot}
予約名：${r.name} 様（${r.phone}）
人数：${r.people}名　${yen(r.total)}`;
}

/* ============ 管理者キャンセル通知メール ============ */
function adminCancelNotifyMail(r, reason) {
  return `まことに申し訳ございませんが、${reason}によりこのご予約はキャンセルさせていただきました。

このキャンセルに身に覚えがない場合はお手数ですが、やんばるいちご園までご連絡ください。

やんばるいちご園
電話: ${FARM.tel}
メール: ${FARM.email}`;
}

/* ============ 共通UI ============ */
/* free: 管理画面の電話予約用。数字を直接入力でき、30人の上限もない（団体向け） */
function Stepper({ value, onChange, free }) {
  const max = free ? 999 : 30;
  return (
    <div className="stepper">
      <button type="button" className="step-btn" onClick={() => onChange(Math.max(0, value - 1))} aria-label="減らす">−</button>
      {free ? (
        <input className="step-input" inputMode="numeric" value={value || ""} placeholder="0" aria-label="人数"
          onChange={(e) => onChange(Math.min(max, Number(e.target.value.normalize("NFKC").replace(/\D/g, "")) || 0))}
          onFocus={(e) => e.target.select()} />
      ) : (
        <span className="step-num">{value}</span>
      )}
      <button type="button" className="step-btn" onClick={() => onChange(Math.min(max, value + 1))} aria-label="増やす">＋</button>
    </div>
  );
}

function linkify(text) {
  const parts = text.split(/(\[[^\]]+\]\(https?:\/\/[^\s)]+\)|https?:\/\/[^\s]+)/g);
  return parts.map((p, i) => {
    const labeled = p.match(/^\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)$/);
    if (labeled) {
      return (
        <a key={i} href={labeled[2]} target="_blank" rel="noreferrer" className="mail-link">{labeled[1]}</a>
      );
    }
    if (/^https?:\/\//.test(p)) {
      return (
        <a key={i} href={p} target="_blank" rel="noreferrer" className="mail-link">{p}</a>
      );
    }
    return p;
  });
}

function MailPreview({ title, to, body }) {
  return (
    <div className="mail-box">
      <div className="mail-head">
        <span className="mail-tag">メール送信内容</span>
        <div className="mail-title">{title}</div>
        <div className="mail-to">宛先：{to}</div>
      </div>
      <pre className="mail-body">{linkify(body)}</pre>
    </div>
  );
}

function PhoneBox() {
  return (
    <div className="phone-box">
      <div className="phone-title">お電話でお問い合わせください</div>
      <a className="phone-num" href={`tel:${FARM.tel.replace(/-/g, "")}`}>{FARM.tel}</a>
      {FARM.telHours && <div>営業時間：{FARM.telHours}</div>}
    </div>
  );
}

/* カレンダー */
function Calendar({ ym, setYm, selected, onSelect, publicDays }) {
  const [year, month] = ym;
  const first = new Date(year, month, 1);
  const startDow = first.getDay();
  const daysInMonth = new Date(year, month + 1, 0).getDate();
  const today = todayStr();
  const cells = [];
  for (let i = 0; i < startDow; i++) cells.push(null);
  for (let d = 1; d <= daysInMonth; d++) cells.push(d);

  const prev = () => setYm(month === 0 ? [year - 1, 11] : [year, month - 1]);
  const next = () => setYm(month === 11 ? [year + 1, 0] : [year, month + 1]);

  return (
    <div className="calendar">
      <div className="cal-nav">
        <button type="button" className="cal-arrow" onClick={prev}>◀</button>
        <div className="cal-title">{year}年 {month + 1}月</div>
        <button type="button" className="cal-arrow" onClick={next}>▶</button>
      </div>
      <div className="cal-grid cal-week">
        {WEEKDAYS.map((w, i) => (
          <div key={w} className={"cal-wd" + (i === 0 ? " sun" : i === 6 ? " sat" : "")}>{w}</div>
        ))}
      </div>
      <div className="cal-grid">
        {cells.map((d, i) => {
          if (d === null) return <div key={"e" + i} />;
          const iso = fmtDate(new Date(year, month, d));
          const isPast = iso < today;
          const status = publicDays?.[iso]; // "open" | "few" | "full" | undefined(読み込み中)
          const disabled = isPast || status === "full" || !status;
          // 締め切り後の当日は、押すと電話の案内が出る
          const tel = !isPast && !disabled && webClosed(iso);
          const mark = isPast ? "" : tel ? "☎" : status === "few" ? "△" : status === "open" ? "○" : status === "full" ? "×" : "";
          return (
            <button
              type="button"
              key={iso}
              disabled={disabled}
              onClick={() => onSelect(iso)}
              className={
                "cal-day" +
                (selected === iso ? " selected" : "") +
                (disabled ? " disabled" : "") +
                (iso === today ? " today" : "")
              }
            >
              <span className="cal-num">{d}</span>
              <span className={"cal-mark" + (mark === "×" ? " full" : mark === "△" ? " few" : "")}>{mark}</span>
            </button>
          );
        })}
      </div>
      <div className="cal-legend">○ 空きあり　△ 残りわずか　× 予約不可・満員　☎ お電話で受付</div>
    </div>
  );
}

/* ============ 予約フロー ============ */
function BookingApp({ goHome }) {
  const [step, setStep] = useState(1);
  const [ym, setYm] = useState(() => { const n = new Date(); return [n.getFullYear(), n.getMonth()]; });
  const [date, setDate] = useState("");
  const [slot, setSlot] = useState("");
  const [counts, setCounts] = useState({ adult: 0, elem: 0, senior: 0, child: 0 });
  const [name, setName] = useState("");
  const [phone, setPhone] = useState("");
  const [email, setEmail] = useState("");
  const [email2, setEmail2] = useState("");
  const [badDomain, setBadDomain] = useState("");
  const [note, setNote] = useState("");
  const [agreed, setAgreed] = useState(false);
  const [error, setError] = useState("");
  const [sending, setSending] = useState(false);
  const [done, setDone] = useState(null);
  const [overCapacity, setOverCapacity] = useState(false);
  const [checking, setChecking] = useState(false);

  // 顧客向け空き状況（○/△/×の判定結果のみ。定員・残り人数の生データは持たない）
  const [publicDays, setPublicDays] = useState({});
  const [publicSlots, setPublicSlots] = useState(null);

  const ymStr = () => { const [y, m] = ym; return `${y}-${String(m + 1).padStart(2, "0")}`; };

  const refreshPublicStatus = async (forDate) => {
    const res = await fetchPublicAvailability(ymStr(), forDate);
    setPublicDays((prev) => ({ ...prev, ...res.days }));
    if (forDate) setPublicSlots(res.slots || {});
  };

  useEffect(() => { refreshPublicStatus(date || undefined); }, [ym]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (!date) { setPublicSlots(null); return; }
    refreshPublicStatus(date);
  }, [date]); // eslint-disable-line react-hooks/exhaustive-deps

  const total = calcTotal(counts);
  const people = calcPeople(counts);
  const slotState = date && slot ? publicSlots?.[slot] : null;

  /* 人数が残り枠に入るか確認してから次へ進む */
  const confirmPeople = async () => {
    setChecking(true);
    const res = await fetchPublicAvailability(date.slice(0, 7), date, { slot, people });
    setChecking(false);
    if (res.fits === false) setOverCapacity(true);
    else setStep(3);
  };

  const mail = normalizeEmail(email);
  const mail2 = normalizeEmail(email2);
  const suggestion = suggestEmail(mail);

  /* ドメインがメールを受け取れることを確認してから確認画面へ */
  const confirmInfo = async () => {
    setChecking(true);
    const ok = await domainAcceptsMail(mail);
    setChecking(false);
    if (ok) setStep(4);
    else setBadDomain(mail.slice(mail.indexOf("@") + 1));
  };

  const submit = async () => {
    setError("");
    if (webClosed(date)) { // 入力中に締め切りを過ぎた
      setSlot("");
      setStep(1);
      return;
    }
    setSending(true);
    const r = {
      id: genId(),
      date, slot, counts, total, people,
      name: name.trim(), phone: phone.trim(), email: mail,
      note: note.trim(),
      createdAt: new Date().toISOString(),
    };
    const result = await bookReservation(r);
    if (!result.ok) {
      if (result.reason === "capacity_exceeded") {
        setOverCapacity(true);
        setSending(false);
        setStep(2);
        await refreshPublicStatus(date);
        return;
      } else if (result.reason === "closed") {
        setError("申し訳ありません。この時間帯は現在受付を停止しています。別の日時をお選びください。");
      } else {
        setError("保存に失敗しました。時間をおいて再度お試しください。");
      }
      setSending(false);
      setStep(1);
      await refreshPublicStatus(date || undefined);
      return;
    }
    // GAS にメール送信リクエストを送る（予約完了通知）
    sendToGAS({
      type: "booking",
      id: r.id,
      date: r.date,
      slot: r.slot,
      name: r.name,
      phone: r.phone,
      email: r.email,
      counts: r.counts,
      total: r.total,
      people: r.people,
      note: r.note,
      createdAt: r.createdAt,
    });
    setDone(r);
    setSending(false);
    // この予約でその日が満員になったら、管理者にメールする
    const after = await fetchPublicAvailability(r.date.slice(0, 7), r.date);
    if (after.days?.[r.date] === "full") {
      sendToGAS({ type: "day_full", date: r.date });
    }
  };

  if (done) {
    return (
      <div className="page">
        <div className="card center-card">
          <div className="big-icon">🍓</div>
          <h2 className="done-title">ご予約を承りました</h2>
          <p className="done-sub">予約番号：<b className="rid">{done.id}</b></p>
          <p className="done-note">キャンセルの際に必要になりますので、予約番号をお控えください。</p>
          <p className="done-note">確認メールを {done.email} にお送りしました。<br />届かない場合は、お手数ですがお電話ください（<a href={`tel:${FARM.tel.replace(/-/g, "")}`}>{FARM.tel}</a>）。</p>
        </div>
        <button type="button" className="btn primary wide" onClick={goHome}>トップへ戻る</button>
      </div>
    );
  }

  return (
    <div className="page">
      <div className="steps-bar">
        {["日時", "人数", "お客様情報", "確認"].map((s, i) => (
          <div key={s} className={"steps-item" + (step === i + 1 ? " on" : step > i + 1 ? " past" : "")}>
            <span className="steps-dot">{i + 1}</span>{s}
          </div>
        ))}
      </div>
      {error && <div className="alert">{error}</div>}

      {step === 1 && (
        <div className="card">
          <h2 className="sec-title">ご希望の日付を選択</h2>
          <Calendar ym={ym} setYm={setYm} selected={date} onSelect={(d) => { setDate(d); setSlot(""); setOverCapacity(false); }} publicDays={publicDays} />
          {date && webClosed(date) && (
            <>
              <p className="muted">{jpDate(date)} のネット予約は、当日の朝{WEB_CLOSE_HOUR}時で締め切りました。</p>
              <PhoneBox />
            </>
          )}
          {date && !webClosed(date) && (
            <>
              <h2 className="sec-title">{jpDate(date)} の時間を選択</h2>
              <div className="slot-list">
                {SLOTS.filter((s) => publicSlots?.[s] && publicSlots[s] !== "closed").map((s) => {
                  const ss = publicSlots[s];
                  const dis = ss === "full";
                  return (
                    <button type="button" key={s} disabled={dis}
                      className={"slot-btn" + (slot === s ? " selected" : "") + (dis ? " disabled" : "")}
                      onClick={() => { setSlot(s); setOverCapacity(false); }}>
                      <span className="slot-time">{s}</span>
                      <span className="slot-info">{dis ? "満員" : ss === "few" ? "残りわずか" : "空きあり"}</span>
                    </button>
                  );
                })}
              </div>
            </>
          )}
          <div className="btn-row">
            <button type="button" className="btn ghost" onClick={goHome}>戻る</button>
            <button type="button" className="btn primary" disabled={!date || !slot || webClosed(date)} onClick={() => setStep(2)}>次へ</button>
          </div>
        </div>
      )}

      {step === 2 && (
        <div className="card">
          <h2 className="sec-title">人数の入力</h2>
          <p className="muted">{jpDate(date)} {slot}{slotState === "few" ? "（残りわずか）" : ""}</p>
          {CATS.map((c) => (
            <div key={c.key} className="cat-row">
              <div>
                <div className="cat-label">{c.label}</div>
                <div className="cat-price">{yen(c.price)}</div>
              </div>
              <Stepper value={counts[c.key]} onChange={(v) => { setCounts({ ...counts, [c.key]: v }); setOverCapacity(false); }} />
            </div>
          ))}
          <div className="total-box">
            <span>合計 {people}名</span>
            <span className="total-yen">{yen(total)}</span>
          </div>
          {overCapacity && (
            <>
              <div className="alert">ご希望の人数は、この時間の予約枠を超えています。</div>
              <PhoneBox />
            </>
          )}
          <div className="btn-row">
            <button type="button" className="btn ghost" onClick={() => setStep(1)}>戻る</button>
            <button type="button" className="btn primary" disabled={people === 0 || overCapacity || checking} onClick={confirmPeople}>次へ</button>
          </div>
        </div>
      )}

      {step === 3 && (
        <div className="card">
          <h2 className="sec-title">お客様情報の入力</h2>
          <label className="fld">お名前<span className="req">必須</span>
            <input value={name} onChange={(e) => setName(e.target.value)} placeholder="例）山田 花子" />
          </label>
          <label className="fld">電話番号<span className="req">必須</span>
            <input value={phone} onChange={(e) => setPhone(e.target.value)} inputMode="tel" placeholder="例）090-1234-5678" />
          </label>
          <label className="fld">メールアドレス<span className="req">必須</span>
            <input type="text" inputMode="email" value={email} onChange={(e) => { setEmail(e.target.value); setBadDomain(""); }}
              onBlur={() => setEmail(mail)} autoCapitalize="none" autoCorrect="off" placeholder="例）hanako@example.com" />
          </label>
          {suggestion && (
            <button type="button" className="email-suggest" onClick={() => { setEmail(suggestion); setEmail2(""); setBadDomain(""); }}>
              もしかして <b>{suggestion}</b> ですか？（タップで直す）
            </button>
          )}
          <label className="fld">メールアドレス（確認のためもう一度）<span className="req">必須</span>
            <input type="text" inputMode="email" value={email2} onChange={(e) => setEmail2(e.target.value)}
              onPaste={(e) => e.preventDefault()} onDrop={(e) => e.preventDefault()}
              onBlur={() => setEmail2(mail2)} autoComplete="off" autoCapitalize="none" autoCorrect="off" placeholder="貼り付けはできません" />
          </label>
          {mail2 && mail !== mail2 && <div className="alert">メールアドレスが一致していません。</div>}
          {badDomain && <div className="alert">「@{badDomain}」あてのメールは届かないようです。入力内容をご確認ください。</div>}
          <label className="fld">備考（自由入力）
            <textarea value={note} onChange={(e) => setNote(e.target.value)} rows={3} placeholder="車いすでの来園、アレルギーのご相談など" />
          </label>
          <div className="btn-row">
            <button type="button" className="btn ghost" onClick={() => setStep(2)}>戻る</button>
            <button type="button" className="btn primary"
              disabled={!name.trim() || !phone.trim() || !isEmailFormat(mail) || mail !== mail2 || !!badDomain || checking}
              onClick={confirmInfo}>{checking ? "確認中…" : "入力内容を確認"}</button>
          </div>
        </div>
      )}

      {step === 4 && (
        <div className="card">
          <h2 className="sec-title">ご予約内容の確認</h2>
          <table className="conf-table"><tbody>
            <tr><th>予約日時</th><td>{jpDate(date)} {slot}〜</td></tr>
            <tr><th>人数・料金</th><td>{breakdownLines(counts).map((l) => <div key={l}>{l}</div>)}<div className="conf-total">合計 {people}名　{yen(total)}</div></td></tr>
            <tr><th>お名前</th><td>{name} 様</td></tr>
            <tr><th>電話番号</th><td>{phone}</td></tr>
            <tr><th>メール</th><td>{mail}</td></tr>
            <tr><th>備考</th><td>{note || "（なし）"}</td></tr>
          </tbody></table>
          <div className="terms">
            <div className="terms-title">ご来園にあたって</div>
            <ul>{TERMS.map((t) => <li key={t}>{t}</li>)}</ul>
            <label className="agree">
              <input type="checkbox" checked={agreed} onChange={(e) => setAgreed(e.target.checked)} />
              上記の内容に同意します
            </label>
          </div>
          <div className="btn-row">
            <button type="button" className="btn ghost" onClick={() => setStep(3)}>戻る</button>
            <button type="button" className="btn primary" disabled={!agreed || sending} onClick={submit}>
              {sending ? "送信中…" : "同意して予約を送信"}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

/* ============ キャンセル ============ */
function CancelApp({ settings, refresh, goHome }) {
  const [rid, setRid] = useState("");
  const [phone, setPhone] = useState("");
  const [target, setTarget] = useState(null);
  const [error, setError] = useState("");
  const [confirm, setConfirm] = useState(false);
  const [cancelled, setCancelled] = useState(null);
  const [busy, setBusy] = useState(false);

  const search = async () => {
    setError("");
    const r = await lookupReservationForCancel(rid.trim(), phone.trim());
    if (!r) { setError("予約が見つかりませんでした。予約番号と電話番号をご確認ください。"); return; }
    setTarget(r);
  };

  const doCancel = async () => {
    setBusy(true);
    const r = await cancelReservationRpc(target.id, target.phone);
    if (r) {
      await refresh();
      // GAS にキャンセル通知を送る（お客様キャンセル）
      sendToGAS({
        type: "cancel",
        id: r.id,
        date: r.date,
        slot: r.slot,
        name: r.name,
        phone: r.phone,
        email: r.email,
        counts: r.counts,
        total: r.total,
        people: r.people,
        note: r.note,
      });
      setCancelled(r);
    } else {
      setError("この予約はすでに処理されています。最初からやり直してください。");
      setTarget(null);
    }
    setConfirm(false);
    setBusy(false);
  };

  if (cancelled) {
    return (
      <div className="page">
        <div className="card center-card">
          <div className="big-icon">🌱</div>
          <h2 className="done-title">予約はキャンセルされました</h2>
          <p className="done-sub">またのご予約お待ちしております。</p>
        </div>
        <button type="button" className="btn primary wide" onClick={goHome}>トップへ戻る</button>
      </div>
    );
  }

  return (
    <div className="page">
      {!target ? (
        <div className="card">
          <h2 className="sec-title">ご予約のキャンセル</h2>
          <p className="muted">確認メールに記載の予約番号と、ご予約時の電話番号を入力してください。</p>
          {error && <div className="alert">{error}</div>}
          <label className="fld">予約番号
            <input value={rid} onChange={(e) => setRid(e.target.value)} placeholder="例）YIG-ABC123" />
          </label>
          <label className="fld">電話番号
            <input value={phone} onChange={(e) => setPhone(e.target.value)} inputMode="tel" placeholder="ご予約時の電話番号" />
          </label>
          <div className="btn-row">
            <button type="button" className="btn ghost" onClick={goHome}>戻る</button>
            <button type="button" className="btn primary" disabled={!rid.trim() || !phone.trim()} onClick={search}>予約を照会する</button>
          </div>
        </div>
      ) : (
        <div className="card">
          <h2 className="sec-title">ご予約内容</h2>
          <table className="conf-table"><tbody>
            <tr><th>予約番号</th><td>{target.id}</td></tr>
            <tr><th>予約日時</th><td>{jpDate(target.date)} {target.slot}〜</td></tr>
            <tr><th>お名前</th><td>{target.name} 様</td></tr>
            <tr><th>人数・料金</th><td>{breakdownLines(target.counts).map((l) => <div key={l}>{l}</div>)}<div className="conf-total">合計 {target.people}名　{yen(target.total)}</div></td></tr>
          </tbody></table>
          <div className="btn-row">
            <button type="button" className="btn ghost" onClick={() => setTarget(null)}>戻る</button>
            <button type="button" className="btn danger" onClick={() => setConfirm(true)}>予約をキャンセルする</button>
          </div>
        </div>
      )}
      {confirm && (
        <div className="modal-bg">
          <div className="modal">
            <p className="modal-msg">キャンセルしてよろしいですか？</p>
            <div className="btn-row modal-btns">
              <button type="button" className="btn ghost" onClick={() => setConfirm(false)}>いいえ</button>
              <button type="button" className="btn danger" disabled={busy} onClick={doCancel}>{busy ? "処理中…" : "はい"}</button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
/* ============ 管理者アプリ ============ */
function AdminApp({ session, settings, saveSettings, reloadSettings, goHome }) {
  const [pw, setPw] = useState("");
  const [pwErr, setPwErr] = useState("");
  const [signingIn, setSigningIn] = useState(false);
  const [tab, setTab] = useState("dash");
  const [reservations, setReservations] = useState([]);

  const refreshReservations = async () => {
    setReservations(await fetchReservations());
  };

  useEffect(() => {
    if (session) refreshReservations();
  }, [session]);

  const doLogin = async (e) => {
    e.preventDefault();
    // 自動入力は画面の状態に反映されないことがあるので、入力欄の値を直接読む
    const password = e.currentTarget.elements.password.value;
    if (!password || signingIn) return;
    setSigningIn(true);
    setPwErr("");
    const { error } = await supabase.auth.signInWithPassword({ email: ADMIN_EMAIL, password });
    if (error) setPwErr("パスワードが違います");
    setSigningIn(false);
  };

  if (!session) {
    return (
      <div className="page">
        <div className="card center-card">
          <h2 className="sec-title">管理者ログイン</h2>
          {pwErr && <div className="alert">{pwErr}</div>}
          {/* formとユーザー名があると、スマホやパソコンがパスワードを保存・自動入力できる */}
          <form onSubmit={doLogin}>
            <label className="fld">ユーザー名
              <input type="text" name="username" autoComplete="username" value={ADMIN_EMAIL} readOnly />
            </label>
            <label className="fld">パスワード
              <input type="password" name="password" autoComplete="current-password" value={pw} onChange={(e) => setPw(e.target.value)} />
            </label>
            <div className="btn-row">
              <button type="button" className="btn ghost" onClick={goHome}>戻る</button>
              <button type="submit" className="btn primary" disabled={signingIn}>ログイン</button>
            </div>
          </form>
        </div>
      </div>
    );
  }

  return (
    <div className="page">
      <div className="admin-tabs">
        {[["dash", "予約状況"], ["checkin", "本日の受付"], ["settings", "設定"]].map(([k, l]) => (
          <button type="button" key={k} className={"tab-btn" + (tab === k ? " on" : "")} onClick={() => { setTab(k); reloadSettings(); refreshReservations(); }}>{l}</button>
        ))}
        <button type="button" className="tab-btn exit" onClick={goHome}>管理画面を出る</button>
      </div>
      {tab === "dash" && <AdminDash reservations={reservations} refresh={refreshReservations} settings={settings} />}
      {tab === "checkin" && <AdminCheckin reservations={reservations} refresh={refreshReservations} />}
      {tab === "settings" && <AdminSettings settings={settings} saveSettings={saveSettings} reservations={reservations} />}
    </div>
  );
}

/* --- 電話予約の登録 --- */
const EMPTY_COUNTS = { adult: 0, elem: 0, senior: 0, child: 0 };

function PhoneBookingForm({ reservations, refresh, settings }) {
  const [open, setOpen] = useState(false);
  const [date, setDate] = useState("");
  const [slot, setSlot] = useState("");
  const [counts, setCounts] = useState(EMPTY_COUNTS);
  const [name, setName] = useState("");
  const [phone, setPhone] = useState("");
  const [email, setEmail] = useState("");
  const [note, setNote] = useState("");
  const [msg, setMsg] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  const people = calcPeople(counts);
  const total = calcTotal(counts);
  // お客様が予約できる時間が1つも無い日。団体の臨時予約として、どの時間でも登録できる
  const dayOff = !!date && SLOTS.every((s) => slotStatus(date, s, reservations, settings).closed);
  const slots = date
    ? ALL_SLOTS.map((s) => ({ s, st: slotStatus(date, s, reservations, settings) })).filter((x) => dayOff || !x.st.closed)
    : [];
  const st = slots.find((x) => x.s === slot)?.st;
  const over = !dayOff && !!st && people > st.remaining;
  const overOnDayOff = dayOff && !!st && st.booked + people > st.capacity;

  const register = async () => {
    setBusy(true);
    setMsg("");
    setError("");
    const r = {
      id: genId(),
      date, slot, counts, total, people,
      name: name.trim(), phone: phone.trim(), email: normalizeEmail(email),
      note: `${PHONE_MARK}${note.trim()}`,
      createdAt: new Date().toISOString(),
    };
    const result = dayOff ? await insertClosedDayReservation(r) : await bookReservation(r);
    if (!result.ok) {
      setError(result.reason === "capacity_exceeded" || result.reason === "closed"
        ? "この時間の予約枠に入りません。「営業設定」で定員を増やしてから、もう一度登録してください。"
        : "登録できませんでした。時間をおいて再度お試しください。");
      await refresh();
      setBusy(false);
      return;
    }
    if (r.email) sendToGAS({ type: "booking", ...r });
    await refresh();
    setMsg(`登録しました（${jpDate(date)} ${slot}〜 ${r.name} 様 ${people}名）`);
    setSlot(""); setCounts(EMPTY_COUNTS); setName(""); setPhone(""); setEmail(""); setNote("");
    setBusy(false);
    if (dayOff) return; // 休業日は「満員」のお知らせを送らない
    const after = await fetchPublicAvailability(r.date.slice(0, 7), r.date);
    if (after.days?.[r.date] === "full") sendToGAS({ type: "day_full", date: r.date });
  };

  if (!open) {
    return (
      <div className="card">
        <button type="button" className="btn primary wide" onClick={() => setOpen(true)}>電話予約を登録する</button>
      </div>
    );
  }

  return (
    <div className="card">
      <h2 className="sec-title">電話予約の登録</h2>
      {msg && <div className="toast">{msg}</div>}
      <label className="fld">日付<span className="req">必須</span>
        <input type="date" min={todayStr()} value={date} onChange={(e) => { setDate(e.target.value); setSlot(""); setMsg(""); setError(""); }} />
      </label>
      {dayOff && <div className="alert">この日は休業日です。団体の臨時予約として登録できます。お客様の予約画面は休業のままです。</div>}
      <label className="fld">時間<span className="req">必須</span>
        <select value={slot} onChange={(e) => { setSlot(e.target.value); setError(""); }}>
          <option value="">選択してください</option>
          {slots.map(({ s, st: x }) => (
            <option key={s} value={s}>{dayOff ? `${s}${x.booked ? `（予約${x.booked}名）` : ""}` : `${s}（残り${x.remaining}名）`}</option>
          ))}
        </select>
      </label>
      {CATS.map((c) => (
        <div key={c.key} className="cat-row">
          <div className="cat-label">{c.label}</div>
          <Stepper free value={counts[c.key]} onChange={(v) => { setCounts({ ...counts, [c.key]: v }); setError(""); }} />
        </div>
      ))}
      <div className="total-box">
        <span>合計 {people}名</span>
        <span className="total-yen">{yen(total)}</span>
      </div>
      <label className="fld">お名前<span className="req">必須</span>
        <input value={name} onChange={(e) => setName(e.target.value)} />
      </label>
      <label className="fld">電話番号<span className="req">必須</span>
        <input value={phone} onChange={(e) => setPhone(e.target.value)} inputMode="tel" />
      </label>
      <label className="fld">メールアドレス（入力すると予約確認メールを送ります）
        <input value={email} onChange={(e) => setEmail(e.target.value)} inputMode="email" />
      </label>
      <label className="fld">備考
        <textarea value={note} onChange={(e) => setNote(e.target.value)} rows={2} />
      </label>
      {over && <div className="alert">残り{st.remaining}名の枠を超えています。「営業設定」で定員を増やすと登録できます。</div>}
      {overOnDayOff && <div className="alert">通常の定員（{st.capacity}名）を超えています。休業日の団体予約なので、このまま登録できます。</div>}
      {error && <div className="alert">{error}</div>}
      <div className="btn-row">
        <button type="button" className="btn ghost" onClick={() => { setOpen(false); setMsg(""); setError(""); }}>入力をやめる</button>
        <button type="button" className="btn primary" onClick={register}
          disabled={busy || !date || !slot || people === 0 || over || !name.trim() || !phone.trim() || (!!email.trim() && !email.includes("@"))}>
          {busy ? "登録中…" : dayOff ? "休業日に登録する" : "登録する"}
        </button>
      </div>
    </div>
  );
}

/* --- 予約状況（月別・日別・時間帯別 + Excel出力） --- */
function AdminDash({ reservations, refresh, settings }) {
  const n = new Date();
  const [ym, setYm] = useState([n.getFullYear(), n.getMonth()]);
  const [selDate, setSelDate] = useState("");
  const [year, month] = ym;

  /* --- 管理者キャンセル --- */
  const [cancelTarget, setCancelTarget] = useState(null);
  const [cancelReason, setCancelReason] = useState("");
  const [cancelStep, setCancelStep] = useState("reason"); // "reason" | "confirm" | "final"
  const [cancelBusy, setCancelBusy] = useState(false);
  const [cancelDone, setCancelDone] = useState(null);

  const openCancel = (r) => {
    setCancelTarget(r);
    setCancelReason("");
    setCancelStep("reason");
    setCancelDone(null);
  };
  const closeCancel = () => {
    setCancelTarget(null);
    setCancelDone(null);
  };
  const proceedToConfirm = () => setCancelStep("confirm");
  const proceedToFinal = () => setCancelStep("final");
  const execCancel = async () => {
    setCancelBusy(true);
    const noteValue = cancelTarget.note
      ? `${cancelTarget.note}｜管理者キャンセル: ${cancelReason}`
      : `管理者キャンセル: ${cancelReason}`;
    const ok = await updateReservation(cancelTarget.id, {
      status: "cancelled",
      note: noteValue,
    });
    if (ok) {
      await refresh();
      // GAS に管理者キャンセル通知を送る
      if (cancelTarget.email) sendToGAS({
        type: "admin_cancel",
        id: cancelTarget.id,
        date: cancelTarget.date,
        slot: cancelTarget.slot,
        name: cancelTarget.name,
        phone: cancelTarget.phone,
        email: cancelTarget.email,
        counts: cancelTarget.counts,
        total: cancelTarget.total,
        people: cancelTarget.people,
        note: noteValue,
        reason: cancelReason,
      });
      setCancelDone({ ...cancelTarget, status: "cancelled", note: noteValue });
    }
    setCancelBusy(false);
  };
  const ymStr = `${year}-${String(month + 1).padStart(2, "0")}`;

  const monthRes = reservations.filter((r) => r.date.startsWith(ymStr));
  const active = monthRes.filter((r) => r.status === "active");
  const mPeople = active.reduce((s, r) => s + r.people, 0);
  const mSales = active.reduce((s, r) => s + r.total, 0);

  const byDate = {};
  for (const r of active) {
    byDate[r.date] = byDate[r.date] || { people: 0, sales: 0, count: 0 };
    byDate[r.date].people += r.people;
    byDate[r.date].sales += r.total;
    byDate[r.date].count += 1;
  }
  const dates = Object.keys(byDate).sort();

  const exportExcel = () => {
    const rows = monthRes
      .sort((a, b) => a.date.localeCompare(b.date) || ALL_SLOTS.indexOf(a.slot) - ALL_SLOTS.indexOf(b.slot))
      .map((r) => ({
        "予約番号": r.id, "予約日": r.date, "時間": r.slot,
        "状態": r.status === "active" ? "予約中" : "キャンセル",
        "お名前": r.name, "電話番号": r.phone, "メール": r.email,
        "大人": r.counts.adult || 0, "小学生": r.counts.elem || 0,
        "シニア": r.counts.senior || 0, "幼児": r.counts.child || 0,
        "合計人数": r.people, "料金合計": r.total,
        "来園チェック": r.checkedIn ? "来園済" : "",
        "備考": r.note || "", "予約受付日時": r.createdAt,
      }));
    const daily = dates.map((d) => ({
      "日付": d, "予約件数": byDate[d].count, "合計人数": byDate[d].people, "売上": byDate[d].sales,
    }));
    daily.push({ "日付": "月合計", "予約件数": active.length, "合計人数": mPeople, "売上": mSales });
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(rows.length ? rows : [{ "予約番号": "データなし" }]), "予約一覧");
    XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(daily), "日別集計");
    XLSX.writeFile(wb, `やんばるいちご園_予約_${ymStr}.xlsx`);
  };

  const exportReception = () => {
    const day = reservations.filter((r) => r.date === selDate);
    const slots = sheetSlots(selDate, reservations, settings);
    const ws = receptionSheet(XLSXStyle, `${FARM.name} 受付表　${jpDate(selDate)}`, slots, day);
    const wb = XLSXStyle.utils.book_new();
    XLSXStyle.utils.book_append_sheet(wb, ws, "受付表");
    XLSXStyle.writeFile(wb, `やんばるいちご園_受付表_${selDate}.xlsx`);
  };

  return (
    <>
      <PhoneBookingForm reservations={reservations} refresh={refresh} settings={settings} />

      <div className="card">
        <div className="cal-nav">
          <button type="button" className="cal-arrow" onClick={() => { setYm(month === 0 ? [year - 1, 11] : [year, month - 1]); setSelDate(""); }}>◀</button>
          <div className="cal-title">{year}年 {month + 1}月の予約状況</div>
          <button type="button" className="cal-arrow" onClick={() => { setYm(month === 11 ? [year + 1, 0] : [year, month + 1]); setSelDate(""); }}>▶</button>
        </div>
        <div className="stat-row">
          <div className="stat"><div className="stat-label">予約件数</div><div className="stat-val">{active.length}<small>件</small></div></div>
          <div className="stat"><div className="stat-label">合計人数</div><div className="stat-val">{mPeople}<small>名</small></div></div>
          <div className="stat"><div className="stat-label">売上見込</div><div className="stat-val">{mSales.toLocaleString()}<small>円</small></div></div>
        </div>
        <button type="button" className="btn green wide" onClick={exportExcel}>この月をExcel出力（.xlsx）</button>
      </div>

      <div className="card">
        <h2 className="sec-title">日別の予約状況</h2>
        {dates.length === 0 ? (
          <p className="muted">この月の予約はまだありません。</p>
        ) : (
          <table className="list-table day-table">
            <thead><tr><th>日付</th><th>件数</th><th>人数／枠</th><th>売上</th></tr></thead>
            <tbody>
              {dates.map((d) => (
                <tr key={d} className={"clickable" + (selDate === d ? " sel" : "")} onClick={() => setSelDate(selDate === d ? "" : d)}>
                  <td>{mdDate(d)}</td><td>{byDate[d].count}件</td>
                  <td><PeopleOfFrame people={byDate[d].people} frame={dayFrame(d, reservations, settings)} /></td>
                  <td>{yen(byDate[d].sales)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
        <p className="muted small">日付をタップすると時間帯別の内訳が表示されます。「枠」はその日に受け付けられる人数です（9時台は、予約がある時間の分だけ足します）。</p>
      </div>

      {selDate && (
        <div className="card">
          <h2 className="sec-title">{jpDate(selDate)}｜時間帯別</h2>
          <button type="button" className="btn green wide" onClick={exportReception}>この日の受付表をExcel出力（.xlsx）</button>
          {ALL_SLOTS.map((s) => {
            const list = reservations.filter((r) => r.date === selDate && r.slot === s);
            const act = list.filter((r) => r.status === "active");
            if (list.length === 0) return null;
            return (
              <div key={s} className="slot-block">
                <div className="slot-block-head">
                  <b>{s}〜</b>
                  <span>{act.reduce((x, r) => x + r.people, 0)}名 ／ {yen(act.reduce((x, r) => x + r.total, 0))}</span>
                </div>
                {list.map((r) => (
                  <div key={r.id} className={"res-line" + (r.status === "cancelled" ? " cancelled" : "")}>
                    <div className="res-main">
                      <b>{r.name} 様</b>（{r.people}名・{yen(r.total)}）
                      {r.status === "cancelled" && <span className="badge red">キャンセル</span>}
                      {r.checkedIn && <span className="badge green">来園済</span>}
                      {r.status === "active" && (
                        <button type="button" className="btn small admin-cancel-btn" onClick={() => openCancel(r)}>キャンセル</button>
                      )}
                    </div>
                    <div className="res-sub">{r.id}｜{r.phone}｜{breakdownLines(r.counts).join("、")}{r.note ? `｜備考：${r.note}` : ""}</div>
                  </div>
                ))}
              </div>
            );
          })}
        </div>
      )}

      {/* 管理者キャンセルモーダル */}
      {cancelTarget && !cancelDone && (
        <div className="modal-bg">
          <div className="modal admin-cancel-modal">
            {cancelStep === "reason" && (
              <>
                <p className="modal-msg">予約のキャンセル</p>
                <div className="cancel-target-info">
                  <div><b>{cancelTarget.name} 様</b>（{cancelTarget.people}名・{yen(cancelTarget.total)}）</div>
                  <div className="res-sub">{jpDate(cancelTarget.date)} {cancelTarget.slot}〜｜{cancelTarget.id}</div>
                </div>
                <label className="fld cancel-reason-fld">キャンセル理由<span className="req">必須</span>
                  <textarea value={cancelReason} onChange={(e) => setCancelReason(e.target.value)} rows={3} placeholder="例）台風接近のため臨時休園" />
                </label>
                <div className="btn-row modal-btns">
                  <button type="button" className="btn ghost" onClick={closeCancel}>閉じる</button>
                  <button type="button" className="btn danger" disabled={!cancelReason.trim()} onClick={proceedToConfirm}>次へ</button>
                </div>
              </>
            )}
            {cancelStep === "confirm" && (
              <>
                <p className="modal-msg">本当にキャンセルしますか？</p>
                <div className="cancel-target-info">
                  <div><b>{cancelTarget.name} 様</b>（{cancelTarget.people}名・{yen(cancelTarget.total)}）</div>
                  <div className="res-sub">{jpDate(cancelTarget.date)} {cancelTarget.slot}〜｜{cancelTarget.id}</div>
                  <div className="cancel-reason-preview">理由：{cancelReason}</div>
                </div>
                <div className="btn-row modal-btns">
                  <button type="button" className="btn ghost" onClick={() => setCancelStep("reason")}>戻る</button>
                  <button type="button" className="btn danger" onClick={proceedToFinal}>はい</button>
                </div>
              </>
            )}
            {cancelStep === "final" && (
              <>
                <p className="modal-msg">この操作は取り消せません。よろしければ実行してください。</p>
                <div className="cancel-target-info">
                  <div><b>{cancelTarget.name} 様</b>（{cancelTarget.people}名・{yen(cancelTarget.total)}）</div>
                  <div className="res-sub">{jpDate(cancelTarget.date)} {cancelTarget.slot}〜｜{cancelTarget.id}</div>
                </div>
                <div className="btn-row modal-btns">
                  <button type="button" className="btn ghost" onClick={() => setCancelStep("confirm")}>戻る</button>
                  <button type="button" className="btn danger" disabled={cancelBusy} onClick={execCancel}>
                    {cancelBusy ? "処理中…" : "キャンセルを実行"}
                  </button>
                </div>
              </>
            )}
          </div>
        </div>
      )}

      {/* 管理者キャンセル完了 + メール通知 */}
      {cancelDone && (
        <div className="modal-bg">
          <div className="modal admin-cancel-modal cancel-done-modal">
            <div className="big-icon">🌱</div>
            <p className="modal-msg">キャンセルが完了しました</p>
            <div className="cancel-target-info">
              <div><b>{cancelDone.name} 様</b>（{cancelDone.people}名・{yen(cancelDone.total)}）</div>
              <div className="res-sub">{jpDate(cancelDone.date)} {cancelDone.slot}〜｜{cancelDone.id}</div>
            </div>
            <button type="button" className="btn primary wide" onClick={closeCancel}>閉じる</button>
          </div>
        </div>
      )}
    </>
  );
}

/* --- 本日の受付（来園チェック） --- */
function AdminCheckin({ reservations, refresh }) {
  const [date, setDate] = useState(todayStr());
  const [busyId, setBusyId] = useState("");
  const list = reservations.filter((r) => r.date === date && r.status === "active")
    .sort((a, b) => ALL_SLOTS.indexOf(a.slot) - ALL_SLOTS.indexOf(b.slot));

  const toggle = async (id, currentCheckedIn) => {
    setBusyId(id);
    await updateReservation(id, { checked_in: !currentCheckedIn });
    await refresh();
    setBusyId("");
  };

  const doneCount = list.filter((r) => r.checkedIn).length;

  return (
    <div className="card">
      <h2 className="sec-title">受付・来園チェック</h2>
      <label className="fld">対象日
        <input type="date" value={date} onChange={(e) => setDate(e.target.value)} />
      </label>
      <p className="muted">{jpDate(date)}｜{list.length}組（来園済 {doneCount}組）</p>
      {list.length === 0 ? (
        <p className="muted">この日の予約はありません。</p>
      ) : (
        list.map((r) => (
          <div key={r.id} className={"checkin-row" + (r.checkedIn ? " done" : "")}>
            <label className="checkin-label">
              <input type="checkbox" checked={!!r.checkedIn} disabled={busyId === r.id} onChange={() => toggle(r.id, r.checkedIn)} />
              <span>
                <b>{r.slot}〜　{r.name} 様</b>（{r.people}名・{yen(r.total)}）
                <span className="res-sub block">{r.phone}｜{breakdownLines(r.counts).join("、")}{r.note ? `｜備考：${r.note}` : ""}</span>
              </span>
            </label>
            {r.checkedIn && <span className="badge green">来園済</span>}
          </div>
        ))
      )}
    </div>
  );
}

/* --- 設定（基本・月別・カレンダー式の日別設定） --- */
function AdminSettings({ settings, saveSettings, reservations }) {
  const now0 = new Date();
  const [msg, setMsg] = useState("");
  const flash = (t) => { setMsg(t); setTimeout(() => setMsg(""), 2500); };

  const [cap, setCap] = useState(settings.defaultCapacity);
  const [dayCap, setDayCap] = useState(settings.defaultDayCapacity ?? "");
  const [actSlots, setActSlots] = useState(settings.activeSlots ?? [...SLOTS]);
  const toggleActSlot = (s) => {
    setActSlots(actSlots.includes(s) ? actSlots.filter((x) => x !== s) : [...SLOTS].filter((x) => actSlots.includes(x) || x === s));
  };
  const [ym, setYm] = useState([now0.getFullYear(), now0.getMonth()]);
  const [mDraft, setMDraft] = useState(null);
  const [selDate, setSelDate] = useState("");
  const [draft, setDraft] = useState(null);
  const [newPw, setNewPw] = useState("");

  const [year, month] = ym;
  const ymKey = `${year}-${String(month + 1).padStart(2, "0")}`;

  useEffect(() => {
    const m = settings.monthSettings?.[ymKey] || {};
    setMDraft({
      slotCapacity: m.slotCapacity ?? "",
      dayCapacity: m.dayCapacity ?? "",
      closedWeekdays: m.closedWeekdays ? [...m.closedWeekdays] : [],
    });
  }, [ymKey, settings]);

  /* --- 基本設定 --- */
  const saveDefault = async () => {
    await saveSettings({
      ...settings,
      activeSlots: actSlots,
      defaultCapacity: Math.max(0, Number(cap) || 0),
      defaultDayCapacity: dayCap === "" ? "" : Math.max(0, Number(dayCap) || 0),
    });
    flash("基本設定を保存しました");
  };

  /* --- 月別設定 --- */
  const toggleWd = (i) => {
    const list = mDraft.closedWeekdays.includes(i)
      ? mDraft.closedWeekdays.filter((x) => x !== i)
      : [...mDraft.closedWeekdays, i].sort();
    setMDraft({ ...mDraft, closedWeekdays: list });
  };
  const saveMonth = async () => {
    const all = { ...(settings.monthSettings || {}) };
    const entry = {};
    if (mDraft.slotCapacity !== "") entry.slotCapacity = Number(mDraft.slotCapacity);
    if (mDraft.dayCapacity !== "") entry.dayCapacity = Number(mDraft.dayCapacity);
    if (mDraft.closedWeekdays.length) entry.closedWeekdays = mDraft.closedWeekdays;
    if (Object.keys(entry).length === 0) delete all[ymKey];
    else all[ymKey] = entry;
    await saveSettings({ ...settings, monthSettings: all });
    flash(`${year}年${month + 1}月の設定を保存しました`);
  };
  const clearMonth = async () => {
    const all = { ...(settings.monthSettings || {}) };
    delete all[ymKey];
    await saveSettings({ ...settings, monthSettings: all });
    flash(`${year}年${month + 1}月の設定を削除しました`);
  };

  /* --- 日別設定 --- */
  const loadDate = (d) => {
    setSelDate(d);
    const ds = settings.dateSettings[d] || {};
    setDraft({
      closedAll: !!ds.closedAll,
      openOverride: !!ds.openOverride,
      dayCapacity: ds.dayCapacity ?? "",
      slots: SLOTS.reduce((o, s) => {
        const sl = ds.slots?.[s];
        o[s] = { capacity: sl?.capacity ?? "", mode: sl?.mode || (sl?.closed ? "closed" : "default") };
        return o;
      }, {}),
    });
  };
  const saveDate = async () => {
    const all = { ...settings.dateSettings };
    const slots = {};
    for (const s of SLOTS) {
      const v = draft.slots[s];
      if (v.mode !== "default" || v.capacity !== "") {
        slots[s] = { capacity: v.capacity === "" ? null : Number(v.capacity), mode: v.mode };
      }
    }
    const entry = {};
    if (draft.closedAll) entry.closedAll = true;
    if (draft.openOverride) entry.openOverride = true;
    if (draft.dayCapacity !== "") entry.dayCapacity = Number(draft.dayCapacity);
    if (Object.keys(slots).length) entry.slots = slots;
    if (Object.keys(entry).length === 0) delete all[selDate];
    else all[selDate] = entry;
    await saveSettings({ ...settings, dateSettings: all });
    flash(`${jpDate(selDate)} の設定を保存しました`);
  };
  const removeDate = async (d) => {
    const all = { ...settings.dateSettings };
    delete all[d];
    await saveSettings({ ...settings, dateSettings: all });
    if (d === selDate) loadDate(d);
    flash("個別設定を削除しました");
  };
  const savePw = async () => {
    if (newPw.trim().length < 6) { flash("パスワードは6文字以上にしてください"); return; }
    const { error } = await supabase.auth.updateUser({ password: newPw.trim() });
    if (error) { flash(error.message); return; }
    setNewPw("");
    flash("パスワードを変更しました");
  };

  /* --- 営業日カレンダー --- */
  const first = new Date(year, month, 1);
  const startDow = first.getDay();
  const dim = new Date(year, month + 1, 0).getDate();
  const cells = [];
  for (let k = 0; k < startDow; k++) cells.push(null);
  for (let d = 1; d <= dim; d++) cells.push(d);

  const configured = Object.keys(settings.dateSettings).sort();
  const selWeekdayClosed = selDate
    ? !!settings.monthSettings?.[selDate.slice(0, 7)]?.closedWeekdays?.includes(wdOf(selDate))
    : false;

  return (
    <>
      {msg && <div className="toast">{msg}</div>}

      <div className="card">
        <h2 className="sec-title">基本設定（全期間共通の初期値）</h2>
        <div className="wd-title">営業する時間帯</div>
        <div className="wd-checks">
          {SLOTS.map((s) => (
            <label key={s} className={"wd-check" + (actSlots.includes(s) ? " on" : "")}>
              <input type="checkbox" checked={actSlots.includes(s)} onChange={() => toggleActSlot(s)} />{s}
            </label>
          ))}
        </div>
        <div className="set-grid">
          <label>各時間帯の最大予約人数
            <input type="number" min="0" className="num-input" value={cap} onChange={(e) => setCap(e.target.value)} />
          </label>
          <label>1日の最大予約人数（空欄＝制限なし）
            <input type="number" min="0" className="num-input" value={dayCap} placeholder="制限なし" onChange={(e) => setDayCap(e.target.value)} />
          </label>
        </div>
        <button type="button" className="btn primary" onClick={saveDefault}>基本設定を保存</button>
        <p className="muted small">チェックを外した時間帯は、全日程で予約受付を停止します（特定の日だけ営業・休止したい場合は、営業日カレンダーから日別に設定できます）。1日の合計予約人数が「1日の最大」に達すると、各時間帯に空きが残っていても、その日は予約できなくなります。</p>
      </div>

      <div className="card">
        <div className="cal-nav">
          <button type="button" className="cal-arrow" onClick={() => setYm(month === 0 ? [year - 1, 11] : [year, month - 1])}>◀</button>
          <div className="cal-title">{year}年 {month + 1}月</div>
          <button type="button" className="cal-arrow" onClick={() => setYm(month === 11 ? [year + 1, 0] : [year, month + 1])}>▶</button>
        </div>

        <h2 className="sec-title">この月のデフォルト設定</h2>
        {mDraft && (
          <>
            <div className="set-grid">
              <label>各時間帯の最大予約人数（空欄＝基本 {settings.defaultCapacity}名）
                <input type="number" min="0" className="num-input" value={mDraft.slotCapacity} placeholder={String(settings.defaultCapacity)}
                  onChange={(e) => setMDraft({ ...mDraft, slotCapacity: e.target.value })} />
              </label>
              <label>1日の最大予約人数（空欄＝基本{settings.defaultDayCapacity === "" ? "：制限なし" : ` ${settings.defaultDayCapacity}名`}）
                <input type="number" min="0" className="num-input" value={mDraft.dayCapacity}
                  placeholder={settings.defaultDayCapacity === "" ? "制限なし" : String(settings.defaultDayCapacity)}
                  onChange={(e) => setMDraft({ ...mDraft, dayCapacity: e.target.value })} />
              </label>
            </div>
            <div className="wd-title">定休日（毎週）</div>
            <div className="wd-checks">
              {WEEKDAYS.map((w, i2) => (
                <label key={w} className={"wd-check" + (mDraft.closedWeekdays.includes(i2) ? " on" : "")}>
                  <input type="checkbox" checked={mDraft.closedWeekdays.includes(i2)} onChange={() => toggleWd(i2)} />{w}
                </label>
              ))}
            </div>
            <div className="btn-row">
              <button type="button" className="btn ghost" onClick={clearMonth}>この月の設定を削除</button>
              <button type="button" className="btn primary" onClick={saveMonth}>この月の設定を保存</button>
            </div>
          </>
        )}

        <h2 className="sec-title cal-sec">営業日カレンダー</h2>
        <p className="muted small">日付をタップすると、その日だけの個別設定（休園・定員変更）ができます。●印は個別設定あり。</p>
        <div className="cal-grid cal-week">
          {WEEKDAYS.map((w, i2) => (
            <div key={w} className={"cal-wd" + (i2 === 0 ? " sun" : i2 === 6 ? " sat" : "")}>{w}</div>
          ))}
        </div>
        <div className="cal-grid">
          {cells.map((d, k) => {
            if (d === null) return <div key={"e" + k} />;
            const iso = fmtDate(new Date(year, month, d));
            const info = resolveDay(iso, settings);
            const booked = reservations.filter((r) => r.status === "active" && r.date === iso).reduce((s, r) => s + r.people, 0);
            const custom = !!settings.dateSettings[iso];
            return (
              <button type="button" key={iso}
                className={"adm-day" + (info.dayClosed ? " closedday" : "") + (selDate === iso ? " selected" : "") + (iso === todayStr() ? " today" : "")}
                onClick={() => loadDate(iso)}>
                <span className="cal-num">{d}</span>
                <span className="adm-info">{info.dayClosed ? "休" : `${booked}${info.dayCapacity != null ? "/" + info.dayCapacity : ""}名`}</span>
                {custom && <span className="adm-dot">●</span>}
              </button>
            );
          })}
        </div>
      </div>

      {selDate && draft && (
        <div className="card">
          <h2 className="sec-title">{jpDate(selDate)} の個別設定</h2>
          <label className="closed-all">
            <input type="checkbox" checked={draft.closedAll} onChange={(e) => setDraft({ ...draft, closedAll: e.target.checked })} />
            この日は終日予約不可にする（休園）
          </label>
          {selWeekdayClosed && !draft.closedAll && (
            <label className="closed-all">
              <input type="checkbox" checked={draft.openOverride} onChange={(e) => setDraft({ ...draft, openOverride: e.target.checked })} />
              毎週の定休日ですが、この日は営業する
            </label>
          )}
          {!draft.closedAll && (
            <>
              <label className="fld">この日の最大予約人数（空欄＝月別・基本設定に従う）
                <input type="number" min="0" className="num-input" value={draft.dayCapacity}
                  onChange={(e) => setDraft({ ...draft, dayCapacity: e.target.value })} />
              </label>
              <table className="list-table">
                <thead><tr><th>時間</th><th>営業</th><th>定員（空欄＝デフォルト）</th></tr></thead>
                <tbody>
                  {SLOTS.map((s) => {
                    const st = slotStatus(selDate, s, reservations, settings);
                    const defaultOpen = !settings.activeSlots || settings.activeSlots.includes(s);
                    return (
                      <tr key={s}>
                        <td><b>{s}</b><span className="res-sub block">予約済 {st.booked}名</span></td>
                        <td>
                          <select className="sel-input" value={draft.slots[s].mode}
                            onChange={(e) => setDraft({ ...draft, slots: { ...draft.slots, [s]: { ...draft.slots[s], mode: e.target.value } } })}>
                            <option value="default">デフォルト（{defaultOpen ? "営業" : "休止"}）</option>
                            <option value="open">この日は営業する</option>
                            <option value="closed">この日は休止する</option>
                          </select>
                        </td>
                        <td><input type="number" min="0" className="num-input" value={draft.slots[s].capacity}
                          onChange={(e) => setDraft({ ...draft, slots: { ...draft.slots, [s]: { ...draft.slots[s], capacity: e.target.value } } })} /></td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </>
          )}
          <div className="btn-row">
            {settings.dateSettings[selDate] && (
              <button type="button" className="btn ghost" onClick={() => removeDate(selDate)}>個別設定を削除</button>
            )}
            <button type="button" className="btn primary" onClick={saveDate}>この日の設定を保存</button>
          </div>
        </div>
      )}

      {configured.length > 0 && (
        <div className="card">
          <h2 className="sec-title">個別設定のある日</h2>
          {configured.map((d) => {
            const ds = settings.dateSettings[d];
            const parts = [];
            if (ds.closedAll) parts.push("終日予約不可");
            if (ds.openOverride) parts.push("定休日を営業");
            if (ds.dayCapacity != null) parts.push(`1日最大${ds.dayCapacity}名`);
            for (const s of SLOTS) {
              const sl = ds.slots?.[s];
              if (!sl) continue;
              const m = sl.mode || (sl.closed ? "closed" : "default");
              const bits = [];
              if (m === "closed") bits.push("休止");
              if (m === "open") bits.push("営業");
              if (sl.capacity != null) bits.push(`定員${sl.capacity}名`);
              parts.push(`${s}${bits.join("・")}`);
            }
            return (
              <div key={d} className="cfg-row">
                <button type="button" className="link-btn" onClick={() => { const [yy, mm2] = d.split("-").map(Number); setYm([yy, mm2 - 1]); loadDate(d); }}>{jpDate(d)}</button>
                <span className="res-sub">{parts.join("、")}</span>
                <button type="button" className="btn small ghost" onClick={() => removeDate(d)}>削除</button>
              </div>
            );
          })}
        </div>
      )}

      <div className="card">
        <h2 className="sec-title">管理者パスワードの変更</h2>
        <div className="inline-row">
          <input type="password" className="pw-input" value={newPw} onChange={(e) => setNewPw(e.target.value)} placeholder="新しいパスワード" />
          <button type="button" className="btn primary" onClick={savePw}>変更</button>
        </div>
      </div>
    </>
  );
}

/* ============ トップ & ルート ============ */
export default function App() {
  const [view, setView] = useState(() => {
    const params = new URLSearchParams(window.location.search);
    return params.has("admin") ? "admin" : "home";
  });
  const [settings, setSettings] = useState(DEFAULT_SETTINGS);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState("");
  const [tapInfo, setTapInfo] = useState({ n: 0, t: 0 });
  const [session, setSession] = useState(null);
  const footerTap = () => {
    const nowT = Date.now();
    const cnt = nowT - tapInfo.t < 1500 ? tapInfo.n + 1 : 1;
    if (cnt >= 5) { setTapInfo({ n: 0, t: 0 }); setView("admin"); }
    else setTapInfo({ n: cnt, t: nowT });
  };

  useEffect(() => {
    supabase.auth.getSession().then(({ data }) => setSession(data.session));
    const { data: sub } = supabase.auth.onAuthStateChange((_event, s) => setSession(s));
    return () => sub.subscription.unsubscribe();
  }, []);

  const refresh = async () => {
    try {
      const s = await fetchSettings();
      setSettings({ ...DEFAULT_SETTINGS, ...s });
      setLoadError("");
    } catch (e) {
      console.error("refresh error", e);
      setLoadError("データの取得に失敗しました。ページを再読み込みしてください。");
    }
  };
  useEffect(() => { (async () => { await refresh(); setLoading(false); })(); }, []);
  // 管理者ログイン後は、認証済みセッションで設定(定員など)を取り直す
  useEffect(() => { if (session) refresh(); }, [session]); // eslint-disable-line react-hooks/exhaustive-deps

  const saveSettingsHandler = async (next) => {
    // 最新の設定を読み直してから、この画面で変えた所だけを重ねて保存する
    const { data, error } = await supabase.from("settings").select("data").eq("id", "main").maybeSingle();
    if (error) {
      setLoadError("設定の保存に失敗しました。時間をおいて再度お試しください。");
      return;
    }
    const merged = data ? applyChanges(settings, next, { ...DEFAULT_SETTINGS, ...data.data }) : next;
    setSettings(merged);
    const ok = await upsertSettings(merged);
    if (!ok) {
      setLoadError("設定の保存に失敗しました。時間をおいて再度お試しください。");
    }
  };

  return (
    <div className="app">
      <header className="header" onClick={() => setView("home")}>
        <div className="header-inner">
          <span className="header-berry">🍓</span>
          <div>
            <div className="header-name">{FARM.name}</div>
            <div className="header-sub">いちご狩り予約</div>
          </div>
        </div>
      </header>

      {loadError && <div className="page"><div className="alert">{loadError}</div></div>}

      {loading ? (
        <div className="page"><div className="card center-card"><p className="muted">読み込み中…</p></div></div>
      ) : view === "home" ? (
        <div className="page">
          <div className="hero">
            <p className="hero-lead">甘くておいしい、やんばる育ちのいちご。<br />40分間の食べ放題をお楽しみください。</p>
            <div className="hero-terms">
              {TERMS.map((t) => <div key={t} className="hero-term">・{t}</div>)}
            </div>
          </div>
          <button type="button" className="btn primary big" onClick={() => setView("book")}>🍓 いちご狩りを予約する</button>
          <button type="button" className="btn ghost wide" onClick={() => setView("cancel")}>予約のキャンセルはこちら</button>
          <div className="price-card card">
            <h2 className="sec-title">料金（お一人様・40分食べ放題）</h2>
            <table className="list-table">
              <tbody>
                {CATS.map((c) => (
                  <tr key={c.key}><td>{c.label}</td><td className="price-td">{yen(c.price)}</td></tr>
                ))}
              </tbody>
            </table>
            <p className="muted small">受付時間：{(settings.activeSlots ?? INITIAL_ACTIVE_SLOTS).join(" / ")}</p>
          </div>
          <div className="home-links">
            <a className="home-link" href={FARM.mapUrl} target="_blank" rel="noreferrer">📍 アクセス（Googleマップで開く）</a>
            <a className="home-link" href={FARM.instagram} target="_blank" rel="noreferrer">📷 Instagramはこちら</a>
          </div>
          {/* 管理者リンクは非表示（管理者はメール内URLからアクセス） */}
        </div>
      ) : view === "book" ? (
        <BookingApp goHome={() => setView("home")} />
      ) : view === "cancel" ? (
        <CancelApp settings={settings} refresh={refresh} goHome={() => setView("home")} />
      ) : (
        <AdminApp session={session} settings={settings} saveSettings={saveSettingsHandler} reloadSettings={refresh} goHome={() => setView("home")} />
      )}

      <footer className="footer" onClick={footerTap}>
        {FARM.name}｜{FARM.email}｜{FARM.tel}
      </footer>
    </div>
  );
}
