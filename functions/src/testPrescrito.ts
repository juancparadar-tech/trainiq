/**
 * Threshold — Test Prescrito
 * ============================================================================
 * QUÉ ES
 * ----------------------------------------------------------------------------
 * Cuando la evidencia sobre la capacidad del atleta se degrada, el motor no se
 * limita a bajar la confianza: PIDE INFORMACIÓN. Prescribe un test.
 *
 *   «Cuando la incertidumbre aumenta, el sistema debe buscar información, no
 *    simplemente reducir la intensidad. El test no es un castigo; es una acción
 *    para reducir incertidumbre.»  — el fisiólogo
 *
 * Eso cierra el círculo del motor:
 *   confianza baja -> el motor agenda un test -> el atleta lo corre
 *   -> evidencia fresca de alta intensidad -> confianza sube -> el ETP se corrige
 *   -> los ritmos mejoran
 *
 * ----------------------------------------------------------------------------
 * CUÁNDO SE AGENDA (las tres condiciones son necesarias)
 * ----------------------------------------------------------------------------
 *   Evidence Confidence < 40%   -> el modelo necesita información
 *   AND Readiness >= 70         -> el atleta PUEDE expresar su capacidad
 *   AND sin carrera/test válido en 42 días  -> evita pedir un test innecesario
 *
 * Si el Readiness es menor a 70, el motor APLAZA el test y mantiene el plan
 * hasta que exista una ventana fisiológicamente adecuada. Un test con fatiga
 * mide fatiga, no capacidad.
 *
 * ----------------------------------------------------------------------------
 * QUÉ TEST (prioridad del fisiólogo)
 * ----------------------------------------------------------------------------
 *   Nivel 1 — Carrera oficial (5K/10K) en los próximos 14 días: NO prescribir.
 *             La carrera es mejor evidencia. [PENDIENTE: requiere Fase P, el
 *             motor todavía no sabe si el atleta tiene una carrera programada]
 *   Nivel 2 — Test de 30 minutos. La opción preferida: estima muy bien el ETP,
 *             genera datos de FC, permite evaluar deriva cardíaca, reproducible.
 *   Nivel 3 — 20 minutos. Solo si el atleta es principiante o tiene poco tiempo.
 *
 * DESCARTADOS: Cooper y la milla. Excelentes para VO₂ y velocidad, peores para
 * estimar la capacidad sostenible.
 *
 * ----------------------------------------------------------------------------
 * CADA CUÁNTO
 * ----------------------------------------------------------------------------
 * Por evidencia, no por calendario. Nunca antes de 28 días desde el último test
 * válido. En la práctica, la mayoría hará un test cada 6-10 semanas, lo que
 * coincide con los ciclos clásicos de entrenamiento.
 */

import { Sesion } from "./sesiones";
import { paceDeZona } from "./lib/ritmoZona";

// ============================================================================
// CONSTANTES (auditables por el fisiólogo)
// ============================================================================

/** Por debajo de esta confianza, el modelo necesita información nueva. */
export const CONFIANZA_PARA_TEST = 0.40;

/** El atleta debe poder expresar su capacidad. Un test con fatiga mide fatiga. */
export const READINESS_MIN_TEST = 70;

/** Días sin carrera/test válido antes de considerar que hace falta uno. */
export const DIAS_SIN_EVIDENCIA = 42;

/** Mínimo entre tests. Por evidencia, no por calendario. */
export const DIAS_MIN_ENTRE_TESTS = 28;

/** Duración del test preferido (minutos). */
export const TEST_DURACION_MIN = 30;
/** Alternativa para principiantes o poco tiempo. */
export const TEST_CORTO_MIN = 20;

/**
 * CTL mínimo para hacer un test con seguridad. Es un FILTRO DE SEGURIDAD, no un
 * criterio de duración: el CTL mide adaptación reciente, no experiencia.
 */
export const CTL_MIN_SEGURIDAD = 15;

/**
 * EXPERIENCIA DEL ATLETA — decide la duración del test.
 *
 * CORRECCIÓN DEL FISIÓLOGO: usar el CTL para esto era un error.
 *
 *   «CTL mide adaptación reciente, no experiencia deportiva. Puede haber un
 *    maratonista con 10 años de experiencia y CTL 18 tras una lesión, o un
 *    principiante con CTL 18 tras ocho semanas entrenando. Fisiológicamente son
 *    atletas muy distintos.»
 *
 * Como no preguntamos la experiencia, se infiere del historial:
 *   - ¿Alguna carrera de >= 10 km?
 *   - ¿Algún esfuerzo continuo > 20 min?
 *   - ¿Más de 6 meses de actividades registradas?
 *
 * Si alguna es cierta, el atleta puede hacer el test de 30 min.
 */
export interface HistorialAtleta {
  /** ¿Hay alguna actividad de 10 km o más? */
  hayCarreraLarga: boolean;
  /** ¿Hay algún esfuerzo continuo de más de 20 min? */
  hayEsfuerzoSostenido: boolean;
  /** Meses de actividades registradas. */
  mesesDeHistorial: number;
}

export function tieneExperiencia(h: HistorialAtleta): boolean {
  return h.hayCarreraLarga || h.hayEsfuerzoSostenido || h.mesesDeHistorial >= 6;
}

// ============================================================================
// TIPOS
// ============================================================================

export type MotivoNoTest =
  | "confianza_suficiente"
  | "readiness_insuficiente"
  | "base_insuficiente"
  | "evidencia_reciente"
  | "test_demasiado_pronto";

export interface DecisionTest {
  /** ¿Debe agendarse un test? */
  agendar: boolean;
  /** Duración recomendada (min). Solo si agendar = true. */
  duracionMin: number;
  /** Por qué NO se agenda, si aplica. */
  motivoNo: MotivoNoTest | null;
  /** Explicación honesta para el atleta. */
  explicacion: string;
  /** CTL actual del atleta, para poder decirle cuánto le falta. */
  ctlActual?: number;
  /** CTL mínimo requerido (CTL_MIN_SEGURIDAD). */
  ctlRequerido?: number;
  /** Confianza proyectada si ejecuta el test bien. */
  confianzaProyectada: number;
}

export interface ContextoDecision {
  evidenceConfidence: number;
  readiness: number;
  /** Solo filtro de seguridad. NO decide la duración del test. */
  ctl: number;
  /** Decide la duración: 30 min si tiene experiencia, 20 si no. */
  historial: HistorialAtleta;
  /** Días desde la última carrera o test válido. null = nunca hubo. */
  diasSinEvidenciaAlta: number | null;
  /** Días desde el último test prescrito. null = nunca hizo uno. */
  diasDesdeUltimoTest: number | null;
  /**
   * ¿incertidumbre.ts detectó posible INFRAESTIMACIÓN del ETP?
   * Punto 4 de la regla del coach: con sesgo direccional detectado, el motor
   * "incrementa la prioridad de obtener evidencia nueva". No cambia los
   * guardrails de seguridad — cambia qué bloquea y cómo se comunica.
   */
  sesgoInfraestimacion?: boolean;
}

// ============================================================================
// LA DECISIÓN
// ============================================================================

/**
 * Proyección de confianza tras un test bien ejecutado.
 *
 * De dónde sale: un test reciente y a alta intensidad lleva la Recencia a 1.00
 * y el Factor FC a 1.00. Con Qbase ~0.95 y S ~0.95, la confianza quedaría en
 * torno a 0.85.
 *
 * NOTA: es una estimación nuestra, derivada de la fórmula C = R × Q × S. No la
 * validó el fisiólogo. Se muestra como "≈85%", no como promesa.
 */
export const CONFIANZA_PROYECTADA_TEST = 0.85;

export function decidirTest(ctx: ContextoDecision): DecisionTest {
  // La duración depende de la EXPERIENCIA, no del CTL.
  const duracion = tieneExperiencia(ctx.historial) ? TEST_DURACION_MIN : TEST_CORTO_MIN;

  // 1. ¿La confianza es suficiente? Entonces no hace falta test.
  // BUG CORREGIDO (ago 2026, a petición del atleta): esta compuerta cortaba
  // el flujo ANTES de que el chequeo 2 pudiera mirar sesgoInfraestimacion --
  // el guard de "!ctx.sesgoInfraestimacion" del chequeo 2 nunca se alcanzaba
  // si la confianza compuesta ya estaba >= 40%. Pero confianza compuesta alta
  // no dice nada sobre la DIRECCIÓN del error: un atleta puede tener 44% de
  // confianza y, al mismo tiempo, dos banderas activas ("sin_esfuerzo_largo" +
  // "divergencia_externa" hacia infraestimación) diciendo que ese 44% está
  // sesgado hacia abajo. La confianza compuesta mide cuánta evidencia hay, no
  // si esa evidencia apunta al valor correcto. Con sesgo detectado, el motor
  // no debe darse por satisfecho con "hay evidencia" -- necesita evidencia que
  // corrija la dirección, que es justo lo que un test da.
  if (ctx.evidenceConfidence >= CONFIANZA_PARA_TEST && !ctx.sesgoInfraestimacion) {
    return {
      agendar: false, duracionMin: duracion, motivoNo: "confianza_suficiente",
      explicacion: "Tu ritmo umbral está bien respaldado por la evidencia disponible. No necesitas un test.",
      confianzaProyectada: ctx.evidenceConfidence,
    };
  }

  // 2. ¿Hay evidencia reciente de alta intensidad? Entonces tampoco.
  // Con sesgo de infraestimación detectado, la "evidencia reciente" es
  // precisamente la que produce el sesgo (esfuerzos submáximos). No debe
  // bloquear la recalibración: no informa sobre el umbral real.
  if (!ctx.sesgoInfraestimacion &&
      ctx.diasSinEvidenciaAlta !== null && ctx.diasSinEvidenciaAlta < DIAS_SIN_EVIDENCIA) {
    return {
      agendar: false, duracionMin: duracion, motivoNo: "evidencia_reciente",
      explicacion: `Corriste un esfuerzo de alta intensidad hace ${ctx.diasSinEvidenciaAlta} días. ` +
        "El motor prefiere usar esa evidencia antes que pedirte un test nuevo.",
      confianzaProyectada: ctx.evidenceConfidence,
    };
  }

  // 3. ¿Hizo un test hace poco? Los tests no se repiten cada semana.
  if (ctx.diasDesdeUltimoTest !== null && ctx.diasDesdeUltimoTest < DIAS_MIN_ENTRE_TESTS) {
    const faltan = DIAS_MIN_ENTRE_TESTS - ctx.diasDesdeUltimoTest;
    return {
      agendar: false, duracionMin: duracion, motivoNo: "test_demasiado_pronto",
      explicacion: `Hiciste un test hace ${ctx.diasDesdeUltimoTest} días. ` +
        `El umbral no cambia tan rápido: el motor esperará ${faltan} día${faltan === 1 ? "" : "s"} más.`,
      confianzaProyectada: ctx.evidenceConfidence,
    };
  }

  // 4. SEGURIDAD: base aeróbica mínima para un esfuerzo máximo.
  if (ctx.ctl < CTL_MIN_SEGURIDAD) {
    const falta = Math.round((CTL_MIN_SEGURIDAD - ctx.ctl) * 10) / 10;
    return {
      agendar: false, duracionMin: duracion, motivoNo: "base_insuficiente",
      ctlActual: Math.round(ctx.ctl * 10) / 10,
      ctlRequerido: CTL_MIN_SEGURIDAD,
      explicacion: falta <= 1
        ? `Estas a ${falta} puntos de base de poder hacer el test con seguridad. ` +
          `Sigue con tu plan esta semana y lo desbloquearas en pocos dias.`
        : `Tu base aerobica todavia es baja para un esfuerzo maximo de 30 minutos: ` +
          `el resultado no seria representativo. Construye volumen unas semanas y quedara disponible.`,
      confianzaProyectada: 0.85,
    };
  }

  // 5. ¿Puede el atleta expresar su capacidad hoy?
  if (ctx.readiness < READINESS_MIN_TEST) {
    return {
      agendar: false, duracionMin: duracion, motivoNo: "readiness_insuficiente",
      explicacion: `Tu ritmo umbral necesita recalibrarse, pero hoy tu disponibilidad es ${ctx.readiness}/100. ` +
        "Un test con fatiga mediría tu fatiga, no tu capacidad. El motor esperará a que estés más fresco.",
      confianzaProyectada: ctx.evidenceConfidence,
    };
  }

  // Las tres condiciones se cumplen: agendar.
  return {
    agendar: true, duracionMin: duracion, motivoNo: null,
    explicacion: ctx.sesgoInfraestimacion
      ? "Tu ritmo umbral probablemente esté subestimado: la evidencia disponible viene de " +
        "esfuerzos suaves, y eso hace que tus entrenamientos de calidad queden por debajo del " +
        `estímulo que necesitas. Un test de ${duracion} minutos lo resolvería.`
      : "Podemos afinar tu ritmo para que tus entrenos sean aún más precisos. " +
        `Un test de ${duracion} minutos daría al motor evidencia fresca y de alta intensidad.`,
    confianzaProyectada: CONFIANZA_PROYECTADA_TEST,
  };
}

// ============================================================================
// CONSTRUIR LA SESIÓN DE TEST
// ============================================================================

/**
 * Estructura del test de 30 minutos.
 *
 * El protocolo: tras calentar bien, correr 30 min al MÁXIMO ESFUERZO SOSTENIBLE
 * — el ritmo más rápido que se pueda mantener los 30 min completos, sin morir en
 * el intento ni sobrarle al final.
 *
 * El motor extraerá de ahí el mejor esfuerzo de cada duración y ajustará la
 * Critical Speed. Como es clase B (Calibration Evidence), puede actualizar el
 * ETP sin restricciones — siempre que pase el control de calidad.
 */
export function bloquesDelTest(durMin: number, etpSegKm: number | null): unknown[] {
  const cal = 15, enf = 10;
  // Sin objetivo de ritmo: el punto del test es que el atleta dé su máximo,
  // no que siga un ritmo prescrito. Si le damos un ritmo, sesgamos el resultado.
  // Z1/Z2 vienen de RITMO_ZONA (lib/ritmoZona.ts), ÚNICA fuente de verdad --
  // BUG CORREGIDO (ago 2026): este archivo tenía 1.27/1.18 copiados a mano,
  // una quinta copia del mismo bug histórico que ya rompió zonas en cuatro
  // sitios (ver el comentario en ritmoZona.ts). Como este archivo nunca se
  // tocó en esa corrección, seguía sincronizado por casualidad, no por
  // garantía -- el próximo ajuste de Z1/Z2 lo habría dejado desincronizado
  // en silencio.
  const bloques: any[] = [
    { reps: 1, pasos: [{ tipo: "calentamiento", durMin: cal,
        paceMinSegKm: etpSegKm ? paceDeZona(etpSegKm, 1) : undefined,
        paceMaxSegKm: etpSegKm ? paceDeZona(etpSegKm, 2) : undefined }] },
    { reps: 1, pasos: [{ tipo: "trabajo", durMin }] },   // sin ritmo objetivo: máximo esfuerzo
    { reps: 1, pasos: [{ tipo: "enfriamiento", durMin: enf,
        paceMinSegKm: etpSegKm ? paceDeZona(etpSegKm, 2) : undefined,
        paceMaxSegKm: etpSegKm ? paceDeZona(etpSegKm, 1) : undefined }] },
  ];
  return bloques;
}

export interface PrescripcionTest {
  familia: string;
  titulo: string;
  duracionMin: number;
  zona: string;
  estructura: { calentamiento: string; ejecucion: string; enfriamiento: string };
  bloques: unknown[];
  tssEstimado: number;
}

export function construirTest(durMin: number, etpSegKm: number | null): PrescripcionTest {
  const total = 15 + durMin + 10;
  return {
    familia: "test",
    titulo: `Threshold - Test de ${durMin} min`,
    duracionMin: total,
    zona: "Máximo sostenible",
    estructura: {
      calentamiento: "15 min progresivos, terminando con 3-4 rectas de 20 s a ritmo rápido",
      ejecucion: `${durMin} min al máximo esfuerzo que puedas SOSTENER los ${durMin} minutos completos. ` +
        "No salgas demasiado rápido: si el último tercio te obliga a bajar mucho el ritmo, el test pierde valor. " +
        "Busca terreno llano y sin interrupciones.",
      enfriamiento: "10 min muy suaves",
    },
    bloques: bloquesDelTest(durMin, etpSegKm),
    tssEstimado: Math.round(total * 1.6),
  };
}

// ============================================================================
// SUSTITUCIÓN EN EL PLAN
// ============================================================================

/** Familias que cuentan como "entreno de calidad" y pueden ser sustituidas. */
const FAMILIAS_CALIDAD = ["tempo", "intervalos", "cuestas"];

/**
 * Encuentra la sesión que debe convertirse en test.
 *
 * REGLA DEL FISIÓLOGO: el test SUSTITUYE al primer entreno de calidad de la
 * semana siguiente. Nunca se añade — no debe aumentar la carga semanal. La
 * tirada larga no se toca.
 *
 * Devuelve la fecha de la sesión a sustituir, o null si no hay ninguna
 * candidata en la ventana.
 */
export function sesionASustituir(
  sesiones: Sesion[],
  hoy: string,
): string | null {
  // La semana siguiente: desde mañana hasta 14 días adelante. No hoy: el atleta
  // ya tiene planificado su día.
  const inicio = new Date(hoy + "T12:00:00Z");
  inicio.setUTCDate(inicio.getUTCDate() + 1);
  const desde = inicio.toISOString().slice(0, 10);
  const fin = new Date(inicio.getTime() + 13 * 86400000).toISOString().slice(0, 10);

  const candidatas = sesiones
    .filter((s) => s.fecha >= desde && s.fecha <= fin)
    .filter((s) => s.estado === "pendiente")
    .filter((s) => FAMILIAS_CALIDAD.includes(s.prescripcion.familia))
    .sort((a, b) => a.fecha.localeCompare(b.fecha));

  return candidatas.length > 0 ? candidatas[0].fecha : null;
}

// ============================================================================
// VALIDEZ DEL TEST EJECUTADO
// ============================================================================

/**
 * ¿El test ejecutado es válido como Calibration Evidence (clase B)?
 *
 * Control de calidad del fisiólogo:
 *   - Readiness >= 70 el día del test
 *   - Sin pausas relevantes
 *   - GPS válido
 *   - FC coherente
 *   - RPE >= 8/10 (o indicador equivalente)
 *   - Sin anomalías
 *
 * SOBRE EL RPE: no lo capturamos. Usamos FC >= 90% de FCmáx como proxy — es
 * objetivo, ya lo tenemos, y mide lo mismo que busca el criterio: que el
 * esfuerzo fue real. Si en el futuro hay RPE disponible (Intervals.icu tiene
 * wellness), se suma como refuerzo.
 */
export const FC_MIN_TEST_VALIDO = 0.90;   // 90% de FCmáx, proxy del RPE >= 8
export const PAUSAS_MAX_TEST = 0.03;      // 3% del tiempo parado

export interface ValidezTest {
  valido: boolean;
  fallos: string[];
  /** Si no es válido, se degrada a clase C (Threshold Evidence). */
  claseFinal: "B" | "C";
}

export function validarTest(
  fcFraccionMax: number | null,
  fraccionParado: number,
  gpsPobre: boolean,
  readinessDelDia: number | null,
): ValidezTest {
  const fallos: string[] = [];

  if (fcFraccionMax === null) {
    fallos.push("no hay datos de frecuencia cardíaca para verificar la intensidad");
  } else if (fcFraccionMax < FC_MIN_TEST_VALIDO) {
    fallos.push(`la intensidad fue insuficiente (${Math.round(fcFraccionMax * 100)}% de tu FC máxima, se requiere 90%)`);
  }
  if (fraccionParado > PAUSAS_MAX_TEST) {
    fallos.push(`hubo pausas durante el esfuerzo (${(fraccionParado * 100).toFixed(1)}% del tiempo)`);
  }
  if (gpsPobre) {
    fallos.push("la señal de GPS no fue fiable");
  }
  if (readinessDelDia !== null && readinessDelDia < READINESS_MIN_TEST) {
    fallos.push(`tu disponibilidad ese día era ${readinessDelDia}/100 (se requiere 70)`);
  }

  return {
    valido: fallos.length === 0,
    fallos,
    claseFinal: fallos.length === 0 ? "B" : "C",
  };
}