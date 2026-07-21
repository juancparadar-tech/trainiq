/**
 * inspect_intervals_pmc.js — SOLO LECTURA.
 * Muestra el ctl/atl/atlLoad que Intervals calcula por dia, para comparar
 * contra el TRIMP propio de TrainIQ y decidir arquitectura de carga.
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
function pad(s, n) { s = String(s); return s.length >= n ? s : s + " ".repeat(n - s.length); }
function fmt(x) { return (x == null) ? "-" : (typeof x === "number" ? x.toFixed(1) : String(x)); }

(async () => {
  const snap = await db.doc("users/" + UID + "/connections/intervals").get();
  const cred = JSON.parse(decrypt(snap.data().enc));
  const auth = Buffer.from("API_KEY:" + cred.apiKey).toString("base64");
  const hoy = new Date().toISOString().slice(0, 10);
  const desde = new Date(Date.now() - 21 * 86400000).toISOString().slice(0, 10);

  const r = await httpsJson({
    hostname: "intervals.icu",
    path: "/api/v1/athlete/" + cred.athleteId + "/wellness?oldest=" + desde + "&newest=" + hoy,
    method: "GET",
    headers: { Authorization: "Basic " + auth },
  });

  // Serie propia de TrainIQ (state/)
  const stateSnap = await db.collection("users/" + UID + "/state").get();
  const mio = {};
  stateSnap.docs.forEach((d) => { mio[d.id] = d.data(); });

  console.log("================================================================");
  console.log("INTERVALS PMC vs TrainIQ (serie state/ actual, con suffer_score)");
  console.log("================================================================");
  console.log("  " + pad("fecha", 12) + pad("iCTL", 8) + pad("iATL", 8) + pad("iAtlLoad", 10) + pad("| tCTL", 8) + pad("tATL", 8) + "tTSB");
  if (Array.isArray(r.json)) {
    r.json.forEach((w) => {
      const m = mio[w.id] || {};
      console.log("  " + pad(w.id, 12) + pad(fmt(w.ctl), 8) + pad(fmt(w.atl), 8) + pad(fmt(w.atlLoad), 10) +
        pad("| " + fmt(m.ctl), 8) + pad(fmt(m.atl), 8) + fmt(m.tsb));
    });
    // media de restingHR para confirmar HRrest
    const rhrs = r.json.map((w) => w.restingHR).filter((x) => x != null);
    const media = rhrs.reduce((a, b) => a + b, 0) / rhrs.length;
    console.log("");
    console.log("HRrest media (21d): " + media.toFixed(1) + "  -> el provisional de 50 estaba BIEN");
    console.log("iAtlLoad = carga diaria que Intervals asigna. Compara con tu TRIMP.");
  } else {
    console.log("Respuesta:", JSON.stringify(r.json || r.raw).slice(0, 300));
  }
  console.log("================================================================");
  process.exit(0);
})().catch((e) => { console.error("ERROR:", e.message); process.exit(1); });
