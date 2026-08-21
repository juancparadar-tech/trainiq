// Diagnóstico para el fisiólogo: cobertura de duraciones de la CS de cada
// atleta en producción, leída directo de lo que el motor ya persistió en
// users/{uid}/plan/current -- no vuelve a bajar streams de Strava.
//
// Correr desde ~/trainiq/functions (con las credenciales de Cloud Shell):
//   node coberturaCS.js
const admin = require("firebase-admin");
admin.initializeApp({ projectId: "runthreshold" });
const db = admin.firestore();

const SEG = { 180: "3min", 300: "5min", 480: "8min", 720: "12min", 1200: "20min", 1800: "30min" };
function fmtPace(s) {
  if (s == null) return "—";
  const m = Math.floor(s / 60), r = Math.round(s % 60);
  return `${m}:${String(r).padStart(2, "0")}`;
}

(async () => {
  // Mismo criterio que uidsConStrava() en index.ts: todo user con conexión
  // Strava cuenta como atleta activo.
  const users = await db.collection("users").listDocuments();
  for (const u of users) {
    const conn = await u.collection("connections").doc("strava").get();
    if (!conn.exists) continue;

    const planSnap = await db.doc(`users/${u.id}/plan/current`).get();
    if (!planSnap.exists) { console.log(`\n${u.id}: sin plan/current`); continue; }
    const p = planSnap.data();
    const cs = p.criticalSpeed;

    console.log(`\n=== ${u.id} ===`);
    console.log(`ETP: ${fmtPace(p.etpSegPorKm)}/km   Evidence Confidence: ${Math.round((p.evidenceConfidence || 0) * 100)}%`);
    if (!cs) { console.log("Sin ajuste de Critical Speed (sin evidencia suficiente)."); continue; }
    console.log(`CS: ${fmtPace(cs.csPaceSegKm)}/km   W': ${cs.wPrimeM} m   r²: ${cs.r2}`);
    console.log(`Ventana: ${cs.ventanaDias} días   Puntos: ${cs.nPuntos}   Actividades independientes: ${cs.nActividades}`);
    const bandas = (cs.duracionesUsadas || []).map((d) => SEG[d] || `${d}s`);
    console.log(`Bandas de duración cubiertas: ${bandas.join(", ") || "(ninguna)"}`);

    // Cobertura cualitativa: ¿hay algo corto (2-3min, cargado de D') Y algo
    // largo (10-15min, cerca de CS)? Esa es la pregunta que hizo el fisiólogo.
    const tieneCorto = (cs.duracionesUsadas || []).some((d) => d <= 300);
    const tieneLargo = (cs.duracionesUsadas || []).some((d) => d >= 720);
    console.log(`¿Ancla corta (<=5min)?: ${tieneCorto ? "sí" : "NO"}   ¿Ancla larga (>=12min)?: ${tieneLargo ? "sí" : "NO"}`);
  }
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
