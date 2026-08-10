
const admin = require('firebase-admin');
admin.initializeApp({projectId:'runthreshold'});
const { sesionExtra } = require('./lib/sesionExtra');
const U = 'QSeXR7tOXSRL5NUcg8W607w9EKe2';

async function probar(fecha, min, etiqueta){
  const r = await sesionExtra({uid:U, fechaObjetivo:fecha, minutosDisponibles:min});
  console.log('\n--- '+etiqueta+' ('+fecha+', '+min+' min) ---');
  if(!r.ok){ console.log('  NO: '+r.motivo); return; }
  console.log('  EJE:', r.eje, '| Sesión:', r.eleccion.plantilla.nombre, '('+r.eleccion.minTotales+' min)');
  console.log('  Pasos:', r.eleccion.pasos.map(p=>(p.reps?p.reps+'x':'')+p.min+"'Z"+p.zona).join(' + '));
  console.log('  CARGA extra:', r.cargaExtra, '| impacto:', r.impactoCargaPct!=null?r.impactoCargaPct+'% de tu semana':'(sin semana)');
  console.log('  Por qué:', r.porque);
  if(r.advertencia) console.log('  ⚠️', r.advertencia);
}

(async()=>{
  console.log('=== DRY-RUN sesionExtra con CARGA (Juan) ===');
  await probar('2026-08-11', 50, 'Mañana, 50 min');
  await probar('2026-08-11', 30, 'Mañana, 30 min');
  await probar('2026-08-13', 45, 'Jueves, 45 min');
  await probar('2026-08-15', 60, 'Sábado, 60 min');
  process.exit(0);
})().catch(e=>{console.error('ERROR:',e.message,e.stack);process.exit(1);});
