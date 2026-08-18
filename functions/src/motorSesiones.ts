/**
 * Threshold — Motor de Sesiones (Fase T)
 * ============================================================================
 * Las tres operaciones que dan vida a la línea de tiempo:
 *
 *   1. generarSesionesFuturas()  — mantiene la ventana rodante de 4 semanas.
 *                                   Nunca toca el pasado.
 *   2. emparejarConStrava()      — marca ejecutadas y saltadas.
 *   3. analizarSesion()          — la lectura del motor: qué pasó, qué hacer.
 *
 * El motor deja de ser un generador y pasa a ser un coach: no solo compara,
 * sino que explica y decide.
 */

import {
  Sesion, PrescripcionSesion, EjecucionSesion, AnalisisSesion, PlanRodante,
  EstadoSesion, GradoCumplimiento, AccionMotor,
  fechaDeSesion, estaCongelada, debeMarcarseSaltada, posicionEnCiclo,
  diasEntre, isoDay, mondayOf, TOLERANCIA_MATCH_DIAS, VENTANA_SEMANAS,
} from "./sesiones";
import { clasificar, aplicarAjusteETP, Clasificacion, AjusteETP, NOMBRE_CLASE } from "./evidencia";
import { validarTest, ValidezTest } from "./testPrescrito";
import { HrVelStream } from "./strava/client";

// ============================================================================
// 1. GENERACIÓN DE SESIONES FUTURAS
// ============================================================================

/** Una semana generada por el planner (SemanaPlan), reducida a lo que necesitamos. */
export interface SemanaGenerada {
  semanaIdx: number;
  dias: Array<{
    dia: string;
    familia: string;
    titulo: string;
    duracionMin: number;
    zona: string;
    estructura: { calentamiento?: string; ejecucion?: string; enfriamiento?: string };
    bloques?: unknown[];
    tssEstimado: number;
    guiaRitmo?: unknown;   // Fase 3: guia de ritmo (ritmo como prediccion)
  }>;
}

export interface ContextoMotor {
  etpSegPorKm: number | null;
  readiness: number | null;
  evidenceConfidence: number;
}

/**
 * Convierte las semanas del planner en sesiones individuales.
 *
 * REGLA DE ORO: una sesión con fecha anterior a hoy NUNCA se sobrescribe.
 * Su historia es inmutable, aunque el ETP o el readiness cambien después.
 * Por eso `existentes` se consulta antes de escribir nada.
 */
export function construirSesiones(
  semanas: SemanaGenerada[],
  inicioPlan: string,
  semanaIdxBase: number,
  hoy: string,
  ctx: ContextoMotor,
  existentes: Map<string, Sesion>,
): { nuevas: Sesion[]; omitidasPorCongelacion: string[] } {
  const nuevas: Sesion[] = [];
  const omitidas: string[] = [];
  const ahora = Date.now();

  for (const sem of semanas) {
    const semanaGlobal = semanaIdxBase + sem.semanaIdx;
    const pos = posicionEnCiclo(semanaGlobal);

    for (const d of sem.dias) {
      const fecha = fechaDeSesion(inicioPlan, semanaGlobal, d.dia);

      // El pasado no se toca.
      if (estaCongelada(fecha, hoy)) {
        if (existentes.has(fecha)) omitidas.push(fecha);
        continue;
      }

      const prev = existentes.get(fecha);
      // Si ya se ejecutó (aunque sea "hoy"), tampoco se sobrescribe.
      // No se sobrescribe: ni lo ya ejecutado, ni lo que puso un coach externo.
      // (Las sesiones del coach son la fuente de verdad de su plan; el motor no las toca.)
      if (prev && (prev.estado === "ejecutada" || prev.origen === "coach_externo")) {
        omitidas.push(fecha); continue;
      }

      const esDescanso = d.familia === "descanso";
      // NORMALIZAR: Firestore RECHAZA `undefined` (a diferencia de null).
      // El planner no genera `bloques` en los días de descanso, ni siempre las
      // tres partes de la estructura. Sin esto, la escritura falla con:
      //   "Cannot use undefined as a Firestore value (found in prescripcion.bloques)"
      const prescripcion: PrescripcionSesion = {
        familia: d.familia,
        titulo: d.titulo,
        duracionMin: d.duracionMin ?? 0,
        zona: d.zona ?? "-",
        estructura: {
          calentamiento: d.estructura?.calentamiento ?? null,
          ejecucion: d.estructura?.ejecucion ?? null,
          enfriamiento: d.estructura?.enfriamiento ?? null,
        },
        bloques: d.bloques ?? null,
        tssEstimado: d.tssEstimado ?? 0,
        etpUsadoSegKm: ctx.etpSegPorKm ?? null,
        readinessUsado: ctx.readiness ?? null,
        evidenceConfidence: ctx.evidenceConfidence ?? 0,
        guiaRitmo: d.guiaRitmo ?? null,   // Fase 3: null si no hay (Firestore rechaza undefined)
      };

      nuevas.push({
        fecha,
        dia: d.dia,
        semanaIdx: semanaGlobal,
        cicloIdx: pos.cicloIdx,
        esDescarga: pos.esDescarga,
        esInicioMesociclo: pos.esInicioMesociclo,
        estado: esDescanso ? "descanso" : "pendiente",
        prescripcion,
        ejecucion: prev?.ejecucion ?? null,
        analisis: prev?.analisis ?? null,
        generadaEn: prev?.generadaEn ?? ahora,
        regeneradaEn: prev ? ahora : null,
      });
    }
  }

  return { nuevas, omitidasPorCongelacion: omitidas };
}

// ============================================================================
// 2. EMPAREJAMIENTO CON STRAVA
// ============================================================================

/** Una actividad de Strava, reducida a lo que el matching necesita. */
export interface ActividadStrava {
  id: string;
  fecha: string;            // YYYY-MM-DD (start_date_local)
  nombre: string;
  distanciaM: number;
  movingTimeS: number;
  fcMedia: number | null;
  fcMax: number | null;
  elevacionM: number | null;
  relativeEffort: number | null;
  sport: string;
}

/** Rango de duración plausible para dar una actividad por "esa sesión". */
export const MATCH_DUR_MIN_FRAC = 0.5;   // no menos de la mitad de lo prescrito
export const MATCH_DUR_MAX_FRAC = 2.0;   // no más del doble

/**
 * ¿Esta actividad puede ser razonablemente la ejecución de esta sesión?
 *
 * BUG QUE ESTO ARREGLA: el motor emparejó una tirada de 115 min / 17 km con un
 * tempo prescrito de 22 min, solo porque cayó dentro de la ventana de ±1 día y
 * no había otra candidata. El análisis resultante era absurdo ("hiciste más de
 * lo previsto") para un entreno que el atleta nunca hizo.
 *
 * REGLA: el mismo día se acepta casi cualquier cosa (el atleta pudo cambiar de
 * plan). Pero para aceptar una actividad de OTRO día, la duración debe ser
 * plausible: entre el 50% y el 200% de lo prescrito. Una tirada larga no es un
 * tempo, por mucho que caiga cerca en el calendario.
 */
function duracionPlausible(sesion: Sesion, a: ActividadStrava, mismoDia: boolean): boolean {
  if (mismoDia) return true;
  const planMin = sesion.prescripcion.duracionMin;
  if (!planMin || planMin <= 0) return true;
  const realMin = a.movingTimeS / 60;
  const ratio = realMin / planMin;
  return ratio >= MATCH_DUR_MIN_FRAC && ratio <= MATCH_DUR_MAX_FRAC;
}

/**
 * Empareja una sesión con la actividad de Strava que la ejecutó.
 *
 * REGLAS (decididas con el atleta):
 *   - Tolerancia de +1 día, SOLO HACIA ADELANTE: el tempo del martes cuenta
 *     si se corrió el miércoles (llegaste tarde, pero lo hiciste). Una
 *     actividad de un día ANTES de lo prescrito no reclama la sesión.
 *
 *     BUG QUE ESTO ARREGLA: una tirada larga prescrita para el lunes (78 min)
 *     se movió manualmente al lunes (antes estaba el domingo). El domingo el
 *     atleta salió a correr 42 min, una carrera corta sin relación con el
 *     plan — y el motor la tomó como "cumplimiento parcial" de la tirada
 *     larga del lunes, solo porque cayó un día antes y su duración (42 de
 *     78 min = 54%) pasaba el piso de plausibilidad. El atleta terminó
 *     viendo su tirada larga marcada "hecha" con una carrera que ni siquiera
 *     pretendía serlo, y encima el domingo movido apuntaba a otra semana.
 *     Hacia atrás nunca hay gracia: si corriste antes de que tocara, esa
 *     carrera se cuenta como sesión libre, no como la sesión de mañana.
 *   - Si hay varias candidatas, gana la de MAYOR DURACIÓN.
 *   - Una actividad ya usada por otra sesión no se reutiliza.
 *   - Las actividades sin sesión cuentan para el CTL, pero no marcan nada.
 *   - Para aceptar una actividad de otro día, su duración debe ser PLAUSIBLE
 *     (50%-200% de lo prescrito). Ver duracionPlausible().
 */
export function buscarEjecucion(
  sesion: Sesion,
  actividades: ActividadStrava[],
  yaUsadas: Set<string>,
): ActividadStrava | null {
  if (sesion.prescripcion.familia === "descanso") return null;

  const candidatas = actividades.filter((a) => {
    if (yaUsadas.has(a.id)) return false;
    if (!a.sport.toLowerCase().includes("run")) return false;
    if (a.movingTimeS < 300) return false;   // menos de 5 min: ruido
    const dd = diasEntre(sesion.fecha, a.fecha);   // a.fecha - sesion.fecha
    if (dd < 0 || dd > TOLERANCIA_MATCH_DIAS) return false;
    return duracionPlausible(sesion, a, dd === 0);
  });

  if (candidatas.length === 0) return null;

  // Prioridad: mismo día primero; luego, la de mayor duración.
  candidatas.sort((a, b) => {
    const da = diasEntre(sesion.fecha, a.fecha);
    const db = diasEntre(sesion.fecha, b.fecha);
    if (da !== db) return da - db;
    return b.movingTimeS - a.movingTimeS;
  });

  return candidatas[0];
}

/** Convierte una actividad de Strava en el registro de ejecución de la sesión. */
export function aEjecucion(a: ActividadStrava, tieneStreams: boolean): EjecucionSesion {
  const pace = a.distanciaM > 0 ? Math.round(a.movingTimeS / (a.distanciaM / 1000)) : 0;
  return {
    stravaId: a.id,
    fechaReal: a.fecha,
    distanciaM: Math.round(a.distanciaM),
    movingTimeS: a.movingTimeS,
    paceMedioSegKm: pace,
    fcMedia: a.fcMedia,
    fcMax: a.fcMax,
    elevacionM: a.elevacionM,
    relativeEffort: a.relativeEffort,
    tieneStreams,
    detectadaEn: Date.now(),
  };
}

/**
 * Actualiza el estado de una sesión pendiente.
 * Devuelve el estado nuevo, o null si no cambia.
 */
export function nuevoEstado(
  sesion: Sesion,
  ejecucion: EjecucionSesion | null,
  ahoraMs: number = Date.now(),
): EstadoSesion | null {
  if (sesion.estado === "descanso") return null;
  if (ejecucion) return "ejecutada";
  if (sesion.estado === "ejecutada") return null;   // ya estaba
  if (debeMarcarseSaltada(sesion, ahoraMs)) return "saltada";
  return null;
}

// ============================================================================
// 3. ANÁLISIS DE LA SESIÓN — la lectura del motor
// ============================================================================

/** Grado de cumplimiento, comparando lo planeado con lo ejecutado. */
export function gradoCumplimiento(
  duracionPlanMin: number,
  duracionRealMin: number,
  fraccionEnZona: number | null,
): GradoCumplimiento {
  const ratio = duracionPlanMin > 0 ? duracionRealMin / duracionPlanMin : 0;

  if (ratio < 0.5) return "parcial";
  if (ratio > 1.35) return "excedido";

  // Si conocemos cuánto tiempo pasó en la zona objetivo, eso manda.
  if (fraccionEnZona !== null) {
    if (fraccionEnZona < 0.4) return "diferente";
    if (fraccionEnZona >= 0.7) return "completo";
    return "parcial";
  }

  if (ratio >= 0.85) return "completo";
  return "parcial";
}

export interface ResultadoAnalisis {
  analisis: AnalisisSesion;
  clasificacion: Clasificacion | null;
  /** Ajuste del ETP que sugiere esta sesión, si aplica. */
  ajusteETP: AjusteETP | null;
}

/**
 * La lectura del motor sobre una sesión ejecutada.
 *
 * Hace tres cosas:
 *   1. Clasifica la evidencia (carrera / test / tempo / rodaje).
 *   2. Compara lo prescrito con lo ejecutado.
 *   3. Decide si el ETP debe ajustarse, y lo EXPLICA.
 *
 * El ETP sugerido sale del ritmo real sostenido, corregido por la deriva
 * cardíaca: si la FC derivó mucho, ese ritmo estaba por encima del umbral y el
 * ETP real es más lento de lo que sugiere el ritmo bruto.
 */
export function analizarSesion(
  sesion: Sesion,
  ejecucion: EjecucionSesion,
  stream: HrVelStream | null,
  etpActual: number | null,
  fcMax: number | null,
  fraccionEnZona: number | null = null,
): ResultadoAnalisis {
  const durPlan = sesion.prescripcion.duracionMin;
  const durReal = Math.round(ejecucion.movingTimeS / 60);
  const distPlanKm = null;   // el plan prescribe tiempo, no distancia
  const distRealKm = Math.round((ejecucion.distanciaM / 1000) * 10) / 10;

  let grado = gradoCumplimiento(durPlan, durReal, fraccionEnZona);

  // Sin streams no podemos clasificar ni medir deriva.
  if (!stream) {
    return {
      analisis: {
        grado,
        explicacion: explicarSinStream(sesion, durPlan, durReal, distRealKm, grado),
        accion: "mantener",
        razon: "No hay datos detallados de esta actividad para analizarla en profundidad.",
        distanciaPlanKm: distPlanKm, distanciaRealKm: distRealKm,
        duracionPlanMin: durPlan, duracionRealMin: durReal,
        distribZonas: null, desviacionPaceSegKm: null, derivaCardiaca: null,
        evidenceScore: null, executionQuality: null, claseEvidencia: null, nombreClase: null,
        testValido: null, testFallos: null,
        analizadaEn: Date.now(),
      },
      clasificacion: null,
      ajusteETP: null,
    };
  }

  const esTest = sesion.prescripcion.familia === "test";
  // Cumplimiento = duración ejecutada / prescrita. Alimenta el Duration score.
  const cumplimiento = durPlan > 0 ? Math.min(durReal / durPlan, 1.5) : 1.0;
  const c = clasificar(
    stream, ejecucion.distanciaM, ejecucion.movingTimeS,
    fcMax, etpActual, sesion.prescripcion.titulo, ejecucion.fechaReal, esTest, cumplimiento,
  );

  // CONTROL DE CALIDAD DEL TEST (regla del fisiólogo).
  // Un test solo actualiza el ETP libremente (clase B) si cumple los criterios
  // de validez. Si no, se degrada a clase C: sigue aportando evidencia, pero
  // limitada. "El test tiene clase B, pero no tiene autoridad absoluta."
  let validez: ValidezTest | null = null;
  if (esTest) {
    validez = validarTest(
      c.metricas.fcFraccionMax,
      c.metricas.fraccionParado,
      false,   // GPS: si llegó hasta aquí con streams, asumimos válido
      sesion.prescripcion.readinessUsado,
    );
    if (!validez.valido) {
      // Degradar B -> C en el objeto de clasificación.
      c.clase = "C";
      c.limiteAjusteSegKm = 2;
      c.razon = `El test no cumple los criterios de validez: ${validez.fallos.join("; ")}. ` +
        "Se usa como evidencia parcial, no como calibración.";
    }
  }

  // Hallazgo 2: el grado no debe salir solo de la duración. Si el atleta cumplió
  // en tiempo pero su cuerpo derivó mucho, no es un "completo" limpio.
  if (c.evidencia) {
    const eq = c.evidencia.executionQuality;
    const stab = c.evidencia.stability;
    if (eq !== null && eq >= 80 && (stab === null || stab >= 70)) grado = "completo";
    else if (eq !== null && eq >= 80 && stab !== null && stab < 50) grado = "diferente"; // ejecutó pero insostenible
  }

  // Desviación del ritmo respecto a lo prescrito (si el plan traía ritmo).
  const paceObjetivo = sesion.prescripcion.etpUsadoSegKm;
  const desviacion = (paceObjetivo && ejecucion.paceMedioSegKm)
    ? ejecucion.paceMedioSegKm - paceObjetivo : null;

  // --- ¿El ETP debe ajustarse? ---
  let ajuste: AjusteETP | null = null;
  let accion: AccionMotor = "mantener";
  let razon = "";

  if (etpActual && c.clase !== "D") {
    // El ritmo real es una estimación cruda del ETP. La deriva cardíaca lo corrige:
    // si la FC subió mucho a ritmo constante, ese ritmo estaba POR ENCIMA del umbral.
    // Intervalos: usa el ritmo de trabajo (p25) que trae la clasificación, no
    // la media global (contaminada por las recuperaciones). Firmado.
    let etpSugerido = c.paceParaETP ?? ejecucion.paceMedioSegKm;
    const deriva = c.metricas.derivaCardiaca;
    if (deriva !== null && deriva > 0.05) {
      // Penalizar: el umbral real es más lento. ~2 s/km por cada 1% de deriva extra.
      const exceso = (deriva - 0.05) * 100;
      etpSugerido += Math.round(exceso * 2);
    }

    const evScore = c.evidencia?.evidenceScore ?? 100;
    ajuste = aplicarAjusteETP(etpActual, etpSugerido, c.clase, c.limiteAjusteSegKm, evScore);
    if (ajuste.cambioSegKm !== 0) {
      accion = "ajustar_etp";
      razon = ajuste.razon;
    } else {
      razon = "Esta sesión confirma tu estimación actual. Tu ETP no cambia.";
    }
  } else if (c.clase === "D") {
    razon = c.razon;
  }

  // Grado bajo + fatiga: el motor sugiere reducir carga.
  if (grado === "parcial" && c.metricas.derivaCardiaca !== null && c.metricas.derivaCardiaca > 0.08) {
    accion = "reducir_carga";
    razon = "La deriva cardíaca fue muy alta y no completaste la sesión. " +
            "Esto sugiere fatiga acumulada: el motor reducirá la carga de los próximos días.";
  }

  return {
    analisis: {
      grado,
      explicacion: explicarConStream(sesion, c, durPlan, durReal, distRealKm, desviacion, grado),
      accion, razon,
      distanciaPlanKm: distPlanKm, distanciaRealKm: distRealKm,
      duracionPlanMin: durPlan, duracionRealMin: durReal,
      distribZonas: null,
      desviacionPaceSegKm: desviacion,
      derivaCardiaca: c.metricas.derivaCardiaca,
      evidenceScore: c.evidencia?.evidenceScore ?? null,
      executionQuality: c.evidencia?.executionQuality ?? null,
      claseEvidencia: c.clase,
      nombreClase: NOMBRE_CLASE[c.clase],
      testValido: validez ? validez.valido : null,
      testFallos: validez && !validez.valido ? validez.fallos : null,
      analizadaEn: Date.now(),
    },
    clasificacion: c,
    ajusteETP: ajuste,
  };
}

// ============================================================================
// EXPLICACIONES EN PROSA (honestas, sin adular ni alarmar)
// ============================================================================

const fmtPace = (s: number) => `${Math.floor(s / 60)}:${String(Math.round(s % 60)).padStart(2, "0")}`;

function explicarSinStream(
  s: Sesion, durPlan: number, durReal: number, distKm: number, grado: GradoCumplimiento,
): string {
  const nombre = s.prescripcion.titulo.replace("Threshold - ", "");
  if (grado === "completo") return `Completaste tu ${nombre}: ${durReal} min y ${distKm} km.`;
  if (grado === "excedido") return `Hiciste más de lo previsto en tu ${nombre}: ${durReal} min frente a los ${durPlan} planeados.`;
  if (grado === "parcial")  return `Te quedaste corto en tu ${nombre}: ${durReal} de los ${durPlan} min previstos.`;
  return `Corriste ${durReal} min y ${distKm} km, pero no coincide con lo que pedía tu ${nombre}.`;
}

function explicarConStream(
  s: Sesion, c: Clasificacion, durPlan: number, durReal: number,
  distKm: number, desviacion: number | null, grado: GradoCumplimiento,
): string {
  const nombre = s.prescripcion.titulo.replace("Threshold - ", "");
  const partes: string[] = [];

  // Qué hiciste
  partes.push(`${durReal} min · ${distKm} km · ${fmtPace(c.metricas.paceMedioSegKm)}/km`);

  // Cómo se compara con lo pedido
  if (grado === "completo") partes.push(`Completaste tu ${nombre}.`);
  else if (grado === "parcial") partes.push(`Te quedaste corto: ${durReal} de ${durPlan} min.`);
  else if (grado === "excedido") partes.push(`Hiciste más de lo previsto.`);
  else partes.push(`No coincide con lo que pedía tu ${nombre}.`);

  // Lo que el motor lee del esfuerzo
  const deriva = c.metricas.derivaCardiaca;
  if (deriva !== null) {
    if (deriva > 0.08) {
      partes.push(`Tu frecuencia cardíaca derivó un ${(deriva * 100).toFixed(1)}% a ritmo constante: ese ritmo estaba por encima de tu umbral real.`);
    } else if (deriva > 0.05) {
      partes.push(`Tu frecuencia cardíaca derivó un ${(deriva * 100).toFixed(1)}%: el ritmo estuvo algo por encima de lo sostenible.`);
    } else if (c.clase === "C" || c.clase === "B") {
      partes.push(`Tu frecuencia cardíaca se mantuvo estable (deriva ${(deriva * 100).toFixed(1)}%): ese ritmo es sostenible para ti.`);
    }
  }

  // Desviación del ritmo
  if (desviacion !== null && Math.abs(desviacion) >= 5) {
    const lento = desviacion > 0;
    partes.push(`Corriste ${Math.abs(Math.round(desviacion))} s/km ${lento ? "más lento" : "más rápido"} que tu ritmo umbral.`);
  }

  return partes.join(" ");
}