const { calcularPrescripcion } = require("./lib/prescripcion.js");
const ETP = 350; // 5:50/km

function mostrar(familia, conf, min) {
  const p = calcularPrescripcion(familia, ETP, conf, min);
  console.log("\n--- " + familia.toUpperCase() + " · PQ " + Math.round(conf*100) + "% ---");
  console.log("  Objetivo (atleta): " + p.objetivoAtleta);
  console.log("  Estímulo (técnico): " + p.objetivoTecnico);
  console.log("  Precisión: " + p.estrellas + "  " + p.etiquetaPrecision);
  if (p.rangoPace) {
    console.log("  Ritmo esperado: " + p.rangoPace.min + "–" + p.rangoPace.max + "/km");
  } else {
    console.log("  Ritmo esperado: (sin pace — por esfuerzo)");
  }
  console.log("  ¿Por qué este rango?");
  p.motivoRango.forEach(m => console.log("     ✓ " + m));
  console.log("  Guía: " + p.prioridadGuia.join(" > "));
  console.log("  >> " + p.instruccionGuia);
}

console.log("================================================================");
console.log("PRESCRIPCION REFINADA (coach 9.8/10) — ETP 5:50/km");
console.log("================================================================");
console.log("\n### TEMPO — mismo entreno, 5 niveles de precision ###");
[0.90, 0.65, 0.50, 0.30, 0.15].forEach(c => mostrar("tempo", c, 16));

console.log("\n\n### FAMILIAS distintas (PQ 45%) ###");
mostrar("facil", 0.45, 30);
mostrar("intervalos", 0.45, 12);  // VO2: mira la prioridad pace>duracion>RPE
mostrar("cuestas", 0.45, 8);      // sin pace

process.exit(0);
