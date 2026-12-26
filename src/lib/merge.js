/* 管理画面の保存：開いた後に別の場所（LINEなど）で変わった設定を消さないように、
   「この画面で変えた所」だけを最新の設定に重ねる */
const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const norm = (v) => (isObj(v)
  ? Object.fromEntries(Object.keys(v).sort().filter((k) => v[k] != null).map((k) => [k, norm(v[k])]))
  : v ?? null);
const same = (a, b) => JSON.stringify(norm(a)) === JSON.stringify(norm(b));

export function applyChanges(before, after, latest) {
  if (same(before, after)) return latest;
  if (!isObj(after) || !isObj(latest) || (before != null && !isObj(before))) return after;
  const out = { ...latest };
  for (const k of new Set([...Object.keys(before || {}), ...Object.keys(after)])) {
    const v = applyChanges(before?.[k], after[k], latest[k]);
    if (v === undefined) delete out[k];
    else out[k] = v;
  }
  return out;
}
