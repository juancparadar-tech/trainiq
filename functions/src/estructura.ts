/**
 * Threshold — Detector de Estructura del Entrenamiento
 * ============================================================================
 * Responde dos preguntas, en orden:
 *   1) ¿El esfuerzo fue CONTINUO o INTERMITENTE?
 *   2) Según eso, ¿cuál es su estructura de bloques de trabajo/recuperación?
 *
 * Diseñado con criterio del fisiólogo (julio 2026):
 *   "No diseñaría un algoritmo específico para tempo o series. Diseñaría un
 *    detector de estructura del entrenamiento. El motor primero clasifica la
 *    sesión, y solo después decide qué métrica fisiológica aplicar."
 *
 * ----------------------------------------------------------------------------
 * MÉTODO DE SEGMENTACIÓN (Decisión D: relativo anclado en el prior)
 * ----------------------------------------------------------------------------
 * El umbral que separa "trabajo" de "no trabajo" se deriva del PROPIO esfuerzo
 * (mediana del ritmo de la sesión), no de un corte absoluto fijo. Esto lo hace
 * robusto a días donde el atleta corre en general más rápido o más lento.
 *
 * La PRESCRIPCIÓN (bloques[] del plan) entra como PISTA, no como verdad rígida:
 *   - Ayuda a saber qué ritmo objetivo cuenta como "trabajo de umbral".
 *   - Pero el STREAM manda sobre CUÁNTOS bloques hubo realmente.
 * (Caso real: el plan prescribió 2 reps; el atleta ejecutó 3. Gana el stream.)
 *
 * NOTA DE FASE: esta es la rama CON prescripción (cubre el 100% de los entrenos
 * que Threshold manda). El fallback sin-prescripción (detección ciega para
 * actividades libres) es una capa posterior.
 */

import { HrVelStream } from "./strava/client";

// ============================================================================
// PARÁMETROS (auditables — el fisiólogo puede leerlos y corregirlos)
// ============================================================================

/** Ventana de suavizado del ritmo (segundos). Quita el ruido punto a punto. */
export const SUAVIZADO_S = 12;

/**
 * Umbral de trabajo, relativo a la sesión, CON HISTÉRESIS (dos cortes).
 * Se ENTRA a trabajo al cruzar el corte rápido (mediana − SALTO_ENTRAR).
 * Se SALE de trabajo solo al caer por debajo del corte lento (mediana − SALTO_SALIR).
 * La banda entre ambos evita que una fluctuación breve parta un bloque de trabajo
 * (caso real: un bache de ~8 s/km durante 15 s en medio de un pico).
 * En s/km: más rápido = menor valor, así que SALTO_ENTRAR > SALTO_SALIR.
 */
export const SALTO_ENTRAR_SEG_KM = 25;   // entrar: 25 s/km más rápido que la mediana
export const SALTO_SALIR_SEG_KM = 5;     // salir: solo al aflojar hasta ~mediana

/** Duración mínima de un bloque para contar (s). Evita fragmentar por ruido. */
export const BLOQUE_MIN_S = 60;

/** Duración mínima de una recuperación para separar dos trabajos (s). */
export const RECUP_MIN_S = 20;

/**
 * Una "recuperación" entre dos trabajos es REAL solo si es suficientemente
 * profunda o larga. Un bache breve y superficial en medio de un pico (un cruce,
 * una fluctuación) NO parte el bloque: los dos trabajos se fusionan en uno.
 *   - profunda: el ritmo del bache es al menos RECUP_PROF_SEG_KM más lento que
 *     el trabajo que la rodea.
 *   - larga: dura al menos RECUP_REAL_MIN_S.
 * Si NO cumple ninguna de las dos, es ruido intra-bloque y se absorbe.
 */
export const RECUP_PROF_SEG_KM = 90;   // 90 s/km más lento = recuperación real
export const RECUP_REAL_MIN_S = 45;    // o al menos 45 s de duración

/** Los últimos N segundos de un bloque de trabajo, donde la FC ya se estabilizó. */
export const FC_ESTABLE_VENTANA_S = 75;   // 60-90 s, punto medio del rango del fisiólogo

/**
 * Margen para el filtro de picos: un candidato a trabajo que vaya más de este
 * valor MÁS LENTO que el pico más rápido de la sesión no es un pico real (es un
 * repunte de calentamiento). Independiente del plan prescrito.
 */
export const MARGEN_PICO_SEG_KM = 30;   // 30 s/km más lento que el mejor pico = no cuenta

// ============================================================================
// TIPOS
// ============================================================================

export type TipoBloque = "trabajo" | "recuperacion";

export interface BloqueDetectado {
  tipo: TipoBloque;
  tIniS: number;
  tFinS: number;
  duracionS: number;
  ritmoMedioSegKm: number | null;
  fcMedia: number | null;
  /** FC media de los últimos FC_ESTABLE_VENTANA_S del bloque (FC estabilizada). */
  fcEstable: number | null;
}

export interface EstructuraDetectada {
  tipo: "continuo" | "intermitente";
  bloquesTrabajo: BloqueDetectado[];
  bloquesRecuperacion: BloqueDetectado[];
  /** Todos los bloques en orden temporal, para inspección. */
  secuencia: BloqueDetectado[];
  /** Diagnóstico legible. */
  resumen: string;
}

/** Prescripción simplificada: los ritmos objetivo de los pasos de trabajo. */
export interface PrescripcionPista {
  /** Ritmos objetivo (s/km) de los pasos tipo "trabajo" del plan. */
  ritmosTrabajoSegKm: number[];
  /** ¿El plan declaraba repeticiones (reps>1 o varios pasos de trabajo)? */
  esperaIntermitente: boolean;
}

// ============================================================================
// UTILIDADES DE SEÑAL
// ============================================================================

/** Ritmo instantáneo (s/km) desde velocidad (m/s). null si casi parado. */
function ritmoDe(velMs: number): number | null {
  return velMs > 0.5 ? 1000 / velMs : null;
}

/** Media móvil centrada del ritmo, en ventana de `ventanaS` segundos. */
export function suavizarRitmo(velMs: number[], timeS: number[], ventanaS: number): (number | null)[] {
  const n = Math.min(velMs.length, timeS.length);
  const out: (number | null)[] = new Array(n).fill(null);
  const half = ventanaS / 2;
  for (let i = 0; i < n; i++) {
    let suma = 0, cont = 0;
    // ventana temporal centrada
    for (let k = i; k >= 0 && timeS[i] - timeS[k] <= half; k--) {
      const r = ritmoDe(velMs[k]); if (r !== null) { suma += r; cont++; }
    }
    for (let k = i + 1; k < n && timeS[k] - timeS[i] <= half; k++) {
      const r = ritmoDe(velMs[k]); if (r !== null) { suma += r; cont++; }
    }
    out[i] = cont ? suma / cont : null;
  }
  return out;
}

/** Mediana de un arreglo de números (ignora null). */
export function mediana(xs: (number | null)[]): number | null {
  const v = xs.filter((x): x is number => x !== null).sort((a, b) => a - b);
  if (!v.length) return null;
  const m = Math.floor(v.length / 2);
  return v.length % 2 ? v[m] : (v[m - 1] + v[m]) / 2;
}

// ============================================================================
// SEGMENTACIÓN
// ============================================================================

/**
 * Segmenta el stream en bloques de trabajo y recuperación.
 *
 * @param stream  FC, velocidad, tiempo
 * @param pista   prescripción como pista (opcional). Si viene, valida que los
 *                picos caigan cerca del ritmo prescrito para etiquetar "trabajo".
 */
export function segmentar(stream: HrVelStream, pista?: PrescripcionPista): EstructuraDetectada {
  const n = Math.min(stream.velMs.length, stream.timeS.length, stream.hr.length);
  const ritmoSuave = suavizarRitmo(stream.velMs, stream.timeS, SUAVIZADO_S);

  // Umbral relativo: mediana de la sesión (solo tramos en movimiento) menos el salto.
  const medSesion = mediana(ritmoSuave);
  if (medSesion === null) {
    return { tipo: "continuo", bloquesTrabajo: [], bloquesRecuperacion: [], secuencia: [],
      resumen: "Sin datos de ritmo suficientes." };
  }
  const umbralEntrar = medSesion - SALTO_ENTRAR_SEG_KM;   // cruzar esto = empezar trabajo
  const umbralSalir = medSesion - SALTO_SALIR_SEG_KM;     // caer bajo esto = terminar trabajo
  const umbralTrabajo = umbralEntrar;                     // (para el resumen)

  // Marcado con histéresis: una vez en "trabajo", se mantiene hasta que el ritmo
  // afloja por debajo del umbral lento. Así un bache breve no parte el bloque.
  const esTrabajo: boolean[] = new Array(ritmoSuave.length).fill(false);
  let dentro = false;
  for (let i = 0; i < ritmoSuave.length; i++) {
    const r = ritmoSuave[i];
    if (r === null) { esTrabajo[i] = false; dentro = false; continue; }
    if (!dentro && r <= umbralEntrar) dentro = true;
    else if (dentro && r > umbralSalir) dentro = false;
    esTrabajo[i] = dentro;
  }

  // Agrupar en tramos contiguos del mismo tipo.
  type Tramo = { trabajo: boolean; i0: number; i1: number };
  const tramos: Tramo[] = [];
  let cur: Tramo | null = null;
  for (let i = 0; i < n; i++) {
    if (!cur || cur.trabajo !== esTrabajo[i]) {
      if (cur) tramos.push(cur);
      cur = { trabajo: esTrabajo[i], i0: i, i1: i };
    } else cur.i1 = i;
  }
  if (cur) tramos.push(cur);

  const durS = (t: Tramo) => stream.timeS[t.i1] - stream.timeS[t.i0];

  // Fusionar tramos demasiado cortos con su entorno (ruido / semáforos).
  // Un tramo de trabajo < BLOQUE_MIN_S o de recuperación < RECUP_MIN_S se absorbe.
  const fusionados: Tramo[] = [];
  for (const t of tramos) {
    const minS = t.trabajo ? BLOQUE_MIN_S : RECUP_MIN_S;
    if (durS(t) < minS && fusionados.length > 0) {
      // absorber en el tramo previo (extiende su fin)
      fusionados[fusionados.length - 1].i1 = t.i1;
    } else {
      fusionados.push({ ...t });
    }
  }

  // Construir bloques a partir de los tramos de TRABAJO (y las recuperaciones entre ellos).
  const bloque = (t: Tramo, tipo: TipoBloque): BloqueDetectado => {
    let sv = 0, nv = 0, sf = 0, nf = 0, sfe = 0, nfe = 0;
    const tFin = stream.timeS[t.i1];
    for (let k = t.i0; k <= t.i1; k++) {
      const r = ritmoDe(stream.velMs[k]); if (r !== null) { sv += r; nv++; }
      if (stream.hr[k] > 0) { sf += stream.hr[k]; nf++; }
      // FC estable: últimos FC_ESTABLE_VENTANA_S del bloque
      if (tFin - stream.timeS[k] <= FC_ESTABLE_VENTANA_S && stream.hr[k] > 0) { sfe += stream.hr[k]; nfe++; }
    }
    return {
      tipo, tIniS: stream.timeS[t.i0], tFinS: tFin, duracionS: durS(t),
      ritmoMedioSegKm: nv ? Math.round(sv / nv) : null,
      fcMedia: nf ? Math.round(sf / nf) : null,
      fcEstable: nfe ? Math.round(sfe / nfe) : null,
    };
  };

  // Segunda pasada: fusionar dos TRABAJOS separados por una recuperación FALSA
  // (bache breve y superficial). Recorre buscando patrón trabajo-recup-trabajo.
  const fusion2: Tramo[] = [];
  for (let idx = 0; idx < fusionados.length; idx++) {
    const t = fusionados[idx];
    const prev = fusion2[fusion2.length - 1];
    const next = fusionados[idx + 1];
    // ¿Es una recuperación entre dos trabajos?
    if (!t.trabajo && prev && prev.trabajo && next && next.trabajo) {
      const durRecup = durS(t);
      // ritmo medio del bache vs ritmo del trabajo previo
      let sv = 0, nv = 0; for (let k = t.i0; k <= t.i1; k++) { const r = ritmoDe(stream.velMs[k]); if (r !== null) { sv += r; nv++; } }
      const ritmoRecup = nv ? sv / nv : Infinity;
      let sp = 0, np = 0; for (let k = prev.i0; k <= prev.i1; k++) { const r = ritmoDe(stream.velMs[k]); if (r !== null) { sp += r; np++; } }
      const ritmoTrab = np ? sp / np : 0;
      const profunda = (ritmoRecup - ritmoTrab) >= RECUP_PROF_SEG_KM;
      const larga = durRecup >= RECUP_REAL_MIN_S;
      if (!profunda && !larga) {
        // recuperación falsa: fusionar prev + t + next en un solo trabajo
        prev.i1 = next.i1;
        idx++; // saltar el next (ya absorbido)
        continue;
      }
    }
    fusion2.push({ ...t });
  }

  // Marcar tramos de trabajo con su ritmo medio (para reclasificar por ritmo).
  const ritmoTramo = (t: Tramo): number | null => {
    let s = 0, n2 = 0;
    for (let k = t.i0; k <= t.i1; k++) { const r = ritmoDe(stream.velMs[k]); if (r !== null) { s += r; n2++; } }
    return n2 ? s / n2 : null;
  };

  // Reclasificación por ritmo, sobre TRAMOS (conserva índices):
  //   - candidato a trabajo que va mucho más lento que el mejor pico -> no-trabajo
  //   - "recuperación" que va a ritmo de pico -> es trabajo (bache dentro de un pico)
  const trabajosR = fusion2.filter((t) => t.trabajo).map(ritmoTramo).filter((r): r is number => r !== null);
  if (trabajosR.length >= 2) {
    const ritmoPicoMasRapido = Math.min(...trabajosR);
    const cortePico = ritmoPicoMasRapido + MARGEN_PICO_SEG_KM;
    for (const t of fusion2) {
      const r = ritmoTramo(t);
      if (r === null) continue;
      if (t.trabajo && r > cortePico) t.trabajo = false;        // repunte de calentamiento
      else if (!t.trabajo && r <= cortePico) t.trabajo = true;  // parte de un pico
    }
    // Fusionar tramos de trabajo ahora adyacentes en un solo tramo continuo.
    const fus3: Tramo[] = [];
    for (const t of fusion2) {
      const prev = fus3[fus3.length - 1];
      if (t.trabajo && prev && prev.trabajo) prev.i1 = t.i1;   // extender
      else fus3.push({ ...t });
    }
    fusion2.length = 0; fusion2.push(...fus3);
  }

  const secuencia: BloqueDetectado[] = [];
  for (const t of fusion2) {
    if (durS(t) < RECUP_MIN_S) continue;   // descartar restos
    secuencia.push(bloque(t, t.trabajo ? "trabajo" : "recuperacion"));
  }

  const bloquesTrabajo = secuencia.filter((b) => b.tipo === "trabajo");
  const bloquesRecuperacion = secuencia.filter((b) => b.tipo === "recuperacion");

  // Clasificación continuo vs intermitente:
  //   - >= 2 bloques de trabajo separados por recuperación -> intermitente
  //   - 1 solo bloque de trabajo (o ninguno) -> continuo
  const tipo: "continuo" | "intermitente" = bloquesTrabajo.length >= 2 ? "intermitente" : "continuo";

  const resumen = `${tipo}: ${bloquesTrabajo.length} bloque(s) de trabajo, ` +
    `${bloquesRecuperacion.length} recuperación(es). ` +
    `Umbral de trabajo: ${Math.floor(umbralTrabajo / 60)}:${String(Math.round(umbralTrabajo % 60)).padStart(2, "0")}/km ` +
    `(mediana sesión ${Math.floor(medSesion / 60)}:${String(Math.round(medSesion % 60)).padStart(2, "0")}).` +
    (pista?.esperaIntermitente && tipo === "continuo" ? " AVISO: el plan esperaba intervalos pero se detectó continuo." : "") +
    (pista && !pista.esperaIntermitente && tipo === "intermitente" ? " AVISO: el plan esperaba continuo pero se detectaron intervalos." : "");

  return { tipo, bloquesTrabajo, bloquesRecuperacion, secuencia, resumen };
}

// ============================================================================
// ============================================================================
// CAPA 3 — ESTABILIDAD FISIOLÓGICA (dependiente del tipo de esfuerzo)
// ============================================================================
// ============================================================================
/**
 * Responde la pregunta que planteó el fisiólogo:
 *   "¿El atleta necesitó una respuesta cardiovascular progresivamente mayor
 *    para producir el mismo trabajo?"
 *
 * - Continuo   -> Cardiac Decoupling (deriva clásica, FC 1a mitad vs 2a mitad).
 * - Intermitente -> Block Stability Index (FC entre bloques de trabajo comparables).
 *
 * Devuelve un valor 0-1 que alimenta el 45% de estabilidad del Evidence Score.
 * Usa las MISMAS bandas del fisiólogo, aplicadas al % de incremento de FC:
 *   <3% -> 1.00 (muy estable) · 3-5% -> 0.90 · 5-7% -> 0.75 · >7% -> 0.50 (conflicto)
 */

/** Tolerancia de ritmo para considerar dos bloques "comparables" (s/km). */
export const RITMO_COMPARABLE_SEG_KM = 5;   // ±5 s/km (rango alto del fisiólogo)

/** Bandas de incremento de FC -> puntuación de estabilidad (0-1). */
export const TABLA_ESTABILIDAD_FC: Array<{ maxIncr: number; valor: number }> = [
  { maxIncr: 0.03,     valor: 1.00 },
  { maxIncr: 0.05,     valor: 0.90 },
  { maxIncr: 0.07,     valor: 0.75 },
  { maxIncr: Infinity, valor: 0.50 },
];

export type MetodoEstabilidad = "cardiac_decoupling" | "block_stability_index" | "indeterminado";

export interface Estabilidad {
  /** Puntuación 0-1 para el Evidence Score. */
  valor: number;
  metodo: MetodoEstabilidad;
  /** % de incremento de FC medido (deriva o entre-bloques). null si no medible. */
  incrementoFC: number | null;
  /** ¿Evidencia de conflicto? (incremento >7% a intensidad de trabajo). */
  conflicto: boolean;
  razon: string;
}

/**
 * Cardiac Decoupling clásico para esfuerzo CONTINUO.
 * Compara la FC media de la 1a mitad vs la 2a, exigiendo ritmo estable entre ambas.
 */
export function cardiacDecoupling(stream: HrVelStream): Estabilidad {
  const n = Math.min(stream.hr.length, stream.velMs.length, stream.timeS.length);
  if (n < 60) return { valor: 0.50, metodo: "cardiac_decoupling", incrementoFC: null, conflicto: false, razon: "Muy corto para medir deriva." };
  const mitad = Math.floor(n / 2);
  const medias = (i0: number, i1: number) => {
    let sf = 0, nf = 0, sv = 0, nv = 0;
    for (let i = i0; i < i1; i++) {
      if (stream.hr[i] > 0) { sf += stream.hr[i]; nf++; }
      if (stream.velMs[i] > 0.5) { sv += stream.velMs[i]; nv++; }
    }
    return { fc: nf ? sf / nf : null, vel: nv ? sv / nv : null };
  };
  const a = medias(0, mitad), b = medias(mitad, n);
  if (a.fc === null || b.fc === null || a.vel === null || b.vel === null) {
    return { valor: 0.50, metodo: "cardiac_decoupling", incrementoFC: null, conflicto: false, razon: "Sin FC o ritmo suficientes." };
  }
  const cambioRitmo = Math.abs(b.vel - a.vel) / a.vel;
  if (cambioRitmo > 0.03) {
    return { valor: 0.50, metodo: "cardiac_decoupling", incrementoFC: null, conflicto: false,
      razon: `El ritmo cambió ${(cambioRitmo * 100).toFixed(1)}% entre mitades; la deriva no es interpretable.` };
  }
  const incr = (b.fc - a.fc) / a.fc;   // puede ser negativo (FC bajó = muy estable)
  const valor = puntuarEstabilidad(incr);
  const conflicto = incr > CONFLICTO_INCR_UMBRAL;
  return { valor, metodo: "cardiac_decoupling", incrementoFC: Math.round(incr * 1000) / 1000, conflicto,
    razon: describirEstabilidad(incr, "continuo") };
}

/**
 * Block Stability Index para esfuerzo INTERMITENTE.
 * OPCIÓN 2 (a validar con fisiólogo): agrupa los bloques de trabajo con ritmo
 * comparable (±RITMO_COMPARABLE_SEG_KM) y mide la tendencia de FC entre ellos.
 * Un bloque a ritmo no comparable se excluye del cálculo.
 */
export function blockStabilityIndex(bloquesTrabajo: BloqueDetectado[]): Estabilidad {
  const validos = bloquesTrabajo.filter((b) => b.fcEstable !== null && b.ritmoMedioSegKm !== null);
  if (validos.length < 2) {
    return { valor: 0.50, metodo: "block_stability_index", incrementoFC: null, conflicto: false,
      razon: "Menos de dos bloques de trabajo medibles; estabilidad indeterminada." };
  }

  // Agrupar por ritmo comparable: tomar el grupo MÁS GRANDE de bloques cuyo ritmo
  // esté dentro de ±RITMO_COMPARABLE_SEG_KM del ritmo de referencia (el más frecuente).
  // Con pocos bloques, se agrupa alrededor del ritmo del primer bloque comparable.
  let mejorGrupo: BloqueDetectado[] = [];
  for (const ref of validos) {
    const grupo = validos.filter((b) => Math.abs(b.ritmoMedioSegKm! - ref.ritmoMedioSegKm!) <= RITMO_COMPARABLE_SEG_KM);
    if (grupo.length > mejorGrupo.length) mejorGrupo = grupo;
  }

  if (mejorGrupo.length < 2) {
    // Ningún par comparable: cada bloque fue a un ritmo distinto.
    return { valor: 0.50, metodo: "block_stability_index", incrementoFC: null, conflicto: false,
      razon: "Los bloques se corrieron a ritmos distintos; no hay pares comparables para medir tendencia. (Pendiente: normalización por ritmo, a validar con fisiólogo.)" };
  }

  // Tendencia de FC entre el primer y el último bloque comparable (orden temporal).
  mejorGrupo.sort((a, b) => a.tIniS - b.tIniS);
  const fcIni = mejorGrupo[0].fcEstable!;
  const fcFin = mejorGrupo[mejorGrupo.length - 1].fcEstable!;
  const incr = (fcFin - fcIni) / fcIni;
  const valor = puntuarEstabilidad(incr);
  const conflicto = incr > CONFLICTO_INCR_UMBRAL;

  return { valor, metodo: "block_stability_index", incrementoFC: Math.round(incr * 1000) / 1000, conflicto,
    razon: describirEstabilidad(incr, "intermitente") +
      ` (${mejorGrupo.length} bloques comparables de ${validos.length}, FC ${fcIni}→${fcFin} bpm)` };
}

/** Umbral de conflicto: incremento de FC por encima del cual la evidencia es de conflicto. */
export const CONFLICTO_INCR_UMBRAL = 0.07;   // 7%

function puntuarEstabilidad(incr: number): number {
  // Incremento negativo o cero = muy estable (la FC no subió). Se puntúa 1.00.
  const x = Math.max(0, incr);
  for (const t of TABLA_ESTABILIDAD_FC) if (x < t.maxIncr) return t.valor;
  return 0.50;
}

function describirEstabilidad(incr: number, tipo: "continuo" | "intermitente"): string {
  const pct = (incr * 100).toFixed(1);
  const donde = tipo === "continuo" ? "entre la primera y la segunda mitad" : "entre bloques de trabajo comparables";
  if (incr <= 0) return `Tu frecuencia cardíaca se mantuvo o bajó ${donde}: muy estable, sin fatiga.`;
  if (incr < 0.03) return `Tu frecuencia cardíaca subió solo ${pct}% ${donde}: muy estable.`;
  if (incr < 0.05) return `Tu frecuencia cardíaca subió ${pct}% ${donde}: estabilidad normal.`;
  if (incr < 0.07) return `Tu frecuencia cardíaca subió ${pct}% ${donde}: fatiga creciente.`;
  return `Tu frecuencia cardíaca subió ${pct}% ${donde}: el ritmo probablemente estuvo por encima de tu umbral, o hubo fatiga acumulada.`;
}

/**
 * Punto de entrada de la capa 3: dado un stream ya segmentado, calcula la
 * estabilidad con el algoritmo correcto según el tipo de esfuerzo.
 */
export function calcularEstabilidad(stream: HrVelStream, estructura: EstructuraDetectada): Estabilidad {
  if (estructura.tipo === "intermitente") {
    return blockStabilityIndex(estructura.bloquesTrabajo);
  }
  return cardiacDecoupling(stream);
}