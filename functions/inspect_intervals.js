/**
 * inspect_intervals.js — SOLO LECTURA. Ve que guarda connections/intervals
 * y prueba el endpoint de wellness (FC de reposo) de la API de Intervals.icu.
 */
const admin = require("firebase-admin");
const crypto = require("crypto");
const https = require("https");
admin.initializeApp({ projectId: "trainiqia" });
const db = admin.firestore();

const UID = process.env.TEST_UID;
const KEY = process.env.TOKEN_ENC_KEY;

function decrypt(blob) {
  const [ivB64, tagB64, ctB64] = blob.split(":");
  const key = Buffer.from(KEY, "base64");
  const d = crypto.createDecipheriv("aes-256-gcm", key, Buffer.from(ivB64, "base64"));
  d.setAuthTag(Buffer.from(tagB64, "base64"));
  return Buffer.concat([d.update(Buffer.from(ctB64, "base64")), d.final()]).toString("utf8");
}
function httpsJson(options) {
  return new Promise((resolve, reject) => {
    const req = https.request(options, (res) => {
      let raw = ""; res.on("data", (c) => (raw += c));
      res.on("end", () => { try { resolve({ status: res.statusCode, json: JSON.parse(raw) }); } catch (e) { resolve({ status: res.statusCode, raw: raw.slice(0, 300) }); } });
    });
    req.on("error", reject); req.end();
  });
}

(async () => {
  console.log("=== connections/intervals ===");
  const snap = await db.doc("users/" + UID + "/connections/intervals").get();
  if (!snap.exists) { console.log("No existe connections/intervals"); process.exit(1); }

  let cred;
  try { cred = JSON.parse(decrypt(snap.data().enc)); }
  catch (e) { console.log("Fallo decrypt: " + e.message); process.exit(1); }
  console.log("Credencial keys=[" + Object.keys(cred).join(", ") + "]");

  // Intervals.icu: auth basica  "API_KEY:<apikey>"  ->  base64
  const apiKey = cred.apiKey || cred.api_key || cred.key;
  const athleteId = cred.athleteId || cred.athlete_id || cred.id;
  if (!apiKey || !athleteId) { console.log("Falta apiKey o athleteId. Valores: apiKey=" + (apiKey ? "si" : "NO") + " athleteId=" + (athleteId || "NO")); process.exit(1); }
  console.log("athleteId=" + athleteId + "  apiKey=" + String(apiKey).slice(0, 6) + "...");

  const auth = Buffer.from("API_KEY:" + apiKey).toString("base64");
  const hoy = new Date().toISOString().slice(0, 10);
  const hace14 = new Date(Date.now() - 14 * 86400000).toISOString().slice(0, 10);

  console.log("");
  console.log("=== GET /api/v1/athlete/" + athleteId + "/wellness  (" + hace14 + " a " + hoy + ") ===");
  const r = await httpsJson({
    hostname: "intervals.icu",
    path: "/api/v1/athlete/" + athleteId + "/wellness?oldest=" + hace14 + "&newest=" + hoy,
    method: "GET",
    headers: { Authorization: "Basic " + auth },
  });
  console.log("status=" + r.status);
  if (r.json && Array.isArray(r.json)) {
    console.log("dias devueltos: " + r.json.length);
    console.log("");
    console.log("  fecha       restingHR   hrv    weight   keys");
    r.json.forEach((w) => {
      console.log("  " + (w.id || "-") + "   " + (w.restingHR ?? "-") + "        " + (w.hrv ?? "-") + "    " + (w.weight ?? "-") + "   [" + Object.keys(w).filter((k)=>w[k]!=null).join(",") + "]");
    });
  } else {
    console.log("Respuesta:", JSON.stringify(r.json || r.raw).slice(0, 400));
  }
  console.log("================================================================");
  process.exit(0);
})().catch((e) => { console.error("ERROR:", e.message); process.exit(1); });
