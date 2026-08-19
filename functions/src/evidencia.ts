/**
 * Threshold — Clasificador de Evidencia
 * ============================================================================
 * QUÉ HACE
 * ----------------------------------------------------------------------------
 * Strava no etiqueta el tipo de entrenamiento. Para saber cuánto puede mover
 * una actividad el ETP del atleta, el motor tiene que reconocerla solo.
 *
 * CLASES DE EVIDENCIA (especificación del fisiólogo):
 *
 *   A — Carrera        -> actualización LIBRE del ETP
 *   B — Test prescrito -> actualización LIBRE del ETP
 *   C — Tempo          -> actualización limitada a ±2 s/km
 *   D — Rodaje         -> NO actualiza el ETP
 *
 * "Una carrera cambia el conocimiento del sistema. Un entrenamiento solo añade
 *  evidencia parcial. Una carrera casi siempre representa un esfuerzo máximo."
 *
 * ----------------------------------------------------------------------------
 * CÓMO SE DETECTA UN TEMPO (criterios del fisiólogo)
 * ----------------------------------------------------------------------------
 * No una regla del tipo "si dura 20 minutos entonces es tempo" — eso falla
 * muchísimo. Se usa una COMBINACIÓN de criterios:
 *
 *   1. Variabilidad del ritmo: CV < 4%
 *   2. Duración: 12-60 minutos
 *   3. FC estable: deriva < 5%
 *   4. Ritmo: entre 90% y 105% del ETP actual
 *
 * ----------------------------------------------------------------------------
 * CÓMO SE DETECTA UNA CARRERA
 * ----------------------------------------------------------------------------
 * Clasificador probabilístico. Ninguna variable decide sola; se acumulan
 * indicios y se produce una `raceConfidence` (0-1):
 *
 *   - FC media cercana al máximo
 *   - Ausencia de pausas
 *   - Pacing continuo (CV bajo)
 *   - Distancia estándar (5K, 10K, 15K, 21.1K, 42.2K)
 *   - Título de la actividad (menciona la carrera)
 *   - Día de la semana (domingo suele ser día de carrera)
 *
 * "Desde la fisiología importa el esfuerzo, no el dorsal. Un entrenamiento de
 *  10 km corrido al máximo vale prácticamente igual que una competición."
 */

import { HrVelStream } from "./strava/client";
import { calcularEvidenceScore, factorAjustePorEvidencia, cvScore, DesgloseEvidencia } from "./evidenceScore";

// ============================================================================
// CONSTANTES (auditables por el fisiólogo)
// ============================================================================

/**
 * Techo de variabilidad: por encima de esto, el ritmo es tan errático que no
 * describe un esfuerzo sostenido (fartlek, intervalos improvisados, paradas).
 * NO es el viejo corte de "CV<4%": ese murió. Entre 4% y 15%, el CV modula el
 * Evidence Score de forma continua en vez de descalificar el esfuerzo.
 */
export const CV_RITMO_INVIABLE = 0.15;         // 15%

// --- Detección de calidad por distribución de ritmo (intervalos) ---
// Los intervalos fallan esTempo (ritmo errático por las recuperaciones) y
// raceConfidence (FC media baja). Pero SÍ son evidencia de umbral: pasan tiempo
// significativo a ritmo de trabajo. Se detectan por la DISTRIBUCIÓN del ritmo,
// no por la media (que mezcla trabajo y recuperación).
// [FIRMADO] calidad si >=15% del tiempo a <= ETP*1.05; el p25 del ritmo (cuartil
// de trabajo) alimenta el ETP, sin contaminarse con las recuperaciones.
export const CALIDAD_FRAC_TIEMPO_MIN = 0.15;
export const CALIDAD_VENTANA_UMBRAL = 1.05;
export const CALIDAD_PERCENTIL_ETP = 0.25;
/** Tempo: duración mínima y máxima (segundos). */
export const TEMPO_DUR_MIN_S = 12 * 60;
export const TEMPO_DUR_MAX_S = 60 * 60;
/** Tempo: deriva cardíaca máxima. */
export const TEMPO_DERIVA_MAX = 0.05;          // 5%
/** Tempo: ritmo entre 90% y 105% del ETP (en velocidad; en ritmo se invierte). */
export const TEMPO_RITMO_MIN_FRAC = 0.90;
export const TEMPO_RITMO_MAX_FRAC = 1.05;

/** Carrera: umbral de confianza para clasificarla como tal. */
export const RACE_CONFIDENCE_MIN = 0.65;

/**
 * Distancias estándar de competición (metros) y su tolerancia.
 *
 * Tolerancia ESTRECHA a propósito: un tempo de 5.1 km no debe leerse como un 5K
 * de competición. Los cronometrajes oficiales son precisos; los entrenamientos,
 * no. La distancia sola nunca decide: es un indicio entre seis.
 */
export const DISTANCIAS_ESTANDAR: Array<{ m: number; nombre: string; tolM: number }> = [
  { m: 5000,  nombre: "5K",           tolM: 80 },
  { m: 10000, nombre: "10K",          tolM: 150 },
  { m: 15000, nombre: "15K",          tolM: 200 },
  { m: 21097, nombre: "Media maratón", tolM: 300 },
  { m: 30000, nombre: "30K",          tolM: 400 },
  { m: 42195, nombre: "Maratón",      tolM: 600 },
];

/** Límite de actualización del ETP para evidencia de clase C (tempo). */
export const LIMITE_TEMPO_SEG_KM = 2;

/** Fracción de tiempo parado que descalifica un esfuerzo "sin pausas". */
export const PAUSAS_MAX_FRAC = 0.02;

/** Palabras en el título que sugieren competición. */
const PALABRAS_CARRERA = [
  "carrera", "race", "maraton", "maratón", "marathon", "media", "half",
  "10k", "5k", "15k", "21k", "42k", "competencia", "competición", "cross",
];

// ============================================================================
// TIPOS
// ============================================================================

export type ClaseEvidencia = "A" | "B" | "C" | "D";

/**
 * Nombres explícitos de cada clase (sugeridos por el fisiólogo). Hacen el
 * sistema mucho más entendible que letras sueltas.
 */
export const NOMBRE_CLASE: Record<ClaseEvidencia, string> = {
  A: "Competitive Evidence",   // carrera / esfuerzo máximo
  B: "Calibration Evidence",   // test prescrito
  C: "Threshold Evidence",     // tempo cerca del umbral
  D: "Supporting Evidence",    // rodaje: sostiene la base, no recalibra
};

export type TipoActividad = "carrera" | "test" | "tempo" | "intervalos" | "rodaje" | "otro";

export interface Clasificacion {
  tipo: TipoActividad;
  clase: ClaseEvidencia;
  /** Cuánto puede mover el ETP esta evidencia (s/km). Infinity = libre. */
  limiteAjusteSegKm: number;
  /** Confianza de que sea una carrera (0-1). Solo informativo si no lo es. */
  raceConfidence: number;
  /** Explicación auditable de por qué se clasificó así. */
  razon: string;
  /** Métricas que sostienen la clasificación. */
  metricas: MetricasEsfuerzo;
  /** Evidence Score (0-100): cuánta evidencia aporta. Modula el ajuste del ETP. */
  evidencia: DesgloseEvidencia | null;
  /** Ritmo (s/km) que debe alimentar el ETP. En intervalos es el p25 (ritmo de
   *  trabajo), no la media global. Si está ausente, se usa paceMedioSegKm. */
  paceParaETP?: number;
}

export interface MetricasEsfuerzo {
  duracionS: number;
  distanciaM: number;
  paceMedioSegKm: number;
  cvRitmo: number | null;
  fcMedia: number | null;
  fcFraccionMax: number | null;
  /** Deriva cardíaca: (FC 2ª mitad − FC 1ª mitad) / FC 1ª mitad, a ritmo similar. */
  derivaCardiaca: number | null;
  fraccionParado: number;
  distanciaEstandar: string | null;
  /** Ritmo relativo al ETP (1.00 = igual al ETP; >1 = más lento). */
  ritmoRelativoETP: number | null;
}

// ============================================================================
// DERIVA CARDÍACA (decoupling)
// ============================================================================

/**
 * Deriva cardíaca (cardiac decoupling).
 *
 * Compara la FC MEDIA de la primera mitad con la FC MEDIA de la segunda, a
 * ritmo similar. No compara extremos: compara promedios de cada mitad, que es
 * lo que hacen TrainingPeaks y la literatura de Pa:Seiler.
 *
 *   "40 min. Primeros 20': 5:48 a 160 ppm. Últimos 20': 5:48 a 169 ppm.
 *    La deriva es demasiado alta. Ese ritmo está por encima del umbral."
 *
 *   deriva = (FC_media_2ª − FC_media_1ª) / FC_media_1ª = (169−160)/160 = 5.6%
 *
 * VALIDEZ: solo tiene sentido si el ritmo se mantuvo estable entre ambas
 * mitades. Si el atleta aceleró, la FC sube por eso, no por deriva. Se devuelve
 * null cuando los ritmos difieren más del 3%.
 *
 * INTERPRETACIÓN: deriva alta (>5%) significa que ese ritmo NO es sostenible;
 * está por encima del umbral real del atleta. Deriva baja significa que sí lo es.
 * Es una de las señales más informativas y casi ninguna app la usa bien.
 */
export function derivaCardiaca(st: HrVelStream): number | null {
  if (st.n < 20) return null;
  const mitad = Math.floor(st.n / 2);

  const medias = (i0: number, i1: number) => {
    let sfc = 0, nfc = 0, sv = 0, nv = 0;
    for (let i = i0; i < i1; i++) {
      if (st.hr[i] > 0) { sfc += st.hr[i]; nfc++; }
      if (st.velMs[i] > 0.5) { sv += st.velMs[i]; nv++; }
    }
    return { fc: nfc ? sfc / nfc : null, vel: nv ? sv / nv : null };
  };

  const a = medias(0, mitad);
  const b = medias(mitad, st.n);
  if (a.fc === null || b.fc === null || a.vel === null || b.vel === null) return null;
  if (a.fc <= 0 || a.vel <= 0) return null;

  // Si el ritmo cambió mucho, la comparación de FC no es válida.
  const cambioRitmo = Math.abs(b.vel - a.vel) / a.vel;
  if (cambioRitmo > 0.03) return null;

  return (b.fc - a.fc) / a.fc;
}

// ============================================================================
// MÉTRICAS DEL ESFUERZO
// ============================================================================

/**
 * VENTANA DE SUAVIZADO para medir variabilidad del ritmo (segundos).
 *
 * CRÍTICO: el ritmo instantáneo del GPS es ruidosísimo. Medir su desviación
 * estándar mide el RUIDO DEL SENSOR, no la variabilidad real del atleta. Con
 * datos reales, un rodaje tranquilo daba CV del 30-50% — absurdo.
 *
 * Golden Cheetah, Stryd y TrainingPeaks promedian el ritmo en ventanas de
 * ~30 segundos antes de calcular dispersión. Un atleta no cambia de ritmo cada
 * segundo; lo que cambia cada segundo es la estimación del GPS.
 *
 * El criterio del fisiólogo (CV < 4% para un tempo) se refiere a la
 * variabilidad REAL del ritmo, no al jitter del sensor.
 */
export const VENTANA_SUAVIZADO_S = 30;

/**
 * Coeficiente de variación del ritmo, medido sobre ritmo SUAVIZADO.
 *
 * 1. Promedia la velocidad en ventanas de 30 s (sobre el eje TIEMPO, no sobre
 *    índices: el muestreo puede ser irregular).
 * 2. Convierte cada ventana a ritmo (s/km).
 * 3. Calcula la desviación estándar relativa de esos ritmos.
 *
 * Así, un tempo estable da CV bajo aunque el GPS oscile, y un fartlek da CV
 * alto de verdad.
 */
export function cvRitmo(st: HrVelStream): number | null {
  if (st.n < 10) return null;

  // Promediar velocidad en ventanas de VENTANA_SUAVIZADO_S segundos.
  const ritmosVentana: number[] = [];
  let i = 0;
  while (i < st.n) {
    const t0 = st.timeS[i];
    let suma = 0, n = 0, j = i;
    while (j < st.n && st.timeS[j] - t0 < VENTANA_SUAVIZADO_S) {
      if (st.velMs[j] > 0.5) { suma += st.velMs[j]; n++; }
      j++;
    }
    // Solo cuenta la ventana si tiene datos suficientes (no fue toda una pausa).
    if (n >= 3) {
      const velMedia = suma / n;
      if (velMedia > 0.5) ritmosVentana.push(1000 / velMedia);
    }
    i = j > i ? j : i + 1;
  }

  if (ritmosVentana.length < 4) return null;   // menos de 2 min de datos útiles

  const m = ritmosVentana.reduce((a, b) => a + b, 0) / ritmosVentana.length;
  if (m <= 0) return null;
  const varz = ritmosVentana.reduce((a, p) => a + (p - m) * (p - m), 0) / ritmosVentana.length;
  return Math.sqrt(varz) / m;
}

/** ¿La distancia coincide con una de competición estándar? */
export function distanciaEstandar(distanciaM: number): string | null {
  for (const d of DISTANCIAS_ESTANDAR) {
    if (Math.abs(distanciaM - d.m) <= d.tolM) return d.nombre;
  }
  return null;
}

/** Fracción del tiempo con velocidad casi nula. */
export function fraccionParado(st: HrVelStream): number {
  if (!st.n) return 1;
  let p = 0;
  for (const v of st.velMs) if (v <= 0.5) p++;
  return p / st.n;
}

export function calcularMetricas(
  st: HrVelStream,
  distanciaM: number,
  movingTimeS: number,
  fcMax: number | null,
  etpSegKm: number | null,
): MetricasEsfuerzo {
  const paceMedio = distanciaM > 0 ? (movingTimeS / (distanciaM / 1000)) : 0;
  let sfc = 0, nfc = 0;
  for (const f of st.hr) if (f > 0) { sfc += f; nfc++; }
  const fcMedia = nfc ? sfc / nfc : null;

  return {
    duracionS: movingTimeS,
    distanciaM,
    paceMedioSegKm: Math.round(paceMedio),
    cvRitmo: cvRitmo(st),
    fcMedia: fcMedia ? Math.round(fcMedia) : null,
    fcFraccionMax: (fcMedia && fcMax) ? fcMedia / fcMax : null,
    derivaCardiaca: derivaCardiaca(st),
    fraccionParado: fraccionParado(st),
    distanciaEstandar: distanciaEstandar(distanciaM),
    // Ritmo relativo: 1.00 = igual al ETP. >1 = más lento que el ETP.
    ritmoRelativoETP: (etpSegKm && etpSegKm > 0 && paceMedio > 0) ? paceMedio / etpSegKm : null,
  };
}

// ============================================================================
// DETECCIÓN DE CARRERA (clasificador probabilístico)
// ============================================================================

/**
 * Acumula indicios. Ninguna variable decide sola.
 * Devuelve una confianza 0-1 de que la actividad sea una competición
 * (o un esfuerzo máximo equivalente, que fisiológicamente vale igual).
 */
export function raceConfidence(
  m: MetricasEsfuerzo,
  titulo: string,
  fechaISO: string,
): { confidence: number; indicios: string[] } {
  const indicios: string[] = [];

  // CONDICIÓN NECESARIA: una carrera es un ESFUERZO MÁXIMO.
  // "Desde la fisiología importa el esfuerzo, no el dorsal."
  // Sin FC cercana al máximo, ninguna combinación de indicios la convierte en
  // carrera: un tempo de 5.1 km no es un 5K de competición.
  if (m.fcFraccionMax !== null && m.fcFraccionMax < 0.90) {
    return { confidence: 0, indicios: ["la intensidad no corresponde a un esfuerzo máximo"] };
  }
  // Sin FC no podemos verificar que fuera máximo: no arriesgamos clase A.
  if (m.fcFraccionMax === null) {
    return { confidence: 0, indicios: ["sin datos de frecuencia cardíaca"] };
  }

  let score = 0;
  const total = 6;   // número de indicios evaluados

  // 1. Distancia estándar de competición
  if (m.distanciaEstandar) { score += 1.4; indicios.push(`distancia estándar (${m.distanciaEstandar})`); }

  // 2. FC cercana al máximo (ya garantizado >= 0.90 por la condición necesaria)
  if (m.fcFraccionMax >= 0.94)      { score += 1.6; indicios.push("FC muy cercana al máximo"); }
  else if (m.fcFraccionMax >= 0.92) { score += 1.2; indicios.push("FC alta"); }
  else                              { score += 0.6; indicios.push("FC de esfuerzo intenso"); }

  // 3. Sin pausas
  if (m.fraccionParado <= PAUSAS_MAX_FRAC) { score += 0.8; indicios.push("sin pausas"); }
  else if (m.fraccionParado > 0.05)        { score -= 1.0; indicios.push("con pausas"); }

  // 4. Pacing continuo
  if (m.cvRitmo !== null) {
    if (m.cvRitmo < 0.05)      { score += 0.8; indicios.push("ritmo muy constante"); }
    else if (m.cvRitmo > 0.12) { score -= 0.8; indicios.push("ritmo irregular"); }
  }

  // 5. Título sugiere competición
  const t = (titulo || "").toLowerCase();
  if (PALABRAS_CARRERA.some((p) => t.includes(p))) { score += 1.2; indicios.push("el título sugiere una carrera"); }

  // 6. Día de la semana (los domingos concentran competiciones)
  const dow = new Date(fechaISO + "T12:00:00Z").getUTCDay();
  if (dow === 0) { score += 0.3; indicios.push("domingo"); }

  const confidence = Math.max(0, Math.min(1, score / total));
  return { confidence, indicios };
}

// ============================================================================
// DETECCIÓN DE TEMPO (criterios combinados del fisiólogo)
// ============================================================================

/**
 * ¿Este esfuerzo es un tempo?
 *
 * CAMBIO IMPORTANTE: el CV del ritmo YA NO es un corte duro. El fisiólogo
 * abandonó el criterio "CV<4%" al ver datos reales de calle:
 *
 *   «4% es demasiado estricto para entrenamiento en calle. Tiene sentido en
 *    pista o laboratorio, no con semáforos, cambios de pendiente, curvas,
 *    tráfico y GPS.»
 *
 * Ahora el CV modula el Evidence Score de forma continua (ver cvScore). Un tempo
 * con CV 8% sigue siendo un tempo; simplemente aporta menos evidencia que uno de
 * pista al 2%. Solo se descarta si el ritmo es tan errático (CV > 15%) que ya no
 * describe un esfuerzo sostenido.
 */
export function esTempo(m: MetricasEsfuerzo): { ok: boolean; fallos: string[] } {
  const fallos: string[] = [];

  if (m.cvRitmo === null) {
    fallos.push("no se pudo medir la estabilidad del ritmo");
  } else if (m.cvRitmo > CV_RITMO_INVIABLE) {
    fallos.push(`el ritmo fue demasiado errático (CV ${(m.cvRitmo * 100).toFixed(1)}%): no describe un esfuerzo sostenido`);
  }
  if (m.duracionS < TEMPO_DUR_MIN_S || m.duracionS > TEMPO_DUR_MAX_S) {
    fallos.push(`duración fuera de rango (${Math.round(m.duracionS / 60)} min, se requiere 12-60)`);
  }
  if (m.derivaCardiaca === null) {
    fallos.push("no se pudo medir la deriva cardíaca");
  } else if (m.derivaCardiaca >= TEMPO_DERIVA_MAX) {
    fallos.push(`deriva cardíaca alta (${(m.derivaCardiaca * 100).toFixed(1)}%, se requiere <5%)`);
  }
  if (m.ritmoRelativoETP === null) {
    fallos.push("sin ETP de referencia");
  } else if (m.ritmoRelativoETP < TEMPO_RITMO_MIN_FRAC || m.ritmoRelativoETP > TEMPO_RITMO_MAX_FRAC) {
    fallos.push(`ritmo lejos del umbral (${(m.ritmoRelativoETP * 100).toFixed(0)}% del ETP, se requiere 90-105%)`);
  }

  return { ok: fallos.length === 0, fallos };
}

// ============================================================================
// ESTADÍSTICAS DE RITMO (para detección de calidad por distribución)
// ----------------------------------------------------------------------------
// Los intervalos tienen media global lenta (recuperaciones) pero pasan tiempo
// real a ritmo de trabajo. Los percentiles capturan eso: el p25 es el ritmo del
// cuartil más rápido (trabajo), sin contaminarse con las recuperaciones.
// ============================================================================
export function calcularPaceStats(st: HrVelStream): {
  percentil: (q: number) => number;
  fracHasta: (paceSegKm: number) => number;
} | null {
  const paces: number[] = [];
  for (const v of st.velMs) {
    if (typeof v === "number" && v > 0.5) {
      const p = 1000 / v;
      if (p < 900) paces.push(p);   // <900 s/km: descarta parado/ruido
    }
  }
  if (paces.length < 10) return null;
  paces.sort((a, b) => a - b);   // ascendente: menor s/km (rápido) primero
  return {
    // percentil(0.25) = ritmo del cuartil más rápido
    percentil: (q: number) => paces[Math.floor(paces.length * q)],
    // fracción del tiempo a ritmo <= paceSegKm (más rápido o igual)
    fracHasta: (paceSegKm: number) => {
      let c = 0;
      for (const p of paces) if (p <= paceSegKm) c++;
      return c / paces.length;
    },
  };
}

// ============================================================================
// CLASIFICACIÓN PRINCIPAL
// ============================================================================

/**
 * Clasifica una actividad y determina cuánto puede mover el ETP.
 *
 * `esTestPrescrito`: lo sabe el llamador (la sesión estaba marcada como test).
 */
export function clasificar(
  st: HrVelStream,
  distanciaM: number,
  movingTimeS: number,
  fcMax: number | null,
  etpSegKm: number | null,
  titulo: string,
  fechaISO: string,
  esTestPrescrito = false,
  cumplimiento = 1.0,          // duración ejecutada / prescrita (para el Duration score)
): Clasificacion {
  const m = calcularMetricas(st, distanciaM, movingTimeS, fcMax, etpSegKm);

  // Evidence Score continuo: cuánta evidencia aporta esta sesión.
  // Reemplaza los cortes duros por curvas interpoladas (deriva, duración, ritmo).
  const errorRitmo = (etpSegKm && m.paceMedioSegKm)
    ? m.paceMedioSegKm - etpSegKm : null;
  const evidencia = calcularEvidenceScore(cumplimiento, m.derivaCardiaca, errorRitmo, m.cvRitmo);

  // --- CLASE B: test prescrito por el motor ---
  // Solo si además supera el control de calidad: sin pausas, GPS válido, esfuerzo real.
  if (esTestPrescrito) {
    const calidadOk = m.fraccionParado <= 0.03 &&
                      (m.fcFraccionMax === null || m.fcFraccionMax >= 0.85);
    if (calidadOk) {
      return {
        tipo: "test", clase: "B", limiteAjusteSegKm: Infinity,
        raceConfidence: 0,
        razon: "Test prescrito ejecutado con calidad suficiente. Actualiza tu capacidad sin restricciones.",
        metricas: m, evidencia,
      };
    }
    // Test ejecutado pero de baja calidad: se degrada a tempo.
    return {
      tipo: "tempo", clase: "C", limiteAjusteSegKm: LIMITE_TEMPO_SEG_KM,
      raceConfidence: 0,
      razon: "El test no cumple los criterios de validez (pausas o intensidad insuficiente). Se usa como evidencia parcial.",
      metricas: m, evidencia,
    };
  }

  // --- CLASE A: carrera (o esfuerzo máximo equivalente) ---
  const race = raceConfidence(m, titulo, fechaISO);
  if (race.confidence >= RACE_CONFIDENCE_MIN) {
    return {
      tipo: "carrera", clase: "A", limiteAjusteSegKm: Infinity,
      raceConfidence: Math.round(race.confidence * 100) / 100,
      razon: `Detectada como esfuerzo máximo (confianza ${Math.round(race.confidence * 100)}%): ${race.indicios.join(", ")}.`,
      metricas: m, evidencia,
    };
  }

  // --- CLASE C: tempo ---
  const tempo = esTempo(m);
  if (tempo.ok) {
    return {
      tipo: "tempo", clase: "C", limiteAjusteSegKm: LIMITE_TEMPO_SEG_KM,
      raceConfidence: Math.round(race.confidence * 100) / 100,
      razon: "Esfuerzo sostenido cerca del umbral, con ritmo estable y deriva cardíaca baja. " +
             `Puede ajustar tu ETP hasta ±${LIMITE_TEMPO_SEG_KM} s/km, escalado por la evidencia que aporta.`,
      metricas: m, evidencia,
    };
  }

  // --- CLASE C: intervalos / calidad (por distribución de ritmo) ---
  // Detecta trabajo de umbral no continuo (que esTempo rechaza por ritmo
  // errático). Si pasó tiempo suficiente a ritmo de umbral, es evidencia real.
  const pst = calcularPaceStats(st);
  if (pst && etpSegKm) {
    const umbralRitmo = etpSegKm * CALIDAD_VENTANA_UMBRAL;
    const fracEnUmbral = pst.fracHasta(umbralRitmo);
    if (fracEnUmbral >= CALIDAD_FRAC_TIEMPO_MIN) {
      const paceParaETP = pst.percentil(CALIDAD_PERCENTIL_ETP);
      return {
        tipo: "intervalos", clase: "C", limiteAjusteSegKm: LIMITE_TEMPO_SEG_KM,
        raceConfidence: Math.round(race.confidence * 100) / 100,
        razon: `Sesión de calidad: ${(fracEnUmbral * 100).toFixed(0)}% del tiempo a ritmo de umbral o más rápido. ` +
               `El ritmo de trabajo (p25: ${Math.round(paceParaETP)} s/km) alimenta tu ETP, hasta ±${LIMITE_TEMPO_SEG_KM} s/km.`,
        metricas: m, evidencia, paceParaETP: Math.round(paceParaETP),
      };
    }
  }

  // --- CLASE D: rodaje ---
  return {
    tipo: "rodaje", clase: "D", limiteAjusteSegKm: 0,
    raceConfidence: Math.round(race.confidence * 100) / 100,
    razon: `No aporta evidencia sobre tu umbral: ${tempo.fallos[0] || "esfuerzo aeróbico suave"}.`,
    metricas: m, evidencia,
  };
}

// ============================================================================
// AJUSTE DEL ETP SEGÚN LA CLASE
// ============================================================================

/**
 * Aplica el límite de actualización del ETP según la clase de evidencia.
 *
 * SALVAGUARDA (regla del fisiólogo): "Si el resultado entra en conflicto con la
 * evidencia histórica, el motor no modifica inmediatamente el ETP, sino que
 * reduce la confianza de la estimación y solicita una segunda fuente
 * independiente antes de realizar cambios importantes."
 *
 * Un conflicto es una diferencia grande (>15 s/km) entre la estimación nueva y
 * la vigente. En ese caso, el cambio se limita a ±5 s/km, sea cual sea la clase.
 */
export const CONFLICTO_UMBRAL_SEG_KM = 15;
export const CONFLICTO_LIMITE_SEG_KM = 5;

export interface AjusteETP {
  etpNuevo: number;
  etpAnterior: number;
  cambioSegKm: number;
  limitado: boolean;
  conflicto: boolean;
  razon: string;
}

export function aplicarAjusteETP(
  etpActual: number,
  etpSugerido: number,
  clase: ClaseEvidencia,
  limiteClase: number,
  evidenceScore = 100,          // 0-100: escala el ajuste de clase C
): AjusteETP {
  const delta = etpSugerido - etpActual;   // + = más lento
  const magnitud = Math.abs(delta);

  // Clase D: no toca el ETP.
  if (clase === "D" || limiteClase === 0) {
    return {
      etpNuevo: etpActual, etpAnterior: etpActual, cambioSegKm: 0,
      limitado: true, conflicto: false,
      razon: "Un rodaje no aporta evidencia sobre tu umbral. Tu ETP no cambia.",
    };
  }

  // Conflicto: la evidencia nueva contradice fuertemente la histórica.
  if (magnitud > CONFLICTO_UMBRAL_SEG_KM) {
    const lim = Math.sign(delta) * CONFLICTO_LIMITE_SEG_KM;
    return {
      etpNuevo: Math.round(etpActual + lim), etpAnterior: etpActual, cambioSegKm: lim,
      limitado: true, conflicto: true,
      razon: `Este resultado difiere ${Math.round(magnitud)} s/km de tu estimación actual. ` +
             "Una única observación no invalida un modelo bien establecido: el cambio se limita " +
             `a ${CONFLICTO_LIMITE_SEG_KM} s/km y se reduce la confianza hasta obtener una segunda evidencia independiente.`,
    };
  }

  // Clases A y B: actualización libre (dentro del rango no conflictivo).
  if (limiteClase === Infinity) {
    return {
      etpNuevo: Math.round(etpSugerido), etpAnterior: etpActual, cambioSegKm: Math.round(delta),
      limitado: false, conflicto: false,
      razon: clase === "A"
        ? "Una carrera representa un esfuerzo máximo: actualiza tu capacidad sin restricciones."
        : "Un test válido actualiza tu capacidad sin restricciones.",
    };
  }

  // Clase C: limitado a ±2 s/km, ESCALADO por el Evidence Score.
  // Un tempo de poca evidencia (corto o con deriva) mueve el ETP menos que uno
  // sólido. Resuelve el Hallazgo 1: medio tempo ya no pesa como uno completo.
  const factor = factorAjustePorEvidencia(evidenceScore);
  const limiteEfectivo = limiteClase * factor;
  const aplicado = Math.sign(delta) * Math.min(magnitud, limiteEfectivo);
  return {
    etpNuevo: Math.round(etpActual + aplicado), etpAnterior: etpActual,
    cambioSegKm: Math.round(aplicado),
    limitado: magnitud > limiteClase, conflicto: false,
    razon: magnitud > limiteEfectivo
      ? `Un entrenamiento añade evidencia parcial: el ajuste se limita a ${Math.round(limiteEfectivo * 10) / 10} s/km ` +
        `(Evidence Score ${evidenceScore}/100). En fisiología el umbral rara vez cambia de golpe.`
      : "Tu ETP se ajusta con la evidencia de este entrenamiento.",
  };
}