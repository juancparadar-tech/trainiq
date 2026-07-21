/**
 * sandbox_pmc.js — SOLO LECTURA. Recalcula el PMC con la nueva sessionLoad (TRIMP-FC)
 * y lo compara contra la serie vieja guardada en state/. NO despliega, NO escribe.
 */
const admin = require("firebase-admin");
const crypto = require("crypto");
const https = require("https");
admin.initializeApp({ projectId: "trainiqia" });
const db = admin.firestore();

const UID = process.env.TEST_UID;
const KEY = process.env.TOKEN_ENC_KEY;
const CID = process.env.STRAVA_CLIENT_ID;
const CSECRET = process.env.STRAVA_CLIENT_SECRET;

const HR_REST = 50;   // provisional (se leera de Intervals en Paso 2)
const HR_MAX = 169;   // observado

// --- engine compilado (usa el fix recien construido) ---
const engine = require("./lib/engine/index.js");

function decrypt(blob) {
  const [ivB64, tagB64, ctB64] = blob.split(":");
  const key = Buffer.from(KEY, "base64");
  const d = crypto.createDecipheriv("aes-256-gcm", key, Buffer.from(ivB64, "base64"));
  d.setAuthTag(Buffer.from(tagB64, "base64"));
  return Buffer.concat([d.update(Buffer.from(ctB64, "base64")), d.final()]).toString("utf8");
}
function httpsJson(options, body) {
  return new Promise((resolve, reject) => {
    const req = https.request(options, (res) => {
      let raw = ""; res.on("data", (c) => (raw += c));
      res.on("end", () => { try { resolve({ status: res.statusCode, json: JSON.parse(raw) }); } catch (e) { resolve({ status: res.statusCode, raw }); } });
    });
    req.on("error", reject); if (body) req.write(body); req.end();
  });
}
async function refreshToken(refresh) {
  const body = "client_id=" + CID + "&client_secret=" + CSECRET + "&grant_type=refresh_token&refresh_token=" + refresh;
  const { json } = await httpsJson({ hostname: "www.strava.com", path: "/oauth/token", method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", "Content-Length": Buffer.byteLength(body) } }, body);
  return json;
}
async function getActivities(access, after, before) {
  const path = "/api/v3/athlete/activities?after=" + after + "&before=" + before + "&per_page=100";
  const { json } = await httpsJson({ hostname: "www.strava.com", path, method: "GET", headers: { Authorization: "Bearer " + access } });
  return json;
}
function isoDay(d) { return new Date(d).toISOString().slice(0, 10); }
function pad(s, n) { s = String(s); return s.length >= n ? s : s + " ".repeat(n - s.length); }
function fmt(x) { return (x == null) ? "-" : (typeof x === "number" ? x.toFixed(1) : String(x)); }

(async () => {
  console.log("================================================================");
  console.log("SANDBOX PMC — recalculo con TRIMP-FC (HRrest=" + HR_REST + " prov, HRmax=" + HR_MAX + ")");
  console.log("================================================================");

  const snap = await db.doc("users/" + UID + "/connections/strava").get();
  const tok = JSON.parse(decrypt(snap.data().enc));
  const t = await refreshToken(tok.refresh_token);
  console.log("Token OK. Trayendo actividades (ultimos ~120 dias)...");

  const before = Math.floor(Date.now() / 1000);
  const after = before - 120 * 86400;
  const acts = await getActivities(t.access_token, after, before);
  if (!Array.isArray(acts)) { console.log("Error Strava:", JSON.stringify(acts)); process.exit(1); }
  console.log("Actividades: " + acts.length);

  // Carga diaria con la NUEVA sessionLoad
  const dailyLoad = new Map();
  const cargaPorDia13 = [];
  acts.forEach((a) => {
    const day = isoDay(a.start_date);
    const load = engine.sessionLoad(
      a.suffer_score ?? a.relative_effort ?? null,
      a.moving_time || 0,
      a.average_heartrate ?? null,
      HR_REST, HR_MAX, "M"
    );
    dailyLoad.set(day, (dailyLoad.get(day) || 0) + load);
    if (day >= "2026-07-11" && day <= "2026-07-15") {
      cargaPorDia13.push("     " + day + "  load=" + fmt(load) + "  (FCmed=" + (a.average_heartrate ?? "-") + ", suffer=" + (a.suffer_score ?? "-") + ")");
    }
  });

  const start = new Date(after * 1000);
  const end = new Date(before * 1000);
  const pmc = engine.computePMC(dailyLoad, start, end, 42, 7, 0, 0);

  // Serie vieja guardada
  const stateSnap = await db.collection("users/" + UID + "/state").get();
  const vieja = {};
  stateSnap.docs.forEach((d) => { vieja[d.id] = d.data(); });

  console.log("");
  console.log("CARGA DIARIA 11-15 jul (NUEVA):");
  cargaPorDia13.forEach((l) => console.log(l));

  console.log("");
  console.log("COMPARACION SERIE (ultimos 12 dias):");
  console.log("  " + pad("fecha", 12) + pad("CTL_new", 10) + pad("CTL_old", 10) + pad("ATL_new", 10) + pad("ATL_old", 10) + pad("TSB_new", 10) + "TSB_old");
  const ultimos = pmc.slice(-12);
  ultimos.forEach((p) => {
    const v = vieja[p.day] || {};
    console.log("  " + pad(p.day, 12) + pad(fmt(p.ctl), 10) + pad(fmt(v.ctl), 10) + pad(fmt(p.atl), 10) + pad(fmt(v.atl), 10) + pad(fmt(p.tsb), 10) + fmt(v.tsb));
  });

  const hoy = pmc[pmc.length - 1];
  console.log("");
  console.log("HOY (nuevo): CTL=" + fmt(hoy.ctl) + " ATL=" + fmt(hoy.atl) + " TSB=" + fmt(hoy.tsb));
  console.log("Intervals ref: CTL~15 ATL~14 TSB~+7");
  console.log("================================================================");
  process.exit(0);
})().catch((e) => { console.error("ERROR:", e.message); process.exit(1); });
