const {generarSemana}=require("./lib/planner/index.js");
function tempo(etp, nombre){
  const cfg={disponibilidad:{diasEntreno:["MO","TU","TH","SA","SU"],diaLargo:"SU",minPorSesion:50},
    objetivo:{tipo:"forma",metaForma:"umbral_velocidad"}};
  const sem=generarSemana({ctlActual:20,ctlPico:30,fcmax:169,config:cfg,semanaIdx:1,
    umbralSegPorKm:etp,tsb:0,evidenceConfidence:0.5});
  const t=sem.dias.find(d=>d.familia==="tempo");
  const m=Math.floor(etp/60)+":"+String(etp%60).padStart(2,"0");
  console.log(nombre+" (ETP "+m+"/km):");
  console.log("  "+(t?t.estructura.ejecucion:"sin tempo"));
}
tempo(347,"Angie");
tempo(370,"Juan");
