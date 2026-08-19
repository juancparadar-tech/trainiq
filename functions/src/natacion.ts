/**
 * Threshold — Prescription Engine de natación (complemento, no plan)
 * ============================================================================
 * Natación NUNCA fue parte del modelo de carga de correr (ver comentario en
 * `guardarCruzado`, index.ts): el ETP, las zonas Z1–Z5 y el catálogo de
 * `catalogo.ts` están calibrados sobre velocidad de CARRERA. Meter la
 * natación ahí mezclaría dos dimensiones fisiológicas distintas — exactamente
 * lo que la arquitectura del motor prohíbe.
 *
 * Este módulo es su propio Prescription Engine, aislado:
 *   - Su umbral viene de Intervals.icu (`umbralNatacionIntervals`, en
 *     intervalsPmc.ts), la misma fuente única que ya usa el motor para el
 *     umbral de correr y el PMC. No se inventa ni se deriva de otro dato.
 *   - Sus zonas son 3, no 5, y se expresan en % de VELOCIDAD (no de pace,
 *     que no es lineal) sobre ese umbral.
 *   - Sus pasos se miden en metros, no en minutos: así se ve en cualquier
 *     reloj/piscina, igual que el resto del entrenamiento de natación.
 *
 * ESTATUS EPISTÉMICO DE LOS NÚMEROS DE ABAJO (revisado, ago 2026):
 *   - El umbral (CSS, Critical Swim Speed) es un dato real leído de
 *     Intervals.icu — no inventado. Para el atleta piloto el coach dio
 *     1:50/100m como el valor correcto (Intervals sigue en 2:00/100m,
 *     desactualizado ahí — hay que corregirlo en Intervals, no en código).
 *   - Los % de velocidad por zona son INFERENCIA RAZONABLE, no evidencia
 *     directa ni decisión arbitraria: se derivan del modelo de zonas por
 *     CSS ampliamente usado en entrenamiento de natación (Sokolovas / USA
 *     Swimming / Swim Smooth — el equivalente en natación al %vVO2max o al
 *     %velocidad-umbral en carrera), NO de una extrapolación directa de las
 *     bandas de running del proyecto:
 *       · Recuperación 88–92%: en natación, a diferencia de correr, bajar
 *         mucho el ritmo degrada la técnica en vez de solo bajar el
 *         esfuerzo — por eso la banda de recuperación es más angosta que
 *         la de running (que usa 75–85% para Z2, no para recuperación).
 *       · Base aeróbica 92–96%: equivalente al "EN2"/aeróbico extensivo de
 *         los protocolos CSS, típicamente CSS + 4–8% más lento.
 *       · Umbral 98–102%: mismo criterio que ya está validado en el
 *         proyecto para running (IR 0.98–1.00), extendido simétricamente
 *         porque el trabajo "en CSS" de natación sí se prescribe alrededor
 *         del valor, no solo por debajo.
 *     Sigue sin ser el fisiólogo del proyecto quien lo validó para
 *     natación específicamente — es mi mejor juicio con el criterio que sí
 *     está validado, no una medición directa de este atleta.
 *   - La estructura del set (calentamiento/serie/enfriamiento, tamaño de
 *     repetición) es una primera versión razonable, no un protocolo de
 *     entrenamiento de natación validado. El coach puede y debe ajustarla.
 * ============================================================================
 */

export type ZonaNatacion = "recuperacion" | "base" | "umbral";

export interface PasoNatacion {
  tipo: "calentamiento" | "principal" | "enfriamiento";
  distM: number;
  zona: ZonaNatacion;
  reps?: number;
  /** Descanso entre repeticiones, en segundos (series cortas: no tiene sentido en minutos). */
  recuperacionSeg?: number;
  paceMinSeg100m: number;
  paceMaxSeg100m: number;
  nota?: string;
}

export interface EleccionNatacion {
  nombre: string;
  intencion: string;
  pasos: PasoNatacion[];
  minTotales: number;
  distTotalM: number;
}

// [INFERENCIA RAZONABLE — modelo de zonas por CSS, ver cabecera. No es
// evidencia medida en este atleta ni una extrapolación arbitraria de running.]
const PORC_VELOCIDAD: Record<ZonaNatacion, { lo: number; hi: number }> = {
  recuperacion: { lo: 0.88, hi: 0.92 },
  base: { lo: 0.92, hi: 0.96 },
  umbral: { lo: 0.98, hi: 1.02 },
};

/**
 * Pace (seg/100m) para una zona, a partir del umbral. Se calcula en
 * VELOCIDAD y se convierte a pace solo al final (ver trainiq-physiology:
 * el pace no es lineal, interpolar directamente sobre él introduce error).
 */
export function paceNatacion(umbralSeg100m: number, zona: ZonaNatacion): { min: number; max: number } {
  const { lo, hi } = PORC_VELOCIDAD[zona];
  // % más alto de velocidad -> más rápido -> pace (seg/100m) MENOR.
  return {
    min: Math.round(umbralSeg100m / hi),
    max: Math.round(umbralSeg100m / lo),
  };
}

function redondear25(m: number): number {
  return Math.max(25, Math.round(m / 25) * 25);
}

/** Distancia que se nada en `segundos` al ritmo medio de una zona. */
function distanciaPara(segundos: number, umbralSeg100m: number, zona: ZonaNatacion): number {
  const { min, max } = paceNatacion(umbralSeg100m, zona);
  const paceMedio = (min + max) / 2;
  return redondear25((segundos / paceMedio) * 100);
}

/**
 * ¿Recuperación activa o base aeróbica? Mismo umbral que ya usa
 * `sesionExtra.ts` para el running (TSB < -10 = "cargado"). Se reutiliza el
 * mismo criterio para no duplicar lógica de decisión con cortes distintos.
 */
export function elegirZonaNatacion(readiness: number): { zona: ZonaNatacion; motivo: string } {
  if (readiness < -10) {
    return { zona: "recuperacion", motivo: "vienes con fatiga acumulada; nado suave y continuo, sin sumar carga" };
  }
  return { zona: "base", motivo: "aporta base aeróbica que no compite con tu carga de correr" };
}

/**
 * Construye una sesión de natación corta a partir del tiempo disponible y el
 * estado del atleta. No escribe nada — solo devuelve la elección, igual que
 * `elegirSesion` en catalogo.ts para running.
 */
export function construirSesionNatacion(
  minutosDisponibles: number,
  readiness: number,
  umbralSeg100m: number,
): EleccionNatacion {
  // "Es una sesión corta" (criterio del coach): tope de 40 minutos aunque
  // el atleta tenga más tiempo disponible.
  const dosisMin = Math.max(15, Math.min(minutosDisponibles, 40));
  const dosisSeg = dosisMin * 60;
  const { zona, motivo } = elegirZonaNatacion(readiness);

  const calSeg = Math.round(dosisSeg * 0.15);
  const enfSeg = Math.round(dosisSeg * 0.10);
  const ppalSeg = dosisSeg - calSeg - enfSeg;

  const paceRecup = paceNatacion(umbralSeg100m, "recuperacion");
  const paceZona = paceNatacion(umbralSeg100m, zona);

  const calentamiento: PasoNatacion = {
    tipo: "calentamiento",
    distM: distanciaPara(calSeg, umbralSeg100m, "recuperacion"),
    zona: "recuperacion",
    paceMinSeg100m: paceRecup.min,
    paceMaxSeg100m: paceRecup.max,
    nota: "suave, técnica",
  };
  const enfriamiento: PasoNatacion = {
    tipo: "enfriamiento",
    distM: distanciaPara(enfSeg, umbralSeg100m, "recuperacion"),
    zona: "recuperacion",
    paceMinSeg100m: paceRecup.min,
    paceMaxSeg100m: paceRecup.max,
    nota: "suave",
  };

  let principal: PasoNatacion;
  const distPpal = distanciaPara(ppalSeg, umbralSeg100m, zona);
  if (zona === "recuperacion") {
    // Recuperación activa: continuo, sin series — partirlo en repeticiones
    // le añadiría descansos que no aportan nada a un nado de soltura.
    principal = {
      tipo: "principal", distM: distPpal, zona,
      paceMinSeg100m: paceZona.min, paceMaxSeg100m: paceZona.max,
      nota: "continuo",
    };
  } else {
    // Base aeróbica: en repeticiones de 100 o 200m, según cuánto entre.
    const bloque = distPpal >= 800 ? 200 : 100;
    const reps = Math.max(2, Math.round(distPpal / bloque));
    principal = {
      tipo: "principal", distM: bloque, zona, reps,
      recuperacionSeg: 15,
      paceMinSeg100m: paceZona.min, paceMaxSeg100m: paceZona.max,
    };
  }

  const pasos = [calentamiento, principal, enfriamiento];
  const distTotalM = pasos.reduce((s, p) => s + p.distM * (p.reps || 1), 0);

  return {
    nombre: zona === "recuperacion" ? "Natación de recuperación" : "Natación · base aeróbica",
    intencion: motivo,
    pasos,
    minTotales: dosisMin,
    distTotalM,
  };
}
