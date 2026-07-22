const { generarBloque } = require("./lib/planner/index.js");
const cfg = { disponibilidad: { diasEntreno: ["MO","TU","TH","SA","SU"], diaLargo: "SU", minPorSesion: 50 },
  objetivo: { tipo:"forma", metaForma:"umbral_velocidad" } };
const plan = generarBloque({ ctlActual:16, ctlPico:29, fcmax:169, numSemanas:1,
  umbralSegPorKm:350, tsb:-3, evidenceConfidence:0.4, config: cfg });

console.log("=== SESIONES CON PRESCRIPCION ADJUNTA ===\n");
for (const d of plan[0].dias) {
  if (d.familia === "descanso") continue;
  console.log(d.dia + " · " + d.familia.toUpperCase());
  console.log("  ejecucion (string viejo): " + (d.estructura.ejecucion||"").slice(0,70));
  if (d.prescripcion) {
    const p = d.prescripcion;
    console.log("  PRESCRIPCION:");
    console.log("    objetivo atleta: " + p.objetivoAtleta);
    console.log("    tecnico: " + p.objetivoTecnico);
    console.log("    precision: " + p.estrellas + " " + p.etiquetaPrecision);
    console.log("    rango: " + (p.rangoPace ? p.rangoPace.min+"-"+p.rangoPace.max+"/km" : "(sin pace)"));
    console.log("    >> " + p.instruccionGuia);
  } else {
    console.log("  SIN PRESCRIPCION (?)");
  }
  console.log("");
}
process.exit(0);
