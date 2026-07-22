/**
 * sandbox_entrenos.js — Genera entrenos REALES completos por objetivo
 * para que el coach evalue la prescripcion (ritmos, zonas, duraciones).
 */
const { generarBloque } = require("./lib/planner/index.js");

const cfgBase = { disponibilidad: { diasEntreno: ["MO","TU","TH","SA","SU"], diaLargo: "SU", minPorSesion: 50 } };
const params = { ctlActual: 16, ctlPico: 29, fcmax: 169, numSemanas: 1, umbralSegPorKm: 370, tsb: -3, evidenceConfidence: 0.5 };

const DOW = {MO:"Lun",TU:"Mar",WE:"Mie",TH:"Jue",FR:"Vie",SA:"Sab",SU:"Dom"};

function mostrarSemana(nombre, obj) {
  console.log("\n############################################");
  console.log("### OBJETIVO: " + nombre);
  console.log("############################################");
  const plan = generarBloque({ ...params, config: { ...cfgBase, objetivo: obj } });
  const sem = plan[0];
  for (const d of sem.dias) {
    if (d.familia === "descanso") continue;
    console.log("\n" + DOW[d.dia] + " — " + (d.titulo || d.familia).toUpperCase());
    if (d.estructura) {
      if (d.estructura.calentamiento) console.log("  Cal: " + d.estructura.calentamiento);
      if (d.estructura.ejecucion) console.log("  Eje: " + d.estructura.ejecucion);
      if (d.estructura.enfriamiento) console.log("  Enf: " + d.estructura.enfriamiento);
    }
    if (d.tssEstimado) console.log("  TSS~" + d.tssEstimado);
  }
}

console.log("CONFIG: 5 dias/sem (Lun/Mar/Jue/Sab/Dom), largo=Dom, 50 min/sesion");
console.log("ATLETA: CTL 16, ETP 6:10/km (370 s/km), FCmax 169, Bogota 2600m");

mostrarSemana("MEJORAR UMBRAL / VELOCIDAD", { tipo:"forma", metaForma:"umbral_velocidad" });
mostrarSemana("CONSTRUIR BASE AEROBICA", { tipo:"forma", metaForma:"base_aerobica" });
mostrarSemana("SUBIR VOLUMEN", { tipo:"forma", metaForma:"subir_volumen" });
mostrarSemana("RETOMAR LOS ENTRENOS", { tipo:"forma", metaForma:"retorno_paron" });

console.log("\n============================================");
process.exit(0);
