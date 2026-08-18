/**
 * Threshold — Fase T (Temporalidad)
 * ============================================================================
 * EL PROBLEMA QUE RESUELVE
 * ----------------------------------------------------------------------------
 * Antes, `plan/current` era un blob de 4 semanas que se sobrescribía entero al
 * regenerar. Consecuencias:
 *   - Las sesiones ya ejecutadas se perdían.
 *   - No había forma de saber si el atleta hizo o se saltó un entreno.
 *   - Al terminar las 4 semanas, el plan simplemente vencía.
 *   - El motor no podía aprender de lo que realmente pasó.
 *
 * LA SOLUCIÓN: la sesión es la unidad atómica.
 *
 *   users/{uid}/sessions/{YYYY-MM-DD}   una sesión = un documento
 *   users/{uid}/streams/{stravaId}      streams de la ejecución (memoria 60 días)
 *   users/{uid}/plan/current            estado del plan rodante
 *
 * ----------------------------------------------------------------------------
 * REGLAS DE LA LÍNEA DE TIEMPO (decididas con el atleta)
 * ----------------------------------------------------------------------------
 * 1. VENTANA RODANTE. Siempre hay 4 semanas visibles hacia adelante. Al cerrarse
 *    la semana 1, se genera la 5. El ciclo 3:1 corre de forma continua, y el
 *    motor marca visualmente dónde empieza cada mesociclo.
 *
 * 2. CONGELACIÓN DEL PASADO. Una sesión con fecha < hoy NUNCA se regenera. Se
 *    consulta. Al regenerar el plan, solo se reescriben las sesiones >= hoy.
 *
 * 3. EJECUCIÓN AUTOMÁTICA. Una sesión se marca "ejecutada" solo cuando aparece
 *    la actividad correspondiente en Strava. El atleta no marca nada a mano.
 *
 * 4. SALTADA A LAS 48 H. Si pasan 48 horas desde la fecha de la sesión y no hay
 *    actividad en Strava, se marca "saltada". El margen da tiempo a que Strava
 *    sincronice (el reloj puede tardar en subir).
 *
 * 5. MEMORIA DE 60 DÍAS. Las sesiones y streams más antiguos se pueden purgar.
 *
 * 6. EL MOTOR REACCIONA. Tras cada ejecución, analiza qué pasó y decide si
 *    mantiene el plan o lo ajusta — y explica por qué.
 */

// ============================================================================
// CONSTANTES
// ============================================================================

/** Semanas visibles hacia adelante en la ventana rodante. */
export const VENTANA_SEMANAS = 4;

/** Horas que se esperan antes de dar una sesión por saltada. */
export const HORAS_PARA_SALTADA = 48;

/** Días de memoria: sesiones y streams anteriores se pueden purgar. */
export const DIAS_MEMORIA = 60;

/** Tolerancia para emparejar una sesión con una actividad de Strava (días). */
export const TOLERANCIA_MATCH_DIAS = 1;

// ============================================================================
// TIPOS
// ============================================================================

export type EstadoSesion =
  | "pendiente"    // futura, o aún dentro de la ventana de 48 h
  | "ejecutada"    // se encontró la actividad en Strava
  | "saltada"      // pasaron 48 h sin actividad
  | "descanso";    // día sin entreno prescrito

/** Lo que el motor concluye tras ver la ejecución. */
export type AccionMotor =
  | "mantener"           // el plan sigue igual
  | "ajustar_etp"        // la evidencia sugiere corregir la capacidad
  | "reducir_carga"      // el atleta viene sobrecargado
  | "revisar_config";    // patrón de saltos: quizá el plan no encaja con su vida

/** Grado de cumplimiento de la sesión. */
export type GradoCumplimiento =
  | "completo"     // hizo lo prescrito
  | "parcial"      // se quedó corto
  | "diferente"    // corrió, pero otra cosa (intensidad o volumen muy distintos)
  | "excedido"     // hizo más de lo prescrito
  | "no_ejecutado";

/**
 * LO QUE EL MOTOR PRESCRIBIÓ. Se congela al generarse la sesión.
 * Guarda también el ETP y el Readiness vigentes en ese momento: así se puede
 * auditar por qué el motor pidió ese ritmo, aunque hoy el ETP sea otro.
 */
export interface PrescripcionSesion {
  familia: string;              // facil | largo | tempo | intervalos | cuestas | descanso
  titulo: string;
  duracionMin: number;
  zona: string;
  estructura: { calentamiento?: string | null; ejecucion?: string | null; enfriamiento?: string | null };
  /** BloquePasos[] del planner. null en días de descanso (Firestore rechaza undefined). */
  bloques?: unknown[] | null;
  tssEstimado: number;

  // Contexto del motor al generarla (trazabilidad)
  etpUsadoSegKm: number | null;
  readinessUsado: number | null;
  evidenceConfidence: number | null;
  // Fase 3: guia de ritmo (ritmo como prediccion). null en descanso.
  guiaRitmo?: unknown | null;
}

/** LO QUE REALMENTE PASÓ. Se llena cuando la actividad aparece en Strava. */
export interface EjecucionSesion {
  stravaId: string;
  fechaReal: string;            // YYYY-MM-DD (puede diferir de la fecha planeada)
  distanciaM: number;
  movingTimeS: number;
  paceMedioSegKm: number;
  fcMedia: number | null;
  fcMax: number | null;
  elevacionM: number | null;
  relativeEffort: number | null;
  /** ¿Hay streams guardados para superponer sobre la gráfica planeada? */
  tieneStreams: boolean;
  detectadaEn: number;          // epoch ms
}

/**
 * LO QUE EL MOTOR CONCLUYE. Su lectura de la sesión.
 * Aquí es donde Threshold deja de ser un generador y pasa a ser un coach:
 * no solo compara, sino que explica y decide.
 */
export interface AnalisisSesion {
  grado: GradoCumplimiento;
  /** Explicación en prosa, honesta, para el atleta. */
  explicacion: string;
  /** Qué hace el motor con esta información. */
  accion: AccionMotor;
  /** Por qué toma esa acción. */
  razon: string;

  // Métricas de la comparación
  distanciaPlanKm: number | null;
  distanciaRealKm: number | null;
  duracionPlanMin: number | null;
  duracionRealMin: number | null;
  /** % del tiempo en cada zona de FC. */
  distribZonas: Record<string, number> | null;
  /** Desviación del ritmo respecto a lo prescrito (s/km). Negativo = más rápido. */
  desviacionPaceSegKm: number | null;
  /** Deriva cardíaca: FC de la 2ª mitad − FC de la 1ª, a ritmo similar. */
  derivaCardiaca: number | null;

  /** Evidence Score (0-100): cuánta evidencia aportó la sesión. */
  evidenceScore: number | null;
  /** Execution Quality (0-100): qué tan bien se ejecutó (distinto de evidencia). */
  executionQuality: number | null;
  /** Clase de evidencia (A/B/C/D) y su nombre explícito. */
  claseEvidencia: string | null;
  nombreClase: string | null;

  /** Solo para tests prescritos: ¿pasó el control de calidad? null si no era un test. */
  testValido: boolean | null;
  /** Si el test no fue válido, por qué. */
  testFallos: string[] | null;

  analizadaEn: number;          // epoch ms
}

/** UNA SESIÓN. La unidad atómica de la línea de tiempo. */
export interface Sesion {
  fecha: string;                // YYYY-MM-DD — es también el id del documento
  dia: string;                  // MO | TU | ... | SU
  semanaIdx: number;            // índice global de semana desde el inicio del plan
  cicloIdx: number;             // posición dentro del ciclo 3:1 (0..3)
  esDescarga: boolean;          // semana de descarga del mesociclo
  esInicioMesociclo: boolean;   // para marcarlo visualmente

  estado: EstadoSesion;
  prescripcion: PrescripcionSesion;
  ejecucion: EjecucionSesion | null;
  analisis: AnalisisSesion | null;

  generadaEn: number;           // epoch ms
  /** Si se regeneró, cuándo. Las pasadas nunca se regeneran. */
  regeneradaEn: number | null;
  /** Origen de la sesion. Ausente = "motor". "coach_externo" = la puso un
   *  coach humano; el motor NO la regenera (ver construirSesiones). */
  origen?: "motor" | "coach_externo" | "libre";
  /** Sesion libre (corrida fuera del plan). Excluir de la metrica
   *  de adherencia al plan. Cuenta para carga/ETP/zonas. */
  noAdherencia?: boolean;
  /** Quien la cargo (uid del atleta) y cuando, para sesiones del coach. */
  puestaPor?: string;
  puestaEn?: number;
  /** Marca de fuente externa para la narrativa ("puesto por tu coach"). */
  fuenteExterna?: "coach";
}

/**
 * ESTADO DEL PLAN RODANTE. Reemplaza al viejo blob de 4 semanas.
 * Ya no guarda las sesiones: esas viven en su propia colección.
 */
export interface PlanRodante {
  /** Lunes de la primera semana que se generó. Ancla de todo el cálculo. */
  inicioPlan: string;           // YYYY-MM-DD

  /** Hasta qué fecha hay sesiones generadas. */
  generadoHasta: string;        // YYYY-MM-DD

  /** Índice de la próxima semana a generar (global, desde inicioPlan). */
  proximaSemanaIdx: number;

  // Contexto del motor en la última generación
  etpSegPorKm: number | null;
  evidenceConfidence: number;
  etpRazon: string;
  etpRecomendacion: string;
  etpActualizadoEn: string;     // YYYY-MM-DD — el ETP se recalcula semanalmente

  readiness: number | null;
  fatigueState: string | null;
  readinessAccion: string | null;
  readinessRecomendacion: string | null;
  advertencia: string | null;

  ctlActual: number;
  ctlPico: number;
  tsb: number;
  fcmax: number;

  objetivo: unknown;            // PlanConfig["objetivo"]
  momento: string;              // etiqueta del momento de entrenamiento

  actualizadoEn: number;        // epoch ms
}

// ============================================================================
// HELPERS DE FECHA (la línea de tiempo se ancla al lunes)
// ============================================================================

const DOW_IDX = ["MO", "TU", "WE", "TH", "FR", "SA", "SU"] as const;

/** Lunes (00:00 UTC) de la semana que contiene la fecha dada. */
export function mondayOf(d: Date): Date {
  const x = new Date(d);
  x.setUTCHours(0, 0, 0, 0);
  const dow = (x.getUTCDay() + 6) % 7;   // 0 = lunes
  x.setUTCDate(x.getUTCDate() - dow);
  return x;
}

export function isoDay(d: Date): string {
  return d.toISOString().slice(0, 10);
}

/** Fecha de una sesión: lunes del plan + semanaIdx*7 + índice del día. */
export function fechaDeSesion(inicioPlan: string, semanaIdx: number, dia: string): string {
  const base = new Date(inicioPlan + "T00:00:00Z");
  base.setUTCDate(base.getUTCDate() + semanaIdx * 7 + DOW_IDX.indexOf(dia as typeof DOW_IDX[number]));
  return isoDay(base);
}

/** Días transcurridos entre dos fechas YYYY-MM-DD. */
export function diasEntre(desde: string, hasta: string): number {
  const a = new Date(desde + "T12:00:00Z").getTime();
  const b = new Date(hasta + "T12:00:00Z").getTime();
  return Math.round((b - a) / 86400000);
}

/** Lunes (YYYY-MM-DD) de la semana calendario que contiene esta fecha. */
export function lunesDeFecha(iso: string): string {
  const d = new Date(iso + "T12:00:00Z");
  const dow = (d.getUTCDay() + 6) % 7;   // 0 = lunes
  d.setUTCDate(d.getUTCDate() - dow);
  return isoDay(d);
}

/**
 * Inversa de `fechaDeSesion`: dado un `inicioPlan` y una fecha cualquiera,
 * calcula a qué semanaIdx del plan pertenece (contando semanas de lunes a
 * lunes desde el inicio). Usarla siempre que una sesión cambie de fecha
 * fuera de la generación normal del plan (mover, agendar una extra): sin
 * esto, una sesión puede quedar con el semanaIdx de su fecha ORIGINAL y
 * agruparse bajo el encabezado de una semana que no es la suya.
 */
export function semanaIdxDeFecha(inicioPlan: string, fecha: string): number {
  const diff = (new Date(lunesDeFecha(fecha) + "T12:00:00Z").getTime()
    - new Date(lunesDeFecha(inicioPlan) + "T12:00:00Z").getTime()) / (7 * 86400000);
  return Math.round(diff);
}

/** Horas transcurridas desde la fecha de una sesión (a las 00:00 de ese día). */
export function horasDesde(fecha: string, ahoraMs: number = Date.now()): number {
  const t = new Date(fecha + "T00:00:00Z").getTime();
  return (ahoraMs - t) / 3600000;
}

// ============================================================================
// REGLAS DE ESTADO
// ============================================================================

/**
 * ¿Esta sesión debe congelarse (no regenerarse)?
 * Regla: toda sesión con fecha ANTERIOR a hoy está congelada. Su historia es
 * inmutable, aunque el ETP o el readiness cambien después.
 */
export function estaCongelada(fecha: string, hoy: string): boolean {
  return diasEntre(fecha, hoy) > 0;
}

/**
 * ¿Ya se puede dar por saltada?
 * Solo tras HORAS_PARA_SALTADA (48 h) desde el inicio de ese día. El margen
 * existe porque el reloj puede tardar en sincronizar con Strava.
 */
export function debeMarcarseSaltada(
  sesion: Pick<Sesion, "fecha" | "estado" | "prescripcion">,
  ahoraMs: number = Date.now(),
): boolean {
  if (sesion.estado !== "pendiente") return false;
  if (sesion.prescripcion.familia === "descanso") return false;
  return horasDesde(sesion.fecha, ahoraMs) >= HORAS_PARA_SALTADA;
}

/**
 * ¿Hay que generar más semanas para mantener la ventana rodante?
 * Devuelve cuántas semanas faltan (0 si la ventana está completa).
 */
export function semanasFaltantes(generadoHasta: string, hoy: string): number {
  const lunesHoy = isoDay(mondayOf(new Date(hoy + "T12:00:00Z")));
  // Fin de la ventana deseada: lunes de esta semana + 4 semanas - 1 día
  const finDeseado = new Date(lunesHoy + "T00:00:00Z");
  finDeseado.setUTCDate(finDeseado.getUTCDate() + VENTANA_SEMANAS * 7 - 1);

  const faltanDias = diasEntre(generadoHasta, isoDay(finDeseado));
  if (faltanDias <= 0) return 0;
  return Math.ceil(faltanDias / 7);
}

/** ¿Toca recalcular el ETP? Semanalmente, salvo evidencia nueva de calidad. */
export function debeRecalcularETP(
  etpActualizadoEn: string, hoy: string, hayEvidenciaNueva = false,
): boolean {
  if (hayEvidenciaNueva) return true;              // test o carrera: inmediato
  return diasEntre(etpActualizadoEn, hoy) >= 7;    // si no, semanal
}

/** ¿Esta fecha ya está fuera de la memoria de 60 días? */
export function fueraDeMemoria(fecha: string, hoy: string): boolean {
  return diasEntre(fecha, hoy) > DIAS_MEMORIA;
}

// ============================================================================
// MESOCICLO (para marcarlo visualmente — decisión C del atleta)
// ============================================================================

/**
 * Posición dentro del ciclo 3:1. El ciclo corre de forma CONTINUA sobre la
 * ventana rodante: la semana global 4 es la descarga del primer mesociclo,
 * la 8 la del segundo, etc.
 */
export function posicionEnCiclo(semanaIdxGlobal: number): {
  cicloIdx: number; esDescarga: boolean; esInicioMesociclo: boolean; mesociclo: number;
} {
  const cicloIdx = semanaIdxGlobal % 4;
  return {
    cicloIdx,
    esDescarga: cicloIdx === 3,
    esInicioMesociclo: cicloIdx === 0,
    mesociclo: Math.floor(semanaIdxGlobal / 4) + 1,
  };
}