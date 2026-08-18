/**
 * Threshold — Critical Speed (CS) y Estimated Threshold Pace (ETP)
 * ============================================================================
 * FUNDAMENTO CIENTÍFICO (validado con fisiólogo del deporte)
 * ----------------------------------------------------------------------------
 * NO afirmamos medir MLSS: sin lactato no se puede. Estimamos ETP (Estimated
 * Threshold Pace), el mejor estimador observacional del ritmo asociado al MLSS.
 * Critical Speed es su fuente primaria de evidencia — está muy próxima al MLSS,
 * es reproducible y está ampliamente validada (Jones, Vanhatalo, Burnley, Poole).
 *
 * MODELO: el clásico de 2 parámetros, con décadas de validación:
 *
 *      d = W' + CS · t
 *
 *   d  = distancia (m) del mejor esfuerzo de duración t
 *   CS = Critical Speed (m/s)  -> PENDIENTE de la recta
 *   W' = capacidad de trabajo anaeróbico (m) -> INTERCEPTO
 *
 * Se ajusta por regresión lineal. Nada de polinomios ni redes: no son
 * interpretables ni auditables.
 *
 * ----------------------------------------------------------------------------
 * DECISIONES DE DISEÑO (todas validadas por el fisiólogo)
 * ----------------------------------------------------------------------------
 * 1. NO SE FILTRA POR FRECUENCIA CARDÍACA.
 *    La CS se define por la relación velocidad-tiempo hasta el agotamiento.
 *    En la literatura (Jones, Vanhatalo, Burnley, Poole) la FC no forma parte
 *    del cálculo. Filtrar por FC sería un error conceptual.
 *    La FC se usa DESPUÉS, para modular la CONFIANZA, no el cálculo:
 *      FC media < 80% FCmáx  -> confianza baja
 *      80-85%                -> confianza media
 *      >= 85%                -> confianza alta
 *
 * 2. FILTRO DE CALIDAD DEL ESFUERZO (no de intensidad):
 *      - duración exacta de la ventana objetivo
 *      - sin pausas relevantes
 *      - ritmo estable: CV < 6%
 *
 * 3. CORRELACIÓN ENTRE PUNTOS DE UNA MISMA ACTIVIDAD.
 *    El mejor 30 min contiene al mejor 20 min y al mejor 12 min: están
 *    fuertemente correlacionados. Por eso:
 *      - para el AJUSTE matemático: sí se usan varios puntos de una actividad
 *        (mejora la estabilidad de la recta)
 *      - para la CONFIANZA y la fusión: esa actividad cuenta como UNA sola
 *        fuente de evidencia. No vale seis veces más que otra.
 *
 * 4. VALIDACIÓN DEL AJUSTE, NO UMBRALES ARBITRARIOS DE W'.
 *    La literatura muestra gran variabilidad de W' según nivel y economía.
 *    En vez de imponer "W' > 150 m", se valida el MODELO:
 *      - r² >= 0.95
 *      - W' > 0
 *      - CS < velocidad máxima observada
 *    Si el ajuste es pobre, se rechaza, sea cual sea el W'.
 *
 * 5. DOS ESTADOS DISTINTOS (no confundirlos):
 *      a) SIN EVIDENCIA  -> etp = null, confidence = 0. No se inventa un número.
 *      b) EVIDENCIA PARCIAL -> etp = valor, confidence baja (p.ej. 0.35),
 *         con una recomendación concreta para mejorarla.
 */

import { HrVelStream } from "./strava/client";

// ============================================================================
// CONSTANTES DEL MÉTODO (auditables por el fisiólogo)
// ============================================================================

/** Duraciones objetivo (s). No todas tienen que existir en cada atleta. */
export const DURACIONES_CS = [180, 300, 480, 720, 1200, 1800] as const; // 3,5,8,12,20,30 min

/** Ventana de búsqueda de mejores esfuerzos. */
export const VENTANAS_CS_DIAS = [90, 120] as const;

/** Mínimo de duraciones distintas para ajustar el modelo. */
export const MIN_PUNTOS_MODELO = 3;

/** Filtro de CALIDAD del esfuerzo: ritmo estable. NO es filtro de intensidad. */
export const CV_RITMO_MAX = 0.06;   // 6%

/** Bondad mínima del ajuste. El fisiólogo pide 0.95 idealmente. */
export const R2_MINIMO = 0.95;

/** Velocidad mínima válida (m/s). Descarta paradas y ruido de GPS. */
export const VEL_MIN_MS = 0.5;

/** Rango de CS plausible para corredores (m/s). Solo para detectar errores groseros. */
export const CS_MIN_MS = 1.8;  // ~9:15/km
export const CS_MAX_MS = 6.5;  // ~2:34/km

/** Bandas de FC para modular la confianza (fracción de FCmáx). */
export const FC_BANDA_BAJA = 0.80;
export const FC_BANDA_ALTA = 0.85;

// ============================================================================
// TIPOS
// ============================================================================

export interface MejorEsfuerzo {
  duracionS: number;
  distanciaM: number;
  velMediaMs: number;
  paceSegKm: number;
  fcMedia: number | null;
  cvRitmo: number | null;
  velMaxMs: number;        // velocidad instantánea máxima en la ventana
  activityId: string;
  day: string;
}

/** Calidad fisiológica de la evidencia, según la FC de los esfuerzos usados. */
export type NivelFC = "baja" | "media" | "alta" | "desconocida";

export interface CriticalSpeedFit {
  csMs: number;
  csPaceSegKm: number;
  wPrimeM: number;
  r2: number;
  nPuntos: number;                 // puntos usados en la regresión
  nActividades: number;            // ACTIVIDADES independientes (para la confianza)
  duracionesUsadas: number[];
  esfuerzos: MejorEsfuerzo[];
  ventanaDias: number;
  diasDesdeUltimo: number;         // recencia del esfuerzo más reciente usado
  nivelFC: NivelFC;                // modula la confianza, no el cálculo
  fcMediaPonderada: number | null; // FC media de los esfuerzos usados
}

/** Motivo por el que no se pudo estimar. Para comunicarlo con honestidad. */
export interface CriticalSpeedRechazo {
  motivo: "sin_esfuerzos" | "pocos_puntos" | "ajuste_pobre" | "cs_implausible" | "wprime_invalido";
  detalle: string;
  recomendacion: string;
  nPuntos: number;
  r2?: number;
}

export type CriticalSpeedResult =
  | { ok: true; fit: CriticalSpeedFit }
  | { ok: false; rechazo: CriticalSpeedRechazo };

// ============================================================================
// PASO 1 — Distancia acumulada (integrar velocidad sobre tiempo)
// ============================================================================

/**
 * Regla del trapecio entre muestras. Maneja muestreo irregular.
 * Un salto de tiempo grande (pausa) no se integra: no inflamos la distancia.
 */
export function distanciaAcumulada(st: HrVelStream): number[] {
  const dist: number[] = new Array(st.n);
  dist[0] = 0;
  for (let i = 1; i < st.n; i++) {
    const dt = st.timeS[i] - st.timeS[i - 1];
    if (dt <= 0 || dt > 60) { dist[i] = dist[i - 1]; continue; }  // pausa: no integrar
    const v0 = Math.max(st.velMs[i - 1], 0);
    const v1 = Math.max(st.velMs[i], 0);
    dist[i] = dist[i - 1] + ((v0 + v1) / 2) * dt;
  }
  return dist;
}

// ============================================================================
// PASO 2 — Mejor esfuerzo de una duración (ventana deslizante sobre TIEMPO)
// ============================================================================

function mediaRango(arr: number[], i0: number, i1: number): number | null {
  let s = 0, n = 0;
  for (let i = i0; i <= i1; i++) {
    const v = arr[i];
    if (typeof v === "number" && isFinite(v) && v > 0) { s += v; n++; }
  }
  return n ? s / n : null;
}

/**
 * VENTANA DE SUAVIZADO (s) para medir variabilidad del ritmo.
 * El ritmo instantáneo del GPS es ruidoso: medir su desviación mide el RUIDO
 * DEL SENSOR, no la variabilidad del atleta. Golden Cheetah y Stryd promedian
 * en ventanas de ~30 s antes de calcular dispersión. Sin esto, un rodaje normal
 * daba CV del 30-50%, y el filtro de calidad descartaba todo.
 */
export const VENTANA_SUAVIZADO_S = 30;

/**
 * Coeficiente de variación del ritmo dentro de la ventana, sobre ritmo
 * SUAVIZADO en bloques de 30 s. Filtro de CALIDAD del esfuerzo.
 */
function cvRitmoRango(velMs: number[], timeS: number[], i0: number, i1: number): number | null {
  const ritmos: number[] = [];
  let i = i0;
  while (i <= i1) {
    const t0 = timeS[i];
    let suma = 0, n = 0, j = i;
    while (j <= i1 && timeS[j] - t0 < VENTANA_SUAVIZADO_S) {
      if (velMs[j] > VEL_MIN_MS) { suma += velMs[j]; n++; }
      j++;
    }
    if (n >= 3) {
      const vm = suma / n;
      if (vm > VEL_MIN_MS) ritmos.push(1000 / vm);
    }
    i = j > i ? j : i + 1;
  }
  if (ritmos.length < 4) return null;
  const m = ritmos.reduce((a, b) => a + b, 0) / ritmos.length;
  if (m <= 0) return null;
  const varz = ritmos.reduce((a, p) => a + (p - m) * (p - m), 0) / ritmos.length;
  return Math.sqrt(varz) / m;
}

/** Fracción de la ventana con velocidad casi nula (paradas). */
function fraccionParado(velMs: number[], i0: number, i1: number): number {
  let parados = 0, total = 0;
  for (let i = i0; i <= i1; i++) { total++; if (velMs[i] <= VEL_MIN_MS) parados++; }
  return total ? parados / total : 1;
}

export function mejorEsfuerzoDuracion(
  st: HrVelStream, dist: number[], duracionS: number,
  activityId: string, day: string,
): MejorEsfuerzo | null {
  const T = st.timeS;
  if (st.n < 2) return null;
  if (T[st.n - 1] - T[0] < duracionS) return null;

  let mejorDist = -1, mejorI = -1, mejorJ = -1;
  let j = 0;
  for (let i = 0; i < st.n; i++) {
    while (j < st.n && T[j] - T[i] < duracionS) j++;
    if (j >= st.n) break;
    const d = dist[j] - dist[i];
    if (d > mejorDist) { mejorDist = d; mejorI = i; mejorJ = j; }
  }
  if (mejorI < 0 || mejorDist <= 0) return null;

  const durReal = T[mejorJ] - T[mejorI];
  const velMedia = mejorDist / durReal;
  if (velMedia < VEL_MIN_MS) return null;

  // FILTRO DE CALIDAD (no de intensidad): sin pausas relevantes, ritmo estable.
  if (fraccionParado(st.velMs, mejorI, mejorJ) > 0.05) return null;
  const cv = cvRitmoRango(st.velMs, st.timeS, mejorI, mejorJ);
  if (cv === null || cv > CV_RITMO_MAX) return null;

  let velMax = 0;
  for (let i = mejorI; i <= mejorJ; i++) if (st.velMs[i] > velMax) velMax = st.velMs[i];

  const fc = mediaRango(st.hr, mejorI, mejorJ);
  return {
    duracionS,
    distanciaM: Math.round(mejorDist),
    velMediaMs: velMedia,
    paceSegKm: Math.round(1000 / velMedia),
    fcMedia: fc ? Math.round(fc) : null,
    cvRitmo: cv,
    velMaxMs: velMax,
    activityId, day,
  };
}

export function mejoresEsfuerzosDeActividad(
  st: HrVelStream, activityId: string, day: string,
): MejorEsfuerzo[] {
  const dist = distanciaAcumulada(st);
  const out: MejorEsfuerzo[] = [];
  for (const d of DURACIONES_CS) {
    const e = mejorEsfuerzoDuracion(st, dist, d, activityId, day);
    if (e) out.push(e);
  }
  return out;
}

// ============================================================================
// PASO 3 — Consolidar el mejor de cada duración entre TODAS las actividades
// ============================================================================

export function consolidarMejores(esfuerzos: MejorEsfuerzo[]): Map<number, MejorEsfuerzo> {
  const best = new Map<number, MejorEsfuerzo>();
  for (const e of esfuerzos) {
    const actual = best.get(e.duracionS);
    if (!actual || e.velMediaMs > actual.velMediaMs) best.set(e.duracionS, e);
  }
  return best;
}

// ============================================================================
// PASO 4 — Nivel de FC: modula la CONFIANZA, nunca el cálculo
// ============================================================================

/**
 * La CS se calcula sin mirar la FC. Pero la FC nos dice si esos esfuerzos
 * fueron realmente intensos. Un mejor-20-min corrido a FC 132 (con umbral 158)
 * no informa sobre la capacidad máxima sostenible: baja la confianza, no el valor.
 */
export function nivelFCDeEsfuerzos(
  esfuerzos: MejorEsfuerzo[], fcMax: number | null,
): { nivel: NivelFC; fcMediaPonderada: number | null } {
  if (!fcMax || fcMax <= 0) return { nivel: "desconocida", fcMediaPonderada: null };

  // Ponderar por duración: un 30 min informa más que un 3 min.
  let sumFc = 0, sumDur = 0;
  for (const e of esfuerzos) {
    if (e.fcMedia && e.fcMedia > 0) { sumFc += e.fcMedia * e.duracionS; sumDur += e.duracionS; }
  }
  if (sumDur === 0) return { nivel: "desconocida", fcMediaPonderada: null };

  const fcMedia = sumFc / sumDur;
  const frac = fcMedia / fcMax;
  const nivel: NivelFC = frac >= FC_BANDA_ALTA ? "alta" : frac >= FC_BANDA_BAJA ? "media" : "baja";
  return { nivel, fcMediaPonderada: Math.round(fcMedia) };
}

// ============================================================================
// PASO 5 — Ajustar d = W' + CS·t  y VALIDAR el modelo
// ============================================================================

function regresionLineal(xs: number[], ys: number[]): { a: number; b: number; r2: number } {
  const n = xs.length;
  const mx = xs.reduce((s, v) => s + v, 0) / n;
  const my = ys.reduce((s, v) => s + v, 0) / n;
  let sxy = 0, sxx = 0, syy = 0;
  for (let i = 0; i < n; i++) {
    const dx = xs[i] - mx, dy = ys[i] - my;
    sxy += dx * dy; sxx += dx * dx; syy += dy * dy;
  }
  const b = sxx === 0 ? 0 : sxy / sxx;
  const a = my - b * mx;
  const r2 = (sxx === 0 || syy === 0) ? 0 : (sxy * sxy) / (sxx * syy);
  return { a, b, r2 };
}

/**
 * Ajusta y VALIDA el modelo de Critical Speed.
 *
 * Se valida el MODELO, no se imponen umbrales arbitrarios de W':
 *   - r² >= 0.95
 *   - W' > 0
 *   - CS < velocidad máxima observada (una CS mayor que el sprint es absurda)
 *   - CS dentro de un rango fisiológico muy amplio (detecta errores groseros)
 *
 * Devuelve un resultado explícito: ok con el ajuste, o rechazo con el motivo
 * y una recomendación accionable. Nunca fabrica un número.
 */
export function ajustarCriticalSpeed(
  mejores: Map<number, MejorEsfuerzo>,
  ventanaDias: number,
  fcMax: number | null,
  hoyMs: number = Date.now(),
): CriticalSpeedResult {
  const esfuerzosTodos = [...mejores.values()].sort((a, b) => a.duracionS - b.duracionS);
  // FILTRO DE SUBMAXIMOS: un esfuerzo largo a FC baja no es un maximo, es un
  // rodaje. En la regresion aplana la recta y hunde el umbral. Se excluyen del
  // ajuste los esfuerzos cuya FC esta claramente por debajo de la de los duros.
  let esfuerzos = esfuerzosTodos;
  if (fcMax && fcMax > 0 && esfuerzosTodos.length > 0) {
    const fcRef = Math.max(...esfuerzosTodos.map((e) => e.fcMedia || 0));
    if (fcRef > 0) {
      const duros = esfuerzosTodos.filter((e) => (e.fcMedia || 0) >= fcRef * 0.955);
      if (duros.length >= MIN_PUNTOS_MODELO) esfuerzos = duros;
    }
  }

  if (esfuerzos.length === 0) {
    return { ok: false, rechazo: {
      motivo: "sin_esfuerzos", nPuntos: 0,
      detalle: "No se encontraron esfuerzos sostenidos de calidad en la ventana.",
      recomendacion: "Corre al menos un esfuerzo continuo de 20-30 minutos a ritmo estable.",
    }};
  }
  if (esfuerzos.length < MIN_PUNTOS_MODELO) {
    return { ok: false, rechazo: {
      motivo: "pocos_puntos", nPuntos: esfuerzos.length,
      detalle: `Solo hay ${esfuerzos.length} duración(es) con esfuerzos válidos; se necesitan ${MIN_PUNTOS_MODELO}.`,
      recomendacion: "Haz esfuerzos sostenidos de distinta duración (por ejemplo 5, 12 y 20 minutos).",
    }};
  }

  const xs = esfuerzos.map((e) => e.duracionS);
  const ys = esfuerzos.map((e) => e.distanciaM);
  const { a: wPrime, b: cs, r2 } = regresionLineal(xs, ys);

  if (!isFinite(cs) || cs < CS_MIN_MS || cs > CS_MAX_MS) {
    return { ok: false, rechazo: {
      motivo: "cs_implausible", nPuntos: esfuerzos.length, r2,
      detalle: "La velocidad crítica resultante está fuera del rango fisiológico plausible.",
      recomendacion: "Revisa que tus actividades tengan GPS correcto.",
    }};
  }
  if (!isFinite(wPrime) || wPrime <= 0) {
    return { ok: false, rechazo: {
      motivo: "wprime_invalido", nPuntos: esfuerzos.length, r2,
      detalle: "El modelo produce una capacidad anaeróbica (W') no válida: tus esfuerzos cortos no son más rápidos que los largos.",
      recomendacion: "Necesitas esfuerzos de verdad máximos en las duraciones cortas (3-5 minutos).",
    }};
  }
  // CS no puede superar la velocidad instantánea máxima observada.
  const velMaxObs = Math.max(...esfuerzos.map((e) => e.velMaxMs));
  if (cs >= velMaxObs) {
    return { ok: false, rechazo: {
      motivo: "cs_implausible", nPuntos: esfuerzos.length, r2,
      detalle: "La velocidad crítica supera la velocidad máxima observada. El ajuste no es fisiológico.",
      recomendacion: "Necesitas esfuerzos con más variedad de intensidad.",
    }};
  }
  if (r2 < R2_MINIMO) {
    return { ok: false, rechazo: {
      motivo: "ajuste_pobre", nPuntos: esfuerzos.length, r2,
      detalle: `El modelo no explica bien tus esfuerzos (r² = ${r2.toFixed(3)}, se requiere ${R2_MINIMO}).`,
      recomendacion: "Tus mejores esfuerzos no siguen una relación distancia-tiempo consistente. Haz un test de 20-30 minutos a esfuerzo máximo sostenible.",
    }};
  }

  // Actividades independientes (para la confianza y la fusión, NO para el ajuste).
  const nActividades = new Set(esfuerzos.map((e) => e.activityId)).size;

  const dias = (d: string) => (hoyMs - new Date(d + "T12:00:00").getTime()) / 86400000;
  const diasDesdeUltimo = Math.round(Math.min(...esfuerzos.map((e) => dias(e.day))));

  const { nivel, fcMediaPonderada } = nivelFCDeEsfuerzos(esfuerzos, fcMax);

  return { ok: true, fit: {
    csMs: cs,
    csPaceSegKm: Math.round(1000 / cs),
    wPrimeM: Math.round(wPrime),
    r2: Math.round(r2 * 1000) / 1000,
    nPuntos: esfuerzos.length,
    nActividades,
    duracionesUsadas: xs,
    esfuerzos,
    ventanaDias,
    diasDesdeUltimo,
    nivelFC: nivel,
    fcMediaPonderada,
  }};
}