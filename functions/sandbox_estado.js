/**
 * sandbox_estado.js — SOLO LECTURA. Verifica el estado que produciria computeState
 * con la nueva fuente (Intervals), sin desplegar ni escribir en state/.
 */
const admin = require("firebase-admin");
const crypto = require("crypto");
admin.initializeApp({ projectId: "trainiqia" });
const db = admin.firestore();

const UID = process.env.TEST_UID;
const KEY = process.env.TOKEN_ENC_KEY;

const { pmcDesdeIntervals } = require("./lib/intervalsPmc.js");
const { interpretTSB } = require("./lib/engine/index.js");

function decrypt(blob) {
  const [ivB64, tagB64, ctB64] = blob.split(":");
  const key = Buffer.from(KEY, "base64");
  const d = crypto.createDecipheriv("aes-256-gcm", key, Buffer.from(ivB64, "base64"));
  d.setAuthTag(Buffer.from(tagB64, "base64"));
  return Buffer.concat([d.update(Buffer.from(ctB64, "base64")), d.final()]).toString("utf8");
}

(async () => {
  console.log("================================================================");
  console.log("SANDBOX ESTADO — nueva fuente PMC (Intervals). No escribe nada.");
  console.log("================================================================");

  const iSnap = await db.doc("users/" + UID + "/connections/intervals").get();
  if (!iSnap.exists) { console.log("No hay connections/intervals"); process.exit(1); }
  const cred = JSON.parse(decrypt(iSnap.data().enc));

  const pmc = await pmcDesdeIntervals(cred, 200);
  console.log("Puntos PMC recibidos: " + pmc.length);
  console.log("");

  const today = pmc[pmc.length - 1];
  const interp = interpretTSB(today.tsb);

  console.log("ESTADO DE HOY (lo que computeState guardaria en state/):");
  console.log("  fecha:     " + today.day);
  console.log("  CTL:       " + today.ctl);
  console.log("  ATL:       " + today.atl);
  console.log("  TSB:       " + today.tsb);
  console.log("  categoria: " + interp.categoria);
  console.log("  nota:      " + interp.nota);
  console.log("");

  console.log("ULTIMOS 7 DIAS:");
  pmc.slice(-7).forEach((p) => {
    console.log("  " + p.day + "  CTL=" + p.ctl + "  ATL=" + p.atl + "  TSB=" + p.tsb + "  load=" + p.load);
  });
  console.log("");

  const ctlPico = Math.max(...pmc.map((p) => p.ctl));
  console.log("ctlPico (para generatePlan): " + ctlPico.toFixed(1));
  console.log("");
  console.log("ESPERADO: CTL~15.5  ATL~19.4  TSB~-3.9  (coincide con Intervals/coach)");
  console.log("VIEJO (suffer_score):  CTL 22.2  ATL 24.3  TSB 0.9");
  console.log("================================================================");
  process.exit(0);
})().catch((e) => { console.error("ERROR:", e.message); process.exit(1); });
