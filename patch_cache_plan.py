p = "/home/juancparadar/runthreshold-app/public/index.html"
s = open(p, encoding="utf-8").read()
cambios = []

# 1) loadPlan acepta un flag 'fresco' que salta la caché en memoria
viejo1 = '''window.loadPlan = async ()=>{
  document.getElementById('plan-loading').style.display='block';'''
nuevo1 = '''window.loadPlan = async (fresco)=>{
  // Al entrar a la pestaña se relee de Firestore: la caché en memoria
  // (window._sesiones) mostraba un plan viejo aunque hubiera cambiado, porque
  // solo se releía si la caché no llegaba hasta la carrera, nunca si el
  // CONTENIDO cambió. Forzar la relectura al abrir evita el "plan viejo".
  if(fresco) window._sesiones = null;
  document.getElementById('plan-loading').style.display='block';'''
if 'window.loadPlan = async (fresco)' in s:
    cambios.append("1 ya estaba")
elif viejo1 in s:
    s = s.replace(viejo1, nuevo1, 1); cambios.append("1 OK loadPlan flag")
else:
    cambios.append("1 ANCLA NO ENCONTRADA")

# 2) El tab llama loadPlan(true) para forzar fresco al entrar
viejo2 = "if(t==='plan') loadPlan();"
nuevo2 = "if(t==='plan') loadPlan(true);"
if "if(t==='plan') loadPlan(true);" in s:
    cambios.append("2 ya estaba")
elif viejo2 in s:
    s = s.replace(viejo2, nuevo2, 1); cambios.append("2 OK tab fresco")
else:
    cambios.append("2 ANCLA NO ENCONTRADA")

# 3) La otra llamada del tab (destino==='plan')
viejo3 = "else if(destino==='plan') loadPlan();"
nuevo3 = "else if(destino==='plan') loadPlan(true);"
if viejo3 in s:
    s = s.replace(viejo3, nuevo3, 1); cambios.append("3 OK destino fresco")
else:
    cambios.append("3 (no encontrada, ok)")

open(p, "w", encoding="utf-8").write(s)
print(" | ".join(cambios))
