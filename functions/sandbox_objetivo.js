/**
 * sandbox_objetivo.js — SOLO LECTURA. Verifica la migracion del objetivo
 * sobre la config real, sin escribir nada.
 */
const admin = require("firebase-admin");
admin.initializeApp({ projectId: "trainiqia" });
const db = admin.firestore();
const UID = process.env.TEST_UID;

const { migrarObjetivo, validarObjetivo } = require("./lib/objetivo.js");

(async () => {
  console.log("================================================================");
  console.log("SANDBOX MIGRACION DE OBJETIVO (no escribe nada)");
  console.log("================================================================");

  const snap = await db.doc("users/" + UID + "/planConfig/current").get();
  if (!snap.exists) { console.log("No hay planConfig/current"); process.exit(0); }

  const cfg = snap.data();
  console.log("");
  console.log("OBJETIVO ACTUAL (viejo):");
  console.log("  " + JSON.stringify(cfg.objetivo));

  const migrado = migrarObjetivo(cfg.objetivo);
  console.log("");
  console.log("OBJETIVO MIGRADO (nuevo):");
  console.log("  " + JSON.stringify(migrado, null, 2).split("\n").join("\n  "));

  const err = validarObjetivo(migrado);
  console.log("");
  console.log("VALIDACION del migrado: " + (err ? ("[NECESITA ACCION] " + err) : "[OK] valido, listo para generar plan"));

  console.log("");
  console.log("--- Prueba de todos los tipos viejos ---");
  const viejos = [
    { tipo: "mantener" },
    { tipo: "volumen", metaVolumenSemanalKm: 40 },
    { tipo: "resistencia" },
    { tipo: "carrera" },
    null,
  ];
  viejos.forEach((v) => {
    const m = migrarObjetivo(v);
    const e = validarObjetivo(m);
    console.log("  " + JSON.stringify(v) + "  ->  tipo=" + m.tipo +
      (m.metaForma ? " meta=" + m.metaForma : "") +
      (m.incompleto ? " INCOMPLETO" : "") +
      "  | " + (e ? "pide: " + e : "valido"));
  });
  console.log("================================================================");
  process.exit(0);
})().catch((e) => { console.error("ERROR:", e.message); process.exit(1); });
