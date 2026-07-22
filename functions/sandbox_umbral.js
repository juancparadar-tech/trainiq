/**
 * sandbox_umbral.js — SOLO LECTURA. Genera un plan con distintos objetivos
 * y muestra que familias de calidad produce, para confirmar que el objetivo
 * modula el plan (sin rotacion).
 */
const { generarBloque } = require("./lib/planner/index.js");

const cfgBase = {
  disponibilidad: { diasEntreno: ["MO","TU","TH","SA","SU"], diaLargo: "SU", minPorSesion: 45 },
};
const params = { ctlActual: 16, ctlPico: 29, fcmax: 169, numSemanas: 4, umbralSegPorKm: 370, tsb: -3, evidenceConfidence: 0.5 };

function familiasDe(plan) {
  return plan.map(sem => {
    const dur = sem.dias.filter(d => ["tempo","intervalos","cuestas"].includes(d.familia)).map(d => d.familia);
    return "Sem" + (sem.semanaIdx+1) + ": [" + dur.join(", ") + "]";
  });
}

console.log("================================================================");
console.log("PLAN POR OBJETIVO — familias de calidad por semana");
console.log("(dias: MA/JU/SA/DO, largo=DO, 5 dias -> 2 duros/sem)");
console.log("================================================================");

const objetivos = [
  { nombre: "umbral_velocidad", obj: { tipo:"forma", metaForma:"umbral_velocidad" } },
  { nombre: "base_aerobica",    obj: { tipo:"forma", metaForma:"base_aerobica" } },
  { nombre: "subir_volumen",    obj: { tipo:"forma", metaForma:"subir_volumen" } },
  { nombre: "SIN objetivo (rotacion vieja)", obj: null },
];

for (const {nombre, obj} of objetivos) {
  console.log("\n### " + nombre + " ###");
  try {
    const plan = generarBloque({ ...params, config: { ...cfgBase, objetivo: obj } });
    familiasDe(plan).forEach(l => console.log("  " + l));
  } catch(e) { console.log("  ERROR: " + e.message); }
}

console.log("\n================================================================");
console.log("ESPERADO:");
console.log("- umbral_velocidad: tempo (o intervalos) TODAS las semanas, NO cuestas rotando");
console.log("- base_aerobica: solo tempo, y como max 1 duro");
console.log("- SIN objetivo: rota tempo/cuestas/intervalos por semana (comportamiento viejo)");
console.log("================================================================");
process.exit(0);
