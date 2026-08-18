/**
 * Threshold — Evidence Score (scores continuos)
 * ============================================================================
 * FILOSOFÍA (del fisiólogo, adoptada para todo Threshold):
 *
 *   "La fisiología define la ESTRUCTURA del modelo.
 *    Los datos reales calibran los PARÁMETROS."
 *
 * La ciencia dice qué variables importan (deriva, duración, estabilidad,
 * ejecución). Los datos de los atletas dirán qué curva concreta convierte una
 * deriva del 6% en un Stability Score. Por eso las curvas NO están escritas a
 * mano en la lógica: son TABLAS INTERPOLABLES. El día que tengamos 500.000
 * entrenamientos y descubramos que 5% debe dar 80 y no 76, se cambia la tabla,
 * no el algoritmo.
 *
 * ----------------------------------------------------------------------------
 * POR QUÉ SCORES CONTINUOS Y NO CORTES DUROS
 * ----------------------------------------------------------------------------
 * La fisiología es continua. Una deriva de 4.9% es excelente; una de 5.1% no
 * deja de serlo. Un corte en "deriva < 5%" trata esos dos casos como opuestos,
 * lo cual es falso. Las curvas capturan que pasar de 1% a 2% casi no importa,
 * pero pasar de 6% a 8% importa muchísimo.
 *
 * ----------------------------------------------------------------------------
 * EVIDENCE SCORE
 * ----------------------------------------------------------------------------
 *   Evidence = 0.35·Duration + 0.45·Stability + 0.20·Execution
 *
 * Pesos dados por el fisiólogo. La estabilidad (deriva cardíaca) pesa más que
 * nada, porque es la señal más informativa sobre si el ritmo es sostenible.
 *
 * NOTA: Evidence Quality (cuánto informa) y Execution Quality (qué tan bien se
 * ejecutó) son cosas DISTINTAS. Un atleta puede ejecutar perfecto una sesión
 * que aporta poca evidencia, y al revés. Se calculan por separado.
 */

// ============================================================================
// TABLAS PARAMETRIZABLES (calibrables con datos; hoy, las del fisiólogo)
// ----------------------------------------------------------------------------
// Formato: [x, score]. El motor interpola linealmente entre puntos.
// ============================================================================

export type Curva = Array<[number, number]>;

/** Stability Score a partir de la deriva cardíaca (%). No lineal a propósito. */
export const CURVA_STABILITY: Curva = [
  [0, 100], [1, 97], [2, 94], [3, 90], [4, 84], [5, 76],
  [6, 66], [7, 54], [8, 42], [9, 30], [10, 20],
];

/** Duration Score a partir del % de cumplimiento de la duración prescrita. */
export const CURVA_DURATION: Curva = [
  [40, 20], [50, 35], [60, 50], [70, 65], [80, 80], [90, 92], [100, 100],
];

/** Execution Score a partir del error absoluto de ritmo respecto al objetivo (s/km). */
export const CURVA_EXECUTION: Curva = [
  [0, 100], [2, 95], [4, 88], [6, 78], [8, 65], [10, 50], [15, 20],
];

/**
 * Estabilidad del ritmo (CV) -> score continuo.
 *
 * SUSTITUYE al corte binario "CV < 4% o no es tempo", que el fisiólogo abandonó
 * al ver datos reales:
 *
 *   «4% es demasiado estricto para entrenamiento en calle. Ese valor tiene
 *    sentido en pista, laboratorio, cinta o recorridos muy controlados. No para
 *    semáforos, cambios de pendiente, curvas, tráfico, GPS.»
 *
 * Nuestro atleta (Bogotá, 2.600 m, calle) no baja del 8% ni en su mejor carrera.
 * Con el corte duro, NINGÚN entrenamiento suyo contaría jamás como evidencia:
 * el motor solo aprendería de tests y carreras. Con la curva, un tempo con CV 8%
 * sigue aportando evidencia — simplemente aporta menos que uno de pista al 2%.
 *
 * LIMITACIÓN CONOCIDA (del fisiólogo): el ritmo es muy sensible al terreno. Un
 * atleta en una avenida con semáforos puede mostrar CV alto sin que el estímulo
 * metabólico cambie. A medio plazo, lo correcto sería usar variabilidad de
 * POTENCIA (Stryd, Garmin Running Power) o combinar ritmo suavizado + pendiente
 * + FC. El CV del ritmo es la mejor aproximación disponible hoy, no la ideal.
 */
export const CURVA_CV_RITMO: Curva = [
  [2, 100], [4, 92], [6, 78], [8, 66], [10, 50], [15, 20],
];

/**
 * Qbase (calidad de la evidencia) a partir del CV. DELIBERADAMENTE MÁS TOLERANTE
 * que la curva de Execution.
 *
 * Miden cosas distintas (distinción del fisiólogo):
 *   Execution Score -> "¿qué tan bien EJECUTÓ el atleta?"  Afecta al Evidence
 *                      Score, que mueve el ETP. Debe ser exigente.
 *   Qbase           -> "¿qué tan CONFIABLE es esta observación?" Afecta a la
 *                      Confidence. Una observación imperfecta sigue aportando
 *                      información, así que penaliza más despacio.
 *
 * Con CV 8%: Execution da 66, Qbase da 78. El dato vale menos, pero vale.
 */
export const CURVA_QBASE_CV: Curva = [
  [2, 100], [4, 96], [6, 88], [8, 78], [10, 65], [15, 40],
];

const _CURVA_CV_VIEJA: Curva = [
  [3, 100], [4, 95], [5, 90], [6, 82], [7, 74], [8, 66], [10, 50], [15, 20],
];

/** Pesos del Evidence Score (del fisiólogo). */
export const PESO_DURATION = 0.35;
export const PESO_STABILITY = 0.45;
export const PESO_EXECUTION = 0.20;

// ============================================================================
// INTERPOLACIÓN
// ============================================================================

/**
 * Interpola linealmente sobre una curva [x, score].
 * Fuera de rango, se satura al extremo (no extrapola: evita scores absurdos).
 */
export function interpolar(curva: Curva, x: number): number {
  if (curva.length === 0) return 0;
  if (x <= curva[0][0]) return curva[0][1];
  const ult = curva[curva.length - 1];
  if (x >= ult[0]) return ult[1];

  for (let i = 1; i < curva.length; i++) {
    const [x1, y1] = curva[i];
    if (x <= x1) {
      const [x0, y0] = curva[i - 1];
      const t = (x - x0) / (x1 - x0);
      return Math.round((y0 + t * (y1 - y0)) * 10) / 10;
    }
  }
  return ult[1];
}

// ============================================================================
// SCORES INDIVIDUALES
// ============================================================================

/** Stability Score: qué tan sostenible fue el ritmo (deriva cardíaca). */
export function stabilityScore(derivaFraccion: number | null): number | null {
  if (derivaFraccion === null) return null;
  return interpolar(CURVA_STABILITY, Math.max(0, derivaFraccion * 100));
}

/** Duration Score: cuánto del estímulo prescrito se completó. */
export function durationScore(cumplimientoFraccion: number): number {
  return interpolar(CURVA_DURATION, cumplimientoFraccion * 100);
}

/** Execution Score: qué tan cerca del ritmo objetivo se ejecutó. */
export function executionScore(errorSegKm: number | null): number | null {
  if (errorSegKm === null) return null;
  return interpolar(CURVA_EXECUTION, Math.abs(errorSegKm));
}

/**
 * Score de estabilidad del ritmo (0-100) a partir del CV.
 * Reemplaza al corte binario CV<4%. Un CV alto no descalifica el esfuerzo:
 * reduce cuánta evidencia aporta.
 */
/** Qbase desde el CV: más tolerante que cvScore. Devuelve 0-1 (no 0-100). */
export function qbaseCV(cvFraccion: number | null): number | null {
  if (cvFraccion === null) return null;
  return interpolar(CURVA_QBASE_CV, Math.max(0, cvFraccion * 100)) / 100;
}

export function cvScore(cvFraccion: number | null): number | null {
  if (cvFraccion === null) return null;
  return interpolar(CURVA_CV_RITMO, Math.max(0, cvFraccion * 100));
}

// ============================================================================
// EVIDENCE SCORE
// ============================================================================

export interface DesgloseEvidencia {
  /** Evidence Score global (0-100): cuánta evidencia aporta esta sesión. */
  evidenceScore: number;
  duration: number | null;
  /** Estabilidad combinada: 70% deriva cardíaca + 30% CV del ritmo. */
  stability: number | null;
  /** Componentes de la estabilidad, por separado (auditoría). */
  stabilityDeriva: number | null;
  stabilityCV: number | null;
  execution: number | null;

  /**
   * Execution Quality (0-100): qué tan bien se ejecutó, independientemente de
   * cuánta evidencia aporte. Combina duración y adherencia al ritmo, SIN la
   * estabilidad (un atleta puede ejecutar perfecto algo que informa poco).
   */
  executionQuality: number | null;
}

/**
 * Calcula el Evidence Score y la Execution Quality por separado.
 *
 * `cumplimiento`  = duración ejecutada / prescrita (0-1)
 * `derivaFraccion`= deriva cardíaca (0.05 = 5%), o null si no se pudo medir
 * `errorRitmo`    = |ritmo real − ritmo objetivo| en s/km, o null
 *
 * Cuando falta un componente (p.ej. sin FC para la deriva), el peso se
 * redistribuye entre los disponibles: el score no se hunde por un dato ausente.
 */
export function calcularEvidenceScore(
  cumplimiento: number,
  derivaFraccion: number | null,
  errorRitmo: number | null,
  cvFraccion: number | null = null,
): DesgloseEvidencia {
  const dur = durationScore(cumplimiento);
  const exec = executionScore(errorRitmo);

  // ESTABILIDAD = qué tan sostenible fue el esfuerzo. Dos señales:
  //   - deriva cardíaca: ¿el cuerpo aguantó ese ritmo?  (la más informativa)
  //   - CV del ritmo: ¿el esfuerzo fue constante?
  // Se combinan 70/30: la deriva pesa más porque habla del estado fisiológico,
  // mientras que el CV es muy sensible al terreno (semáforos, cuestas) y puede
  // ser alto sin que el estímulo metabólico cambie.
  const stabDeriva = stabilityScore(derivaFraccion);
  const stabCV = cvScore(cvFraccion);
  let stab: number | null = null;
  if (stabDeriva !== null && stabCV !== null) stab = stabDeriva * 0.7 + stabCV * 0.3;
  else if (stabDeriva !== null) stab = stabDeriva;
  else if (stabCV !== null) stab = stabCV;

  // Evidence Score con pesos renormalizados si falta algún componente.
  let suma = 0, peso = 0;
  suma += dur * PESO_DURATION; peso += PESO_DURATION;
  if (stab !== null) { suma += stab * PESO_STABILITY; peso += PESO_STABILITY; }
  if (exec !== null) { suma += exec * PESO_EXECUTION; peso += PESO_EXECUTION; }
  const evidence = peso > 0 ? suma / peso : 0;

  // Execution Quality: duración + ejecución, SIN estabilidad.
  // Mide "¿hizo lo que se le pidió?", no "¿cuánto informa?".
  let sumaEQ = 0, pesoEQ = 0;
  sumaEQ += dur * 0.6; pesoEQ += 0.6;
  if (exec !== null) { sumaEQ += exec * 0.4; pesoEQ += 0.4; }
  const executionQuality = pesoEQ > 0 ? sumaEQ / pesoEQ : null;

  return {
    evidenceScore: Math.round(evidence),
    duration: dur !== null ? Math.round(dur) : null,
    stability: stab !== null ? Math.round(stab) : null,
    stabilityDeriva: stabDeriva !== null ? Math.round(stabDeriva) : null,
    stabilityCV: stabCV !== null ? Math.round(stabCV) : null,
    execution: exec !== null ? Math.round(exec) : null,
    executionQuality: executionQuality !== null ? Math.round(executionQuality) : null,
  };
}

// ============================================================================
// EVIDENCE SCORE -> CUÁNTO PESA EN EL AJUSTE DEL ETP
// ============================================================================

/**
 * El Evidence Score modula cuánto puede mover el ETP una sesión de clase C.
 *
 * Antes, un tempo de 13 min movía el ETP igual que uno de 26 (Hallazgo 1). Ahora
 * el ajuste se escala por el Evidence Score: poca evidencia, poco movimiento.
 *
 *   factor = evidenceScore / 100
 *   ajusteReal = ajusteMaximoClase × factor
 *
 * Así, un tempo con Evidence Score 45 (corto o con deriva) mueve el ETP menos
 * que uno con score 90. El estímulo débil no reescribe la capacidad.
 */
export function factorAjustePorEvidencia(evidenceScore: number): number {
  return Math.max(0, Math.min(1, evidenceScore / 100));
}