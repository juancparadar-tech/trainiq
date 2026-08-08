p = "/home/juancparadar/runthreshold-app/functions/src/cs.ts"
s = open(p, encoding="utf-8").read()

viejo = '''  const esfuerzos = [...mejores.values()].sort((a, b) => a.duracionS - b.duracionS);
  if (esfuerzos.length === 0) {
    return { ok: false, rechazo: {
      motivo: "sin_esfuerzos", nPuntos: 0,
      detalle: "No se encontraron esfuerzos sostenidos de calidad en la ventana.",
      recomendacion: "Corre al menos un esfuerzo continuo de 20-30 minutos a ritmo estable.",
    }};
  }'''

nuevo = '''  const esfuerzosTodos = [...mejores.values()].sort((a, b) => a.duracionS - b.duracionS);
  if (esfuerzosTodos.length === 0) {
    return { ok: false, rechazo: {
      motivo: "sin_esfuerzos", nPuntos: 0,
      detalle: "No se encontraron esfuerzos sostenidos de calidad en la ventana.",
      recomendacion: "Corre al menos un esfuerzo continuo de 20-30 minutos a ritmo estable.",
    }};
  }
  // FILTRO DE SUBMÁXIMOS (regla del coach): un esfuerzo largo a FC baja no es
  // un máximo, es un rodaje. Meterlo en la regresión aplana la recta y hunde
  // el umbral: el modelo cree que "lo más que sostienes 30 min" es tu ritmo de
  // rodaje. Se excluyen del AJUSTE los esfuerzos cuya FC está claramente por
  // debajo de la de los esfuerzos duros de la misma ventana. No define el
  // umbral quien fue a trotar, sino quien apretó.
  let esfuerzos = esfuerzosTodos;
  if (fcMax && fcMax > 0) {
    // FC de referencia: la más alta observada entre los esfuerzos (el atleta
    // apretando). Un esfuerzo cuenta como "de calidad" si su FC llega al menos
    // a UMBRAL_FC_REL de esa referencia. 0.955 ≈ tolera ~7-8 lpm de diferencia
    // sobre FC ~160, que separa un tempo de un rodaje sin ser quisquilloso.
    const fcRef = Math.max(...esfuerzosTodos.map((e) => e.fcMedia || 0));
    if (fcRef > 0) {
      const corte = fcRef * 0.955;
      const duros = esfuerzosTodos.filter((e) => (e.fcMedia || 0) >= corte);
      // Solo se aplica el filtro si deja suficientes puntos para el modelo.
      // Si apretar deja muy pocos, se conservan todos (mejor una estimación
      // conservadora que ninguna) y la confianza ya reflejará la mezcla.
      if (duros.length >= MIN_PUNTOS_MODELO) esfuerzos = duros;
    }
  }'''

if 'FILTRO DE SUBMÁXIMOS' in s:
    print("ya estaba")
elif viejo in s:
    s = s.replace(viejo, nuevo, 1)
    open(p, "w", encoding="utf-8").write(s)
    print("OK — filtro de submáximos por FC añadido")
else:
    print("ANCLA NO ENCONTRADA")
