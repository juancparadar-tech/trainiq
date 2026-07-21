/**
 * inspect_pmc.js — SOLO LECTURA.
 * Desglosa el PMC de TrainIQ: carga diaria por actividad + constantes de tiempo,
 * para comparar actividad por actividad contra Intervals (CTL 15 / ATL 14 vs 22/24).
 * No escribe nada. No decide nada. Solo muestra de dónde sale cada número.
 */
const admin = require("firebase-admin");
admin.initializeApp({ projectId: "trainiqia" });
const db = admin.firestore();

const UID = process.env.TEST_UID;
const DIAS = 21;

function fmt(x, d = 2) {
  return (x == null || Number.isNaN(x)) ? "-" : (typeof x === "number" ? x.toFixed(d) : String(x));
}
function pad(s, n) { s = String(s); return s.length >= n ? s : s + " ".repeat(n - s.length); }
function isoDay(ms) { return new Date(ms).toISOString().slice(0, 10); }

(async () => {
  console.log("================================================================");
  console.log("DESGLOSE PMC — " + new Date().toISOString());
  console.log("UID: " + UID + "   ventana: ultimos " + DIAS + " dias");
  console.log("================================================================");

  // ---- 1) Constantes de tiempo declaradas en el codigo del motor ----
  // Buscamos en el fuente las constantes CTL/ATL para no adivinar.
  console.log("");
  console.log("[1] CONSTANTES DE TIEMPO EN EL CODIGO:");
  const fs = require("fs");
  const path = require("path");
  const srcDir = path.join(__dirname, "src");
  const hits = [];
  function scan(dir) {
    for (const f of fs.readdirSync(dir)) {
      const full = path.join(dir, f);
      const st = fs.statSync(full);
      if (st.isDirectory()) { scan(full); continue; }
      if (!f.endsWith(".ts")) continue;
      const txt = fs.readFileSync(full, "utf8").split("\n");
      txt.forEach((line, i) => {
        if (/(ctl|atl|42|7\b|const\w*ao|decay|tau|constante|lambda)/i.test(line) &&
            /(=|:)\s*\d|exp|Math\.|day|dia|const/i.test(line) &&
            /(ctl|atl|42|\b7\b|decay|tau|lambda|ao)/i.test(line)) {
          const rel = full.replace(srcDir + "/", "");
          if (/\b(42|7|ctl|atl|decay|tau|lambda)\b/i.test(line) && line.length < 140) {
            hits.push(pad(rel + ":" + (i + 1), 42) + line.trim());
          }
        }
      });
    }
  }
  try { scan(srcDir); } catch (e) { console.log("  (no pude escanear src: " + e.message + ")"); }
  const uniq = [...new Set(hits)].slice(0, 25);
  if (uniq.length === 0) console.log("  (no encontre lineas candidatas — revisamos el modulo PMC a mano)");
  else uniq.forEach((h) => console.log("  " + h));

  // ---- 2) Serie PMC persistida (state/*) dia a dia ----
  console.log("");
  console.log("[2] SERIE PMC PERSISTIDA (state/*), ultimos " + DIAS + " dias:");
  const stateSnap = await db.collection("users/" + UID + "/state").get();
  const filas = stateSnap.docs
    .map((d) => Object.assign({ id: d.id }, d.data()))
    .sort((a, b) => (a.id < b.id ? 1 : -1))
    .slice(0, DIAS)
    .reverse();
  console.log("  " + pad("fecha", 12) + pad("CTL", 8) + pad("ATL", 8) + pad("TSB", 8) + "cat");
  filas.forEach((s) => {
    console.log("  " + pad(s.id, 12) + pad(fmt(s.ctl), 8) + pad(fmt(s.atl), 8) + pad(fmt(s.tsb), 8) + (s.categoria || "-"));
  });

  // ---- 3) Actividades crudas guardadas y su carga diaria ----
  // Busca donde el motor guarda las actividades / cargas por dia.
  console.log("");
  console.log("[3] BUSCANDO CARGA POR ACTIVIDAD/DIA EN FIRESTORE:");
  const posiblesCols = ["activities", "acts", "raw", "loads", "carga", "tss", "sessions", "strava"];
  for (const col of posiblesCols) {
    try {
      const snap = await db.collection("users/" + UID + "/" + col).limit(3).get();
      if (!snap.empty) {
        console.log("  -> subcoleccion '" + col + "' existe (" + snap.size + "+ docs). Campos del 1er doc:");
        const d0 = snap.docs[0].data();
        console.log("     id=" + snap.docs[0].id + "  keys=[" + Object.keys(d0).join(", ") + "]");
      }
    } catch (e) { /* no existe, seguimos */ }
  }

  // Tambien revisamos si plan/current o algun doc top-level guarda el array de cargas
  const planSnap = await db.doc("users/" + UID + "/plan/current").get();
  if (planSnap.exists) {
    const p = planSnap.data();
    console.log("  -> plan/current keys=[" + Object.keys(p).join(", ") + "]");
  }
  const rootSnap = await db.doc("users/" + UID).get();
  if (rootSnap.exists) {
    console.log("  -> users/" + UID + " (root) keys=[" + Object.keys(rootSnap.data()).join(", ") + "]");
  }

  console.log("");
  console.log("[4] REFERENCIA INTERVALS (del coach):");
  console.log("  CTL~15  ATL~14  TSB~+7   (Intervals usa CTL=42d, ATL=7d por defecto)");
  console.log("  TrainIQ hoy: CTL~22  ATL~24  TSB~+0.9");
  console.log("  Si la serie [2] sube mas rapido o parte mas alto que Intervals,");
  console.log("  el sospechoso es la carga por actividad [3] o el seed inicial.");
  console.log("================================================================");
  process.exit(0);
})().catch((e) => { console.error("ERROR:", e.message); process.exit(1); });
