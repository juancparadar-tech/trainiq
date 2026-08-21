// Diagnóstico para el fisiólogo: cobertura de duraciones de la CS de cada
// atleta en producción, leída directo de lo que el motor ya persistió en
// users/{uid}/plan/current -- no vuelve a bajar streams de Strava.
//
// Correr desde ~/trainiq/functions (con las credenciales de Cloud Shell),
// DESPUÉS de forzar un recálculo (botón "Recalcular ahora" en admin.html):
//   node coberturaCS.js
const admin = require("firebase-admin");
admin.initializeApp({ projectId: "runthreshold" });
const db = admin.firestore();

const SEG = { 180: "3min", 300: "5min", 480: "8min", 720: "12min", 1200: "20min", 1800: "30min" };
const DURACIONES_CS = [180, 300, 480, 720, 1200, 1800];
function fmtPace(s) {
  if (s == null) return "—";
  const m = Math.floor(s / 60), r = Math.round(s % 60);
  return `${m}:${String(r).padStart(2, "0")}`;
}

(async () => {
  const users = await db.collection("users").listDocuments();
  for (const u of users) {
    const conn = await u.collection("connections").doc("strava").get();
    if (!conn.exists) continue;

    const planSnap = await db.doc(`users/${u.id}/plan/current`).get();
    if (!planSnap.exists) { console.log(`\n${u.id}: sin plan/current`); continue; }
    const p = planSnap.data();
    const cs = p.criticalSpeed;
    const desg = p.desglose;   // se agrega en este cambio -- ver etp.ts/index.ts

    console.log(`\n=== ${u.id} ===`);
    console.log(`ETP aplicado: ${fmtPace(p.etpSegPorKm)}/km   Evidence Confidence: ${Math.round((p.evidenceConfidence || 0) * 100)}%`);
    if (!cs) { console.log("Sin ajuste de Critical Speed (sin evidencia suficiente)."); continue; }
    console.log(`CS crudo del ajuste: ${fmtPace(cs.csPaceSegKm)}/km   W': ${cs.wPrimeM} m   r²: ${cs.r2}`);
    if (p.etpSegPorKm !== cs.csPaceSegKm) {
      console.log(`  ** AMORTIGUADO ** -- el ETP aplicado (${fmtPace(p.etpSegPorKm)}) difiere del CS crudo (${fmtPace(cs.csPaceSegKm)})`);
    }
    console.log(`Ventana: ${cs.ventanaDias} días   Puntos: ${cs.nPuntos}   Actividades independientes: ${cs.nActividades}`);

    if (desg) {
      console.log(`Desglose -- R(recencia): ${desg.recencia}  Q: ${desg.q} (qBase ${desg.qBase} × fFc ${desg.fFc})  S(estabilidad): ${desg.estabilidad}  Cob(cobertura): ${desg.cobertura}`);
    } else {
      console.log("(desglose no disponible todavía -- corre esto tras el próximo recálculo con este fix desplegado)");
    }

    const am = p.amortiguacion;
    if (am) {
      console.log(`Amortiguación -- etpAnterior (insumo de ESTA corrida): ${fmtPace(am.etpAnteriorSegPorKm)}/km`);
      console.log(`  etpCrudo: ${fmtPace(am.etpCrudoSegPorKm)}/km   factor (Cob×Q): ${Math.round(am.factor * 100) / 100}   etpAplicado: ${fmtPace(am.etpAplicadoSegPorKm)}/km   ¿se amortiguó?: ${am.seAmortiguo ? "sí" : "no"}`);
      console.log(`  calculado en: ${new Date(am.calculadoEn).toISOString()}`);
    } else {
      console.log("(amortiguacion no disponible todavía -- corre esto tras el próximo recálculo con este fix desplegado)");
    }

    const usadas = cs.duracionesUsadas;
    if (!usadas || !usadas.length) {
      console.log("(duracionesUsadas no disponible)");
      continue;
    }
    const bandas = usadas.map((d) => SEG[d] || `${d}s`);
    const faltantes = DURACIONES_CS.filter((d) => !usadas.includes(d)).map((d) => SEG[d]);
    console.log(`Bandas cubiertas: ${bandas.join(", ")}`);
    if (faltantes.length) console.log(`Bandas SIN cubrir: ${faltantes.join(", ")}`);

    if (p.testPropuesto) {
      console.log(`Test propuesto: sí -- ${p.testPropuesto.duracionMin} min, ${p.testPropuesto.familia || ""}`);
    } else if (p.testAplazadoHasta) {
      console.log(`Test propuesto: no (aplazado hasta ${p.testAplazadoHasta})`);
    } else {
      console.log("Test propuesto: no");
    }

    if (p.incertidumbre && p.incertidumbre.banderas && p.incertidumbre.banderas.length) {
      console.log("Banderas de incertidumbre:");
      for (const b of p.incertidumbre.banderas) {
        console.log(`  [${b.tipo}] (${b.direccion}) ${b.mensaje}`);
      }
    }

    if (cs.esfuerzos && cs.esfuerzos.length) {
      console.log("Detalle por esfuerzo:");
      for (const e of cs.esfuerzos) {
        console.log(`  ${SEG[e.duracionS] || e.duracionS + "s"}: ${fmtPace(e.paceSegKm)}/km  (${e.day}, act ${e.activityId})`);
      }
    }
  }
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
