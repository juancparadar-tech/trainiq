const {estrategiaPrescripcion}=require("./lib/prescripcion.js");
console.log("PQ 0.75, sin sesgo  ->", JSON.stringify(estrategiaPrescripcion(0.75,false)).slice(0,120));
console.log("PQ 0.45, sin sesgo  ->", JSON.stringify(estrategiaPrescripcion(0.45,false)).slice(0,120));
console.log("PQ 0.21, sin sesgo  ->", JSON.stringify(estrategiaPrescripcion(0.21,false)).slice(0,120));
console.log("PQ 0.21, CON sesgo  ->", JSON.stringify(estrategiaPrescripcion(0.21,true)).slice(0,160));
