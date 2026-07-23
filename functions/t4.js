const {decidirTest}=require("./lib/testPrescrito.js");
const base={evidenceConfidence:0.21, readiness:75, ctl:15.6,
  historial:{semanasConDatos:12, kmSemanaMedio:20, tieneCarreras:false},
  diasSinEvidenciaAlta:5, diasDesdeUltimoTest:null};

console.log("=== SIN sesgo detectado ===");
const a=decidirTest({...base, sesgoInfraestimacion:false});
console.log("  agendar:", a.agendar, "| motivo:", a.motivoNo||"-");
console.log("  ", a.explicacion.slice(0,140));

console.log("");
console.log("=== CON sesgo detectado (tu caso real) ===");
const b=decidirTest({...base, sesgoInfraestimacion:true});
console.log("  agendar:", b.agendar, "| motivo:", b.motivoNo||"-");
console.log("  ", b.explicacion.slice(0,200));
