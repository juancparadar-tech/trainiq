/**
 * inspect_dia13.js — SOLO LECTURA.
 * Aisla la carga cruda alrededor del 2026-07-13, donde el ATL saltó de 14.7 a 48.9.
 * Reconstruye el PMC desde las actividades para ver que carga diaria entra al motor
 * y detectar duplicados / TSS inflado / seed corrupto.
 */
const admin = require("firebase-admin");
admin.initializeApp({ projectId: "trainiqia" });
const db = admin.firestore();

const UID = process.env.TEST_UID;

function fmt(x, d = 1) {
  return (x == null || Number.isNaN(x)) ? "-" : (typeof x === "number" ? x.toFixed(d) : String(x));
}
function pad(s, n) { s = String(s); return s.length >= n ? s : s + " ".repeat(n - s.length); }

(async () => {
  console.log("================================================================");
  console.log("AISLAR CARGA DEL 2026-07-13 (pico ATL fantasma)");
  console.log("================================================================");

  // La serie state/ NO guarda la carga diaria (load) — solo ctl/atl/tsb.
  // La carga vive en las sessions o hay que traerla de Strava. Revisamos sessions
  // en la ventana 11-15 jul y mostramos TODO lo que huela a carga.
  console.log("");
  console.log("[1] SESSIONS del 2026-07-11 al 2026-07-15:");
  const dias = ["2026-07-11","2026-07-12","2026-07-13","2026-07-14","2026-07-15"];
  for (const dia of dias) {
    const snap = await db.doc("users/" + UID + "/sessions/" + dia).get();
    if (!snap.exists) { console.log("  " + dia + ": (sin doc)"); continue; }
    const s = snap.data();
    const ej = s.ejecucion || {};
    console.log("  " + dia + ":  estado=" + (s.estado || "-"));
    console.log("     ejecucion keys=[" + Object.keys(ej).join(", ") + "]");
    // volcamos campos numericos de ejecucion que puedan ser carga/tss/duracion
    for (const k of Object.keys(ej)) {
      const v = ej[k];
      if (typeof v === "number") console.log("       ej." + k + " = " + v);
    }
    if (s.analisis) {
      for (const k of Object.keys(s.analisis)) {
        const v = s.analisis[k];
        if (typeof v === "number") console.log("       analisis." + k + " = " + v);
      }
    }
  }

  // Si el motor recalcula el PMC desde Strava en cada compute, la carga cruda
  // no esta en Firestore sino en memoria. Revisamos si hay un cache de actividades.
  console.log("");
  console.log("[2] BUSCANDO CACHE DE ACTIVIDADES / STREAMS del 13 jul:");
  const cols = ["activities", "strava", "streams", "acts", "raw"];
  for (const col of cols) {
    try {
      const snap = await db.collection("users/" + UID + "/" + col).get();
      if (snap.empty) continue;
      console.log("  subcol '" + col + "': " + snap.size + " docs");
      snap.docs.forEach((d) => {
        const data = d.data();
        const fecha = data.start_date_local || data.fecha || data.day || d.id;
        const str = String(fecha);
        if (str.includes("2026-07-13") || str.includes("2026-07-12") || str.includes("2026-07-14")) {
          const carga = data.tss ?? data.load ?? data.carga ?? data.suffer_score ?? data.relative_effort ?? "?";
          const dur = data.moving_time ?? data.elapsed_time ?? data.duracion ?? "?";
          const dist = data.distance ?? data.distancia ?? "?";
          console.log("    " + d.id + " fecha=" + str + " carga=" + carga + " dur=" + dur + " dist=" + dist +
                      " tipo=" + (data.type || data.sport_type || data.tipo || "?"));
        }
      });
    } catch (e) { /* no existe */ }
  }

  console.log("");
  console.log("[3] LO QUE BUSCAMOS:");
  console.log("  El ATL salto de 14.7 (12jul) a 48.9 (13jul). Con tau=7 eso exige");
  console.log("  una carga de ~250+ el dia 13. Si arriba ves una actividad con carga");
  console.log("  enorme, o la MISMA actividad dos veces, ese es el culpable.");
  console.log("  Si sessions no guarda 'load', el PMC se calcula desde Strava en vivo");
  console.log("  y el siguiente paso es loguear la carga por dia dentro de computeState.");
  console.log("================================================================");
  process.exit(0);
})().catch((e) => { console.error("ERROR:", e.message); process.exit(1); });
