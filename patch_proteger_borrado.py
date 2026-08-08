p = "/home/juancparadar/runthreshold-app/functions/src/index.ts"
s = open(p, encoding="utf-8").read()
viejo = '''  // Borrar sesiones futuras (>= hoy) para regenerar limpio; conservar el pasado.
  const futuras = await db.collection(`users/${uid}/sessions`).where("fecha", ">=", hoy).get();
  if (!futuras.empty) {
    const b = db.batch();
    futuras.forEach((d: FirebaseFirestore.QueryDocumentSnapshot) => b.delete(d.ref));
    await b.commit();
  }'''
nuevo = '''  // Borrar sesiones futuras (>= hoy) para regenerar limpio; conservar el pasado.
  // NUNCA se borra lo ya ejecutado ni lo saltado: aunque una sesión ejecutada
  // sea de hoy (>= hoy), su historia es inmutable. Sin esta guarda, regenerar
  // el plan —o mover la fecha de carrera— borraba la carrera que el atleta
  // acababa de correr, dejándola invisible en el historial.
  const futuras = await db.collection(`users/${uid}/sessions`).where("fecha", ">=", hoy).get();
  if (!futuras.empty) {
    const b = db.batch();
    futuras.forEach((d: FirebaseFirestore.QueryDocumentSnapshot) => {
      const s = d.data() as any;
      if (s.estado === "ejecutada" || s.estado === "saltada" || s.ejecucion) return;
      b.delete(d.ref);
    });
    await b.commit();
  }'''
if 'NUNCA se borra lo ya ejecutado' in s:
    print("ya estaba")
elif viejo in s:
    s = s.replace(viejo, nuevo, 1)
    open(p, "w", encoding="utf-8").write(s)
    print("OK — borrado protege ejecutadas")
else:
    print("ANCLA NO ENCONTRADA")
