const {calcularReadiness}=require("./lib/readiness.js");
const r=calcularReadiness(1, 15.6);
console.log("Con TSB +1 y CTL 15.6:");
console.log("  readiness:", r.readiness);
console.log("  estado:", r.estado);
console.log("  accion:", r.accion);
console.log("  capacityModifier (ahora limite de estimulo):", r.capacityModifier);
