/**
 * inspect_strava13.js — SOLO LECTURA (Firestore + Strava).
 * Token en connections/strava campo 'enc', formato iv:tag:ct (base64) segun lib/crypto.ts.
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

// Replica EXACTA de lib/crypto.ts: blob = "ivB64:tagB64:ctB64"
function decrypt(blob) {
  const [ivB64, tagB64, ctB64] = blob.split(":");
  if (!ivB64 || !tagB64 || !ctB64) throw new Error("Blob cifrado invalido");
  const key = Buffer.from(KEY, "base64");
  const decipher = crypto.createDecipheriv("aes-256-gcm", key, Buffer.from(ivB64, "base64"));
  decipher.setAuthTag(Buffer.from(tagB64, "base64"));
  return Buffer.concat([decipher.update(Buffer.from(ctB64, "base64")), decipher.final()]).toString("utf8");
}

function httpsJson(options, body) {
  return new Promise((resolve, reject) => {
    const req = https.request(options, (res) => {
      let raw = "";
      res.on("data", (c) => (raw += c));
      res.on("end", () => {
        try { resolve({ status: res.statusCode, json: JSON.parse(raw) }); }
        catch (e) { resolve({ status: res.statusCode, json: null, raw }); }
      });
    });
    req.on("error", reject);
    if (body) req.write(body);
    req.end();
  });
}

async function refreshToken(refresh) {
  const body = "client_id=" + CID + "&client_secret=" + CSECRET +
    "&grant_type=refresh_token&refresh_token=" + refresh;
  const { json } = await httpsJson({
    hostname: "www.strava.com", path: "/oauth/token", method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", "Content-Length": Buffer.byteLength(body) },
  }, body);
  return json;
}

async function getActivities(access, after, before) {
  const path = "/api/v3/athlete/activities?after=" + after + "&before=" + before + "&per_page=50";
  const { json } = await httpsJson({
    hostname: "www.strava.com", path, method: "GET",
    headers: { Authorization: "Bearer " + access },
  });
  return json;
}

(async () => {
  console.log("================================================================");
  console.log("ACTIVIDADES STRAVA 11-15 jul");
  console.log("================================================================");

  const snap = await db.doc("users/" + UID + "/connections/strava").get();
  if (!snap.exists) { console.log("No existe connections/strava"); process.exit(1); }
  const enc = snap.data().enc;

  let tok;
  try {
    tok = JSON.parse(decrypt(enc));
  } catch (e) {
    console.log("Fallo al desencriptar/parsear: " + e.message);
    process.exit(1);
  }

  const refresh = tok.refresh_token || tok.refreshToken;
  if (!refresh) { console.log("Sin refresh_token. keys=[" + Object.keys(tok).join(", ") + "]"); process.exit(1); }

  const t = await refreshToken(refresh);
  if (!t || !t.access_token) { console.log("No pude refrescar token:", JSON.stringify(t)); process.exit(1); }
  console.log("Token OK. Trayendo actividades...");
  console.log("");

  const after = Math.floor(new Date("2026-07-11T00:00:00Z").getTime() / 1000);
  const before = Math.floor(new Date("2026-07-16T00:00:00Z").getTime() / 1000);
  const acts = await getActivities(t.access_token, after, before);

  if (!Array.isArray(acts)) { console.log("Respuesta inesperada:", JSON.stringify(acts)); process.exit(1); }
  console.log("Actividades encontradas: " + acts.length);
  console.log("");

  const seen = {};
  acts.forEach((a) => {
    const fecha = a.start_date_local || a.start_date;
    const dur = a.moving_time || 0;
    const durMin = (dur / 60).toFixed(0);
    const km = ((a.distance || 0) / 1000).toFixed(2);
    const hr = a.average_heartrate || "-";
    const maxhr = a.max_heartrate || "-";
    const ss = a.suffer_score != null ? a.suffer_score : "-";
    console.log("  id=" + a.id + "  " + fecha + "  \"" + (a.name || "") + "\"");
    console.log("     tipo=" + a.type + "/" + a.sport_type + "  dur=" + durMin + "min  dist=" + km + "km  FCmed=" + hr + "  FCmax=" + maxhr + "  suffer_score=" + ss);
    const dayKey = String(fecha).slice(0, 10) + "|" + dur;
    if (seen[dayKey]) console.log("     *** POSIBLE DUPLICADO de id=" + seen[dayKey] + " ***");
    seen[dayKey] = a.id;
  });

  console.log("");
  console.log("Busca el 13 jul: suffer_score alto o duracion enorme = ATL 48.9.");
  console.log("================================================================");
  process.exit(0);
})().catch((e) => { console.error("ERROR:", e.message); process.exit(1); });
