/**
 * inspect_readiness.js — SOLO LECTURA. No escribe nada.
 * Lee el estado real del atleta y muestra cómo el motor produce el Readiness.
 * Objetivo: confirmar si el CTL/TSB internos de TrainIQ cuadran con Intervals
 * (15/14/+7%) o si la brecha con el coach es de parámetros, no de datos.
 */
const admin = require("firebase-admin");
admin.initializeApp({ projectId: "trainiqia" });
const db = admin.firestore();

const UID = process.env.TEST_UID;

// Réplica EXACTA de las tablas del motor (readiness).
// Si esto se desincroniza con el código real, el diagnóstico miente:
// por eso lo comparo abajo contra lo que el motor YA persistió en plan/current.
function baseFatigueState(tsb) {
  if (tsb < -20) return { estado: "Fatiga alta", base: 45 };
  if (tsb < -10) return { estado: "Fatiga moderada", base: 60 };
  if (tsb < 10)  return { estado: "Equilibrado", base: 75 };
  if (tsb < 25)  return { estado: "Fresco", base: 85 };
  return { estado: "Muy fresco / posible desentrenamiento", base: 80 };
}
function capacityModifier(ctl) {
  if (ctl < 30) return 0.85;
  if (ctl < 60) return 0.95;
  if (ctl < 90) return 1.00;
  return 1.05;
}

(async () => {
  console.log("=".repeat(64));
  console.log("INSPECCIÓN DE READINESS —", new Date().toISOString());
  console.log("UID:", UID);
  console.log("=".repeat(64));

  // 1) Últimos snapshots de estado que persistió computeState.
  //    Sin orderBy en Firestore (evita índice compuesto); ordeno en memoria por id.
  const stateSnap = await db.collection(`users/${UID}/state`).get();

  console.log("\n[1] ÚLTIMOS SNAPSHOTS DE ESTADO (computeState):");
  if (stateSnap.empty) {
    console.log("  (vacío — computeState no ha guardado estado)");
  } else {
    const filas = stateSnap.docs
      .map((d) => ({ id: d.id, ...d.data() }))
      .sort((a, b) => (a.id < b.id ? 1 : -1))
      .slice(0, 3);
    filas.forEach((s) => {
      console.log(`  ${s.id}:  CTL=${fmt(s.ctl)}  ATL=${fmt(s.atl)}  TSB=${fmt(s.tsb)}  cat=${s.categoria ?? "-"}`);
    });
  }

  // 2) Lo que el motor persistió en plan/current (fuente de verdad del 64)
  const planSnap = await db.doc(`users/${UID}/plan/current`).get();
  console.log("\n[2] PLAN ACTUAL (plan/current) — lo que la app muestra:");
  if (!planSnap.exists) {
    console.log("  (no existe plan/current)");
  } else {
    const p = planSnap.data();
    console.log(`  generadoEn:        ${p.generadoEn ? new Date(p.generadoEn).toISOString() : "-"}`);
    console.log(`  ctlActual:         ${fmt(p.ctlActual)}`);
    console.log(`  tsb:               ${fmt(p.tsb)}`);
    console.log(`  readiness:         ${fmt(p.readiness)}   <-- el número de la UI`);
    console.log(`  fatigueState:      ${p.fatigueState ?? "-"}`);
    console.log(`  capacityModifier:  ${fmt(p.capacityModifier)}`);
    console.log(`  etpSegPorKm:       ${fmt(p.etpSegPorKm)}`);
    console.log(`  evidenceConfidence:${fmt(p.evidenceConfidence)}`);

    // 3) Recalcular con las tablas de arriba y comparar
    console.log("\n[3] VERIFICACIÓN — recalculo con las tablas replicadas:");
    if (p.tsb != null && p.ctlActual != null) {
      const b = baseFatigueState(p.tsb);
      const m = capacityModifier(p.ctlActual);
      const r = Math.round(b.base * m);
      console.log(`  TSB=${fmt(p.tsb)} -> ${b.estado} (base ${b.base})`);
      console.log(`  CTL=${fmt(p.ctlActual)} -> modifier x${m}`);
      console.log(`  Readiness recalculado = ${b.base} x ${m} = ${r}`);
      console.log(`  Readiness persistido  = ${fmt(p.readiness)}`);
      console.log(`  ${r === Math.round(p.readiness) ? "\u2713 COINCIDEN" : "\u2717 DIFIEREN — las tablas replicadas no son las del codigo en produccion"}`);
    } else {
      console.log("  (faltan tsb o ctlActual en plan/current)");
    }
  }

  // 4) Comparación con Intervals (referencia del coach)
  console.log("\n[4] CONTRASTE CON INTERVALS (captura del coach):");
  console.log("  Intervals:  CTL~15   ATL~14   TSB~+7%   -> 'Fresco'");
  console.log("  Coach estima Readiness ~ 84");
  console.log("  Si el CTL/TSB de TrainIQ arriba difieren mucho de 15/14/+7,");
  console.log("  parte de la brecha es de DATOS, no de parametros.");
  console.log("=".repeat(64));

  process.exit(0);
})().catch((e) => { console.error("ERROR:", e.message); process.exit(1); });

function fmt(x) {
  return (x == null) ? "-" : (typeof x === "number" ? x.toFixed(2) : String(x));
}
