/**
 * Threshold — Generador de Plan Determinista (Fase B)
 * Reglas v2 validadas: momento de entrenamiento (pico vs actual),
 * curva de volumen ondulante (3:1), rotación de estímulos, zonas desde FC real.
 * El motor CALCULA la estructura; la IA (Fase C) solo explicará.
 *
 * ============================================================================
 * ESTADO (auditoría, ago 2026): LEGADO. `generatePlan` (index.ts) escribe con
 * `escribirPlanV3` (motorV3.ts) para todo atleta salvo que su planConfig
 * tenga `motorV3: false` explícito — hoy ningún atleta real de la beta lo
 * tiene. Este módulo (curva de volumen fija 3:1, sin Target Profile por
 * evento) sigue existiendo como fallback y sigue siendo código real y
 * mantenido, pero ya NO es el motor que ve ningún atleta activo. No añadir
 * funcionalidad nueva aquí: todo lo nuevo (periodización por distancia,
 * dosis por eje) va en motorV3.ts, que sí la tiene.
 * ============================================================================
 */

import { FormCategory, interpretTSB } from "../engine";
import { RITMO_ZONA, RITMO_RECUPERACION, fmtPace } from "../lib/ritmoZona";
import { EscalasPrescripcion, ESCALAS_POR_ACCION, calcularReadiness, LIMITE_TEMPO_SEG_KM } from "../readiness";
import { modoPorConfianza, RPE_POR_FAMILIA } from "../capacidad";
import { Objetivo, validarObjetivo } from "../objetivo";
import { seleccionarCalidad, maxDurosDeObjetivo } from "../adaptaciones";
import { calcularPrescripcion, Prescripcion, estrategiaPrescripcion } from "../prescripcion";

export type Familia = "facil" | "largo" | "tempo" | "intervalos" | "cuestas" | "descanso";
export type DiaSemana = "MO" | "TU" | "WE" | "TH" | "FR" | "SA" | "SU";
const DOW: DiaSemana[] = ["MO", "TU", "WE", "TH", "FR", "SA", "SU"];

export interface PlanConfig {
  objetivo: Objetivo;
  disponibilidad: { diasEntreno: DiaSemana[]; diaLargo: DiaSemana; minPorSesion: number };
  /** Modo de entrenamiento. Ausente = "motor" (el motor prescribe).
   *  "coach_externo" = un coach humano prescribe; el motor observa, no prescribe. */
  modoEntrenamiento?: "motor" | "coach_externo";
}

export interface Zonas { Z1:[number,number]; Z2:[number,number]; Z3:[number,number]; Z4:[number,number]; Z5:[number,number]; }

export interface Momento {
  momento: string; etiqueta: string; velocidad: number; nota: string;
}

// ---- Pasos estructurados (para exportar a Intervals.icu / Garmin) ----
export type TipoPaso = "calentamiento" | "trabajo" | "recuperacion" | "enfriamiento" | "rampa";
export interface Paso {
  tipo: TipoPaso;
  durMin: number;
  /** Si el paso se mide por DISTANCIA (km) en vez de tiempo. Aditivo: si viene,
   *  format.ts genera "Xkm ritmo/km Pace" (sintaxis validada en Garmin Fr965);
   *  si no viene, se usa durMin como hasta ahora. durMin queda como estimación. */
  distKm?: number;
  // ritmo en seg/km: min = más lento (número mayor), max = más rápido (número menor)
  paceMinSegKm?: number;
  paceMaxSegKm?: number;
  /**
   * ADAPTIVE CONTROLLER (Skill 6): qué gobierna este paso en el reloj.
   * "pace" (default) | "hr" -> el compilador exporta Z_ HR en vez de pace.
   * En Nivel 3-4 de la escalera del coach (PQ baja o sesgo detectado) el ritmo
   * no es confiable: el estimulo se gobierna por respuesta fisiologica.
   * Aditivo: si no viene, el compilador usa pace como hasta ahora.
   */
  controlador?: "pace" | "hr";
  /** Zona de FC objetivo cuando controlador === "hr" (ej. "Z3"). */
  zonaHR?: "Z1" | "Z2" | "Z3" | "Z4" | "Z5";
}
export interface BloquePasos {
  reps: number;     // 1 = sin repetición; >1 = bloque repetido (Nx)
  pasos: Paso[];
}

export interface EntrenoDia {
  dia: DiaSemana; familia: Familia; titulo: string;
  duracionMin: number; zona: string;
  estructura: { calentamiento?: string; ejecucion?: string; enfriamiento?: string };
  bloques?: BloquePasos[];   // estructura de pasos para exportar (aditivo)
  tssEstimado: number;
  // Fase 3: prescripcion rica (ritmo como prediccion). Aditivo: el string de
  // estructura.ejecucion y los bloques siguen igual (reloj); esto es para la app.
  guiaRitmo?: Prescripcion;
}

export interface SemanaPlan {
  semanaIdx: number; momento: Momento; etiqueta: string;
  esDescarga: boolean; factorVolumen: number; dias: EntrenoDia[];
}

// ============================================================================
// PRESCRIPCIÓN ADAPTATIVA POR READINESS
// ============================================================================
/**
 * REEMPLAZA al antiguo "margen ±5 min por TSB". Ese sistema bajaba el volumen
 * de forma indiscriminada. El nuevo, validado con el fisiólogo, respeta un
 * ORDEN DE PRIORIDAD estricto:
 *
 *   (1) DENSIDAD   — alargar las recuperaciones
 *   (2) VOLUMEN    — quitar repeticiones o duración
 *   (3) INTENSIDAD — ceder ritmo. ÚLTIMO RECURSO, y nunca más de 5 s/km.
 *
 * POR QUÉ ESE ORDEN: la intensidad define QUÉ SISTEMA ENERGÉTICO se entrena.
 * Bajar mucho el ritmo convierte un entreno de umbral en un rodaje disfrazado:
 * ya no entrena lo mismo. Alargar la recuperación mantiene el objetivo
 * fisiológico de la sesión con mucho menos coste de fatiga.
 *
 * DÓNDE SE APLICA (decisión de producto):
 *   Solo a la SEMANA 1 del bloque. El readiness es de HOY; no predice el estado
 *   dentro de tres semanas. Las semanas 2-4 se generan con readiness pleno:
 *   son la intención del plan, no una promesa sobre el futuro.
 *
 * LA TIRADA LARGA: se ajusta en VOLUMEN (un atleta en recuperación no debe
 * hacer 96 min), pero NUNCA en intensidad: ya es Z2, y Z2 se gobierna por FC.
 */

/** Escalas neutras: no se modifica nada. Para las semanas 2-4. */
export const ESCALAS_NEUTRAS: EscalasPrescripcion = ESCALAS_POR_ACCION.calidad_completa;

/**
 * TOPE DE LA TIRADA LARGA: 2 horas.
 *
 * El volumen en TIEMPO no crece: el atleta configura sus minutos por sesión y
 * eso se respeta. Lo que crece es el volumen en DISTANCIA, porque conforme
 * mejora su ETP corre más rápido en el mismo tiempo. Eso emerge solo del motor,
 * sin lógica especial.
 *
 * Pero la tirada larga se calcula como minSesion × 1.6 × factorVolumen, y con
 * una configuración generosa podría dispararse. Un atleta que configura 90 min
 * tendría un largo de 161 min en semana pico. Fisiológicamente excesivo sin un
 * objetivo de carrera que lo justifique.
 */
export const TIRADA_LARGA_MAX_MIN = 120;

/** Escalas de la semana en curso, según el estado real del atleta. */
export function escalasDeSemana(
  semanaIdx: number, tsb: number | null | undefined, ctl: number,
): EscalasPrescripcion {
  if (semanaIdx !== 0) return ESCALAS_NEUTRAS;      // semanas 2-4: intención, no ajuste
  if (tsb === null || tsb === undefined || !isFinite(tsb)) return ESCALAS_NEUTRAS;
  return calcularReadiness(tsb, ctl).escalas;
}

/** ¿El estado del atleta requiere una advertencia de bienestar en el plan? */
export function advertenciaPorEstado(tsb: number | null | undefined, ctl: number): string | null {
  if (tsb === null || tsb === undefined || !isFinite(tsb)) return null;
  return calcularReadiness(tsb, ctl).advertencia;
}

// ---- Zonas desde FCmáx ----
/**
 * DECISIÓN DE DISEÑO (ago 2026, aprobada por el coach explícitamente, con
 * capturas de Strava al lado de la app): las bandas %FCmax se alinean con el
 * esquema estándar de 5 zonas que usa Strava (65/81/89/97%), en vez de las
 * bandas propias que traía TrainIQ (68/79/87/92%). Con la misma FC cruda,
 * las bandas angostas de TrainIQ metían de más en Z1/Z3 y de menos en Z2 --
 * un atleta veía "19% en Z1" en la app y "4% en Z1" en Strava para la MISMA
 * carrera, sin que ninguno de los dos estuviera mal: solo trazaban la línea
 * en otro punto.
 *
 * El FCmax que entra aquí NO cambia con este ajuste: sigue siendo el máximo
 * REAL observado en las actividades de Strava del atleta (ver fcmaxObs en
 * index.ts), más confiable que un valor de perfil estático o estimado por
 * edad. Solo se movieron las fronteras entre zonas.
 */
export function zonasDesdeFCmax(fcmax: number): Zonas {
  return {
    Z1: [0, Math.round(fcmax * 0.65)],
    Z2: [Math.round(fcmax * 0.65), Math.round(fcmax * 0.81)],
    Z3: [Math.round(fcmax * 0.82), Math.round(fcmax * 0.89)],
    Z4: [Math.round(fcmax * 0.90), Math.round(fcmax * 0.97)],
    Z5: [Math.round(fcmax * 0.97), fcmax],
  };
}

export interface ZonasRitmo { Z1: string; Z2: string; Z3: string; Z4: string; Z5: string; }

/**
 * Deriva zonas de RITMO (min/km) desde el umbral (seg/km).
 *
 * Los factores viven en lib/ritmoZona.ts (única fuente, ver ese archivo
 * para la historia de por qué esto llegó a estar duplicado y desincronizado
 * en cuatro sitios distintos del backend).
 */
export function zonasRitmoDesdeUmbral(umbralSegPorKm: number): ZonasRitmo {
  return {
    Z1: fmtPace(umbralSegPorKm * RITMO_ZONA[1]),
    Z2: fmtPace(umbralSegPorKm * RITMO_ZONA[2]),
    Z3: fmtPace(umbralSegPorKm * RITMO_ZONA[3]),
    Z4: fmtPace(umbralSegPorKm * RITMO_ZONA[4]),
    Z5: fmtPace(umbralSegPorKm * RITMO_ZONA[5]),
  };
}

/** Ritmo crudo (seg/km) por zona desde umbral. Para pasos estructurados. */
const PACE_F: Record<"Z1"|"Z2"|"Z3"|"Z4"|"Z5"|"REC", number> = {
  Z1: RITMO_ZONA[1], Z2: RITMO_ZONA[2], Z3: RITMO_ZONA[3], Z4: RITMO_ZONA[4], Z5: RITMO_ZONA[5],
  REC: RITMO_RECUPERACION,
};
function paceSeg(umbral: number, z: keyof typeof PACE_F): number {
  return Math.round(umbral * PACE_F[z]);
}

// ---- Capacidad (techo) desde el pico histórico ----
export function capacidadDesdePico(ctlPico: number): { capacidad: string; techoMin: number } {
  if (ctlPico < 20) return { capacidad: "baja", techoMin: 45 };
  if (ctlPico < 40) return { capacidad: "media", techoMin: 70 };
  if (ctlPico < 70) return { capacidad: "alta", techoMin: 90 };
  return { capacidad: "muy_alta", techoMin: 110 };
}

// ---- Momento de entrenamiento: cruza ratio (cerca del pico) con capacidad absoluta ----
export function momentoEntrenamiento(ctlActual: number, ctlPico: number): Momento {
  const ratio = ctlPico > 0 ? ctlActual / ctlPico : 1;
  const picoAlto = ctlPico >= 25;
  if (!picoAlto) {
    return { momento: "construyendo_base", etiqueta: "Construyendo base", velocidad: 1.05,
      nota: "Estás desarrollando tu base aeróbica desde el inicio." };
  }
  if (ratio >= 0.85) return { momento: "en_forma", etiqueta: "En forma", velocidad: 1.00,
    nota: "Estás cerca de tu mejor forma. A mantener y afinar." };
  if (ratio >= 0.65) return { momento: "manteniendo", etiqueta: "Manteniendo", velocidad: 1.06,
    nota: "Sostienes buena parte de tu forma. Progresión moderada." };
  return { momento: "reconstruyendo", etiqueta: "Reconstruyendo", velocidad: 1.12,
    nota: "Tienes experiencia y fondo; vuelves a tu nivel más rápido que quien empieza de cero." };
}

// ---- Curva de volumen ondulante (ciclo 3:1) ----
export function factorVolumenSemana(semanaEnCiclo: number): number {
  const f = [1.00, 1.07, 1.12, 0.65]; // base, +7%, pico, descarga
  return f[semanaEnCiclo % 4];
}

// ---- Plantilla de días con rotación de estímulos ----
function familiaCalidadRotada(semanaIdx: number): Familia {
  const rot = semanaIdx % 3;
  return rot === 1 ? "cuestas" : rot === 2 ? "intervalos" : "tempo";
}

// Familias "duras" que no deben ir en días calendario consecutivos
const DURAS = new Set<Familia>(["tempo", "intervalos", "cuestas"]);

// Cuántas sesiones de calidad/cuestas según nº de días entrenados
function numDuros(nDias: number): number {
  if (nDias <= 2) return 1;
  if (nDias <= 4) return 1;
  if (nDias <= 5) return 2;
  return 2;
}

// Índice calendario (0=lunes..6=domingo) para saber si dos días son consecutivos
function idxCal(d: DiaSemana): number { return DOW.indexOf(d); }
function consecutivos(a: DiaSemana, b: DiaSemana): boolean {
  return Math.abs(idxCal(a) - idxCal(b)) === 1;
}

// ============================================================================
// VALIDACIÓN DE LA CONFIGURACIÓN
// ----------------------------------------------------------------------------
// Un plan mal configurado (p.ej. `diasEntreno` ausente porque el documento de
// Firestore quedó a medio escribir) reventaba el motor con un TypeError opaco.
// El motor debe fallar de forma EXPLÍCITA y auditable, nunca con un crash.
// El llamador (generatePlan) traduce esto a un mensaje útil para el atleta.
// ============================================================================

export class ConfigInvalidaError extends Error {
  constructor(public readonly motivo: string) {
    super(motivo);
    this.name = "ConfigInvalidaError";
  }
}

/**
 * Verifica que la configuración del plan es utilizable por el motor.
 * Devuelve un mensaje de error legible, o null si todo está bien.
 * No lanza: el llamador decide qué hacer con el problema.
 */
export function validarPlanConfig(config: unknown): string | null {
  if (!config || typeof config !== "object") {
    return "No encontramos tu configuración de plan.";
  }
  const c = config as Partial<PlanConfig>;

  const errObjetivo = validarObjetivo(c.objetivo);
  if (errObjetivo) {
    return errObjetivo;
  }
  const disp = c.disponibilidad;
  if (!disp || typeof disp !== "object") {
    return "Falta tu disponibilidad. Configura tus días de entreno.";
  }

  const dias = disp.diasEntreno;
  if (!Array.isArray(dias) || dias.length === 0) {
    return "No tienes días de entreno configurados. Elige al menos 2 días y guarda tu plan.";
  }
  if (dias.length < 2) {
    return "Necesitas elegir al menos 2 días de entreno.";
  }
  const invalidos = dias.filter((d) => !DOW.includes(d as DiaSemana));
  if (invalidos.length) {
    return `Hay días de entreno inválidos (${invalidos.join(", ")}). Configura tu plan de nuevo.`;
  }

  if (!disp.diaLargo || !DOW.includes(disp.diaLargo)) {
    return "No elegiste tu día de tirada larga. Configura tu plan de nuevo.";
  }
  if (!dias.includes(disp.diaLargo)) {
    return "Tu día de tirada larga no está entre tus días de entreno. Configura tu plan de nuevo.";
  }

  const min = disp.minPorSesion;
  if (typeof min !== "number" || !isFinite(min) || min < 20 || min > 180) {
    return "Los minutos por sesión deben estar entre 20 y 180. Configura tu plan de nuevo.";
  }

  return null; // todo bien
}

// Asigna familias sobre los DÍAS EXACTOS elegidos por el usuario.
function asignarSemana(diasEntreno: DiaSemana[], diaLargo: DiaSemana, semanaIdx: number, objetivo?: Objetivo | null): Record<DiaSemana, Familia | null> {
  // Blindaje: el motor nunca debe reventar con un TypeError por una config rota.
  // Falla explícito y auditable; el llamador ya debería haber validado antes.
  if (!Array.isArray(diasEntreno) || diasEntreno.length === 0) {
    throw new ConfigInvalidaError("El motor recibió una lista de días de entreno vacía o inválida.");
  }
  if (!diaLargo || !DOW.includes(diaLargo)) {
    throw new ConfigInvalidaError("El motor recibió un día de tirada larga inválido.");
  }

  const semana = {} as Record<DiaSemana, Familia | null>;
  DOW.forEach((d) => (semana[d] = null));

  const dias = [...diasEntreno].filter((d) => DOW.includes(d)).sort((a, b) => idxCal(a) - idxCal(b));
  if (dias.length === 0) {
    throw new ConfigInvalidaError("Ninguno de los días de entreno recibidos es válido.");
  }
  semana[diaLargo] = "largo";

  const otros = dias.filter((d) => d !== diaLargo);
  const maxObj = maxDurosDeObjetivo(objetivo);
  const nDurosBase = numDuros(dias.length);
  const nDuros = Math.min(maxObj != null ? Math.min(nDurosBase, maxObj) : nDurosBase, otros.length);
  const calidad = seleccionarCalidad(objetivo);

  const fam: Record<string, Familia> = {};
  otros.forEach((d) => (fam[d] = "facil"));

  const ordenPorLejania = [...otros].sort((a, b) =>
    Math.abs(idxCal(b) - idxCal(diaLargo)) - Math.abs(idxCal(a) - idxCal(diaLargo))
  );
  const duros: DiaSemana[] = [];
  for (const d of ordenPorLejania) {
    if (duros.length >= nDuros) break;
    const chocaConDuro = duros.some((x) => consecutivos(x, d));
    const chocaConLargo = consecutivos(d, diaLargo);
    if (!chocaConDuro && !chocaConLargo) duros.push(d);
  }
  if (duros.length < nDuros) {
    for (const d of ordenPorLejania) {
      if (duros.length >= nDuros) break;
      if (!duros.includes(d) && !duros.some((x) => consecutivos(x, d))) duros.push(d);
    }
  }
  // 1er duro: la calidad prioritaria del objetivo. 2do duro (si hay): la mejor
  // OTRA calidad permitida (variedad sin rotar por calendario).
  const segundaCalidad = seleccionarCalidad(objetivo, [calidad]);
  duros.forEach((d, i) => { fam[d] = i === 0 ? calidad : segundaCalidad; });

  otros.forEach((d) => (semana[d] = fam[d]));
  return semana;
}

// ---- Traducir familia a entreno estructurado (calentamiento + ejecución + enfriamiento) ----
function ppm(z: [number, number]): string { return `${z[0]}-${z[1]} ppm`; }

/**
 * Reparte el tiempo de la sesión. Calentamiento y enfriamiento son proporcionales
 * y NO se ven afectados por el readiness: siempre hay que calentar y enfriar.
 */
export function escala(minSesion: number) {
  const calMin = Math.min(15, Math.max(8, Math.round(minSesion * 0.25)));
  const enfMin = Math.min(10, Math.max(5, Math.round(minSesion * 0.18)));
  const dispTrabajo = Math.max(minSesion - calMin - enfMin, 8);
  return { calMin, enfMin, dispTrabajo };
}

/**
 * (1) DENSIDAD — primera palanca. Alarga la recuperación entre repeticiones.
 * Mantiene el estímulo del bloque de trabajo bajando el coste de fatiga.
 */
function recAjustada(recBase: number, escalas: EscalasPrescripcion): number {
  return Math.round(recBase * escalas.densidad * 10) / 10;
}

/**
 * (2) VOLUMEN — segunda palanca. Recorta repeticiones. Nunca baja de 1
 * (si hubiera que llegar a 0, la sesión ya sería un rodaje: soloRodajeSuave).
 */
function repsAjustadas(repsBase: number, escalas: EscalasPrescripcion): number {
  return Math.max(1, Math.round(repsBase * escalas.volumen));
}

/**
 * (3) INTENSIDAD — última palanca, con LÍMITE FISIOLÓGICO DURO.
 * El ritmo de umbral nunca cede más de 5 s/km respecto al ETP: por encima de
 * eso, el entreno deja de ser de umbral y pasa a ser otra cosa.
 */
function paceAjustado(paceSegKm: number, escalas: EscalasPrescripcion): number {
  const delta = Math.min(escalas.intensidadSegPorKm, LIMITE_TEMPO_SEG_KM);
  return paceSegKm + delta;   // más segundos = más lento
}

/**
 * Zonas de ritmo AJUSTADAS por readiness, para el texto que ve el atleta.
 *
 * CRÍTICO: el texto de la app y los bloques que van al reloj deben coincidir.
 * Si la app dice "a 5:50/km" y el Garmin pide 5:53, el atleta pierde la confianza
 * en el producto. Ambos salen de aquí.
 *
 * Z1 y Z2 NO se ajustan: son zonas gobernadas por FC, no por ritmo.
 */
/**
 * PRESCRIPCIÓN GRADUAL POR CONFIANZA (corrección del fisiólogo).
 *
 * «El motor dice "no estoy seguro de tu umbral" (21%), pero luego prescribe
 *  6:10/km como si lo estuviera. Cuando la confianza es baja, el entrenamiento
 *  no debería depender del ritmo, sino de FC y RPE.»
 *
 * Predicábamos honestidad y luego dábamos ritmos exactos. Contradictorio.
 * Ahora el ritmo pierde peso conforme baja la confianza:
 *   >70% ritmo · 50-70% ritmo+FC límite · 30-50% FC+RPE · <30% solo FC/RPE
 */
function textoEjecucion(
  familia: string, cabecera: string, zr: ZonasRitmo | null, zonas: Zonas,
  zIni: "Z1"|"Z2"|"Z3"|"Z4"|"Z5", zFin: "Z1"|"Z2"|"Z3"|"Z4"|"Z5",
  confidence: number | null,
  sesgoInfraestimacion = false,
): string {
  // UNIFICADO (coach jul 2026): una sola escalera de estrategia, no dos
  // sistemas con cortes distintos. El Nivel 4 (PQ<30% + sesgo detectado)
  // degrada el pace a orientativo y gobierna por FC/RPE.
  const p = estrategiaPrescripcion(confidence, sesgoInfraestimacion);
  // BUG CORREGIDO (jul 2026): ppm() devuelve un RANGO ("135-147 ppm"), no un
  // valor. Concatenar dos rangos producia "135-147 ppm a 149-155 ppm", ambiguo
  // para el atleta. En Nivel 3-4 la FC es la GUIA PRINCIPAL, asi que la
  // ambiguedad rompe la prescripcion. Correcto: un solo rango continuo desde
  // el minimo de la zona inicial hasta el maximo de la zona final.
  const fcTxt = `${zonas[zIni][0]}-${zonas[zFin][1]} ppm`;
  const ritmoTxt = zr ? `${zr[zIni]}-${zr[zFin]}/km` : "";
  const rpe = RPE_POR_FAMILIA[familia];

  if (p.modo === "ritmo") {
    return `${cabecera} en ${zIni}-${zFin}${ritmoTxt ? ` a ${ritmoTxt}` : ""} (${fcTxt})`;
  }
  if (p.modo === "ritmo_con_fc") {
    return `${cabecera} en ${zIni}-${zFin}${ritmoTxt ? ` a ${ritmoTxt}` : ""}, sin pasar de ${ppm(zonas[zFin])}`;
  }
  if (p.modo === "fc_rpe") {
    return `${cabecera} a ${fcTxt}${rpe ? ` · RPE ${rpe}/10` : ""}` +
      (ritmoTxt ? ` (ritmo aprox. ${ritmoTxt})` : "");
  }
  // Muy baja confianza: sin ritmo. Darlo sería falsa precisión.
  return `${cabecera} a ${fcTxt}${rpe ? ` · RPE ${rpe}/10` : ""}`;
}

function zonasRitmoAjustadas(
  umbralSegPorKm: number, escalas: EscalasPrescripcion,
): ZonasRitmo {
  // Z3 pasó de 1.08 a 1.03 (jul 2026). CAUSA: el tempo se prescribe en Z3-Z4,
  // y con Z3=1.08 el rango quedaba 8% MÁS LENTO que el ETP en su extremo bajo
  // (ETP 5:47 -> tempo 6:15-5:47, centro ~6:01 = 14 s/km bajo el umbral).
  // Fisiológicamente eso ya no es umbral: el trabajo de umbral (MLSS) se hace
  // entre ~95-102% de la velocidad umbral, no 8% por debajo. Con Z3=1.03 el
  // rango queda 5:47-5:58, coherente con el criterio IR 0.98-1.00 que el coach
  // validó en prescripcion.ts. Reportado por dos atletas independientes
  // (Juan y Angie): "los ritmos prescritos son lentos".
  const f = { Z1: 1.27, Z2: 1.18, Z3: 1.03, Z4: 1.00, Z5: 0.94 };
  const aj = (z: keyof typeof f) => {
    const base = umbralSegPorKm * f[z];
    // Solo las zonas de calidad (Z3-Z5) ceden ritmo. Z1/Z2 las gobierna la FC.
    return (z === "Z1" || z === "Z2") ? base : paceAjustado(base, escalas);
  };
  return {
    Z1: fmtPace(aj("Z1")), Z2: fmtPace(aj("Z2")), Z3: fmtPace(aj("Z3")),
    Z4: fmtPace(aj("Z4")), Z5: fmtPace(aj("Z5")),
  };
}

const repsTempo = (d: number) => Math.max(2, Math.min(5, Math.floor(d / 10)));
const repsInter = (d: number) => Math.max(3, Math.min(7, Math.floor(d / 5.5)));
const repsCuest = (d: number) => Math.max(6, Math.min(12, Math.floor(d / 2.5)));

/**
 * Construye bloques estructurados (pasos con ritmo) por familia.
 * `minSesion` es la duración BASE; `margen` ajusta solo cal/enf.
 * `dur` se usa para la tirada larga (que está EXENTA del margen).
 */
function bloquesPara(
  familia: Familia, minSesion: number, dur: number, umbral: number | null,
  escalas: EscalasPrescripcion,
  /**
   * ADAPTIVE CONTROLLER (Skill 6): true cuando la escalera del coach esta en
   * Nivel 3-4 (PQ<30% o sesgo de infraestimacion). El ritmo no es referencia
   * confiable: el trabajo se gobierna por FC. Recuperacion sigue en pace
   * (la FC tarda en bajar; el ritmo suave es mas practico como referencia).
   */
  trabajoPorHR = false,
): BloquePasos[] | undefined {
  if (!umbral || umbral <= 0) return undefined; // sin umbral, export usará HR (fallback en formatter)
  const P = (z: keyof typeof PACE_F) => paceSeg(umbral, z);
  const cal = (min: number): Paso => ({ tipo: "calentamiento", durMin: min, paceMinSegKm: P("Z1"), paceMaxSegKm: P("Z2") });
  const enf = (min: number): Paso => ({ tipo: "enfriamiento", durMin: min, paceMinSegKm: P("Z2"), paceMaxSegKm: P("Z1") });
  const rec = (min: number): Paso => ({ tipo: "recuperacion", durMin: min, paceMinSegKm: P("REC") });

  const { calMin, enfMin, dispTrabajo } = escala(minSesion);

  // Readiness < 40: la sesión de calidad se degrada a rodaje suave gobernado por FC.
  if (escalas.soloRodajeSuave && familia !== "facil" && familia !== "largo") {
    const durRodaje = Math.max(Math.round(minSesion * escalas.volumen), 20);
    return [
      { reps: 1, pasos: [cal(5)] },
      { reps: 1, pasos: [{ tipo: "trabajo", durMin: Math.max(durRodaje - 10, 12), paceMinSegKm: P("Z2") }] },
      { reps: 1, pasos: [enf(5)] },
    ];
  }

  switch (familia) {
    case "facil": {
      // Rodaje: solo volumen. Nunca se toca el ritmo (Z2 lo gobierna la FC).
      const central = Math.max(Math.round((minSesion - 10) * escalas.volumen), 15);
      return [
        { reps: 1, pasos: [cal(5)] },
        { reps: 1, pasos: [{ tipo: "trabajo", durMin: central, paceMinSegKm: P("Z2") }] },
        { reps: 1, pasos: [enf(5)] },
      ];
    }
    case "largo": {
      // `dur` YA viene ajustada por construirEntreno (volumen + capacidad
      // demostrada). Re-aplicar escalas.volumen aquí recortaba dos veces: una
      // tirada de 81 min acababa en 41. Ese era el bug.
      const durAjustada = Math.max(Math.min(dur, TIRADA_LARGA_MAX_MIN), 25);
      return [
        { reps: 1, pasos: [{ tipo: "rampa", durMin: 10, paceMinSegKm: P("Z1"), paceMaxSegKm: P("Z2") }] },
        { reps: 1, pasos: [{ tipo: "trabajo", durMin: Math.max(durAjustada - 15, 12), paceMinSegKm: P("Z2") }] },
        { reps: 1, pasos: [enf(5)] },
      ];
    }
    case "tempo": {
      // (2) volumen -> reps ; (1) densidad -> recuperación ; (3) intensidad -> ritmo
      const reps = repsAjustadas(repsTempo(dispTrabajo), escalas);
      return [
        { reps: 1, pasos: [cal(calMin)] },
        { reps, pasos: [
          { tipo: "trabajo", durMin: 8,
            paceMinSegKm: paceAjustado(P("Z3"), escalas),
            paceMaxSegKm: paceAjustado(P("Z4"), escalas),
            ...(trabajoPorHR ? { controlador: "hr" as const, zonaHR: "Z4" as const } : {}) },
          rec(recAjustada(2, escalas)),
        ]},
        { reps: 1, pasos: [enf(enfMin)] },
      ];
    }
    case "intervalos": {
      // VO₂: si el readiness no permite alta intensidad, ya se degradó arriba.
      const reps = repsAjustadas(repsInter(dispTrabajo), escalas);
      return [
        { reps: 1, pasos: [cal(calMin)] },
        { reps, pasos: [
          { tipo: "trabajo", durMin: 3,
            paceMinSegKm: paceAjustado(P("Z4"), escalas),
            paceMaxSegKm: paceAjustado(P("Z5"), escalas),
            ...(trabajoPorHR ? { controlador: "hr" as const, zonaHR: "Z5" as const } : {}) },
          rec(recAjustada(2.5, escalas)),
        ]},
        { reps: 1, pasos: [enf(enfMin)] },
      ];
    }
    case "cuestas": {
      const reps = repsAjustadas(repsCuest(dispTrabajo), escalas);
      return [
        { reps: 1, pasos: [cal(calMin)] },
        { reps, pasos: [
          { tipo: "trabajo", durMin: 1,
            paceMinSegKm: paceAjustado(P("Z4"), escalas),
            paceMaxSegKm: paceAjustado(P("Z5"), escalas) },
          rec(recAjustada(1.5, escalas)),
        ]},
        { reps: 1, pasos: [enf(enfMin)] },
      ];
    }
    default:
      return undefined;
  }
}

/** Duración real total (min) de una lista de bloques. */
function durTotal(bloques?: BloquePasos[]): number | null {
  if (!bloques || !bloques.length) return null;
  let t = 0;
  for (const b of bloques) t += b.reps * b.pasos.reduce((a, p) => a + p.durMin, 0);
  return Math.round(t);
}

/**
 * Deriva los minutos de TRABAJO de calidad de una sesion (para el objetivo tecnico
 * de la prescripcion). Tempo/intervalos/cuestas: del texto de ejecucion (reps x min).
 * Facil/largo: la duracion central en Z2.
 */
function minutosDeTrabajoSesion(sesion: Omit<EntrenoDia, "dia">): number {
  const eje = sesion.estructura?.ejecucion || "";
  // Buscar patron "N x M min" (tempo/intervalos/cuestas)
  const m = eje.match(/(\d+)\s*x\s*(\d+)\s*min/i);
  if (m) return parseInt(m[1], 10) * parseInt(m[2], 10);
  // Facil/largo: aproximar por duracion menos cal/enf tipicos
  if (sesion.familia === "largo" || sesion.familia === "facil") {
    return Math.max(sesion.duracionMin - 15, 10);
  }
  return sesion.duracionMin;
}

/**
 * Envoltura de construirEntrenoBase que adjunta la PRESCRIPCION (Fase 3).
 * No toca la logica del switch; solo suma el ritmo-como-prediccion encima.
 */
function construirEntreno(
  familia: Familia, minSesion: number, zonas: Zonas, zr: ZonasRitmo | null,
  umbral: number | null, escalas: EscalasPrescripcion,
  volumenMinimoLargoMin: number | null = null,
  evidenceConfidence: number | null = null,
  sesgoInfraestimacion = false,
): Omit<EntrenoDia, "dia"> {
  const sesion = construirEntrenoBase(
    familia, minSesion, zonas, zr, umbral, escalas, volumenMinimoLargoMin,
    evidenceConfidence, sesgoInfraestimacion,
  );
  if (sesion.familia !== "descanso") {
    const minTrabajo = minutosDeTrabajoSesion(sesion);
    sesion.guiaRitmo = calcularPrescripcion(
      sesion.familia, umbral, evidenceConfidence ?? 1.0, minTrabajo,
    );
  }
  return sesion;
}

function construirEntrenoBase(
  familia: Familia, minSesion: number, zonas: Zonas, zr: ZonasRitmo | null,
  umbral: number | null, escalas: EscalasPrescripcion,
  volumenMinimoLargoMin: number | null = null,
  evidenceConfidence: number | null = null,
  sesgoInfraestimacion = false,
): Omit<EntrenoDia, "dia"> {
  const pace = (z: keyof ZonasRitmo) => zr ? ` a ${zr[z]}/km` : "";
  const { calMin, enfMin, dispTrabajo } = escala(minSesion);
  // El error más común en corredores recreativos es correr los días fáciles
  // demasiado rápido. El número que se muestra es un TECHO (Z2 gobernado por
  // FC, nunca el objetivo a alcanzar) — decirlo así, no solo mostrar el pace,
  // evita que se lea como una meta a cumplir.
  const LIMITE_FACIL = "ritmo conversacional — no más rápido; es un límite, no la meta";

  // Readiness < 40: la sesión de calidad se convierte en rodaje suave.
  if (escalas.soloRodajeSuave && familia !== "facil" && familia !== "largo") {
    const durRodaje = Math.max(Math.round(minSesion * escalas.volumen), 20);
    const bl = bloquesPara(familia, minSesion, durRodaje, umbral, escalas);
    return { familia, titulo: "Threshold - Rodaje de Recuperación", duracionMin: durTotal(bl) ?? durRodaje, zona: "Z2",
      estructura: { calentamiento: "5 min muy suave",
        ejecucion: `${Math.max(durRodaje-10,12)} min en Z2 (${ppm(zonas.Z2)}) — hoy toca recuperar, no desarrollar; ${LIMITE_FACIL}`,
        enfriamiento: "5 min caminando" },
      bloques: bl,
      tssEstimado: Math.round(durRodaje * 0.7) };
  }

  switch (familia) {
    case "facil": {
      const central = Math.max(Math.round((minSesion - 10) * escalas.volumen), 15);
      const bl = bloquesPara("facil", minSesion, minSesion, umbral, escalas);
      return { familia, titulo: "Threshold - Rodaje Fácil", duracionMin: durTotal(bl) ?? (central + 10), zona: "Z2",
        estructura: { calentamiento: "5 min Z1 muy suave",
          ejecucion: `${central} min en Z2 (${ppm(zonas.Z2)})${pace("Z2")}, ${LIMITE_FACIL}`,
          enfriamiento: "5 min caminando" },
        bloques: bl,
        tssEstimado: Math.round((central + 10) * 0.9) };
    }
    case "largo": {
      // Se ajusta en volumen, nunca en intensidad (Z2 lo gobierna la FC).
      // Tope duro de 2 h: sin un objetivo de carrera, no hay razón fisiológica
      // para pasar de ahí.
      const durBase = Math.min(Math.round(minSesion * 1.6), TIRADA_LARGA_MAX_MIN);
      let dur = Math.max(Math.round(durBase * escalas.volumen), 25);

      // LÍMITE INFERIOR por CAPACIDAD DEMOSTRADA. El fisiólogo, comparando el
      // plan contra Garmin: «No tiene sentido fisiológico que la tirada
      // siguiente sea de 32 minutos cuando el atleta acaba de hacer 17 km.»
      // Excepción: si el readiness manda recuperación, el descanso gobierna.
      if (volumenMinimoLargoMin && !escalas.soloRodajeSuave) {
        // El piso ya viene ajustado por factorVol desde generarSemana (baja en
        // semana de descarga). Aquí solo se aplica como límite inferior.
        dur = Math.max(dur, Math.min(volumenMinimoLargoMin, TIRADA_LARGA_MAX_MIN));
      }
      const bl = bloquesPara("largo", minSesion, dur, umbral, escalas);
      return { familia, titulo: "Threshold - Tirada Larga", duracionMin: durTotal(bl) ?? dur, zona: "Z2",
        estructura: { calentamiento: "10 min Z1-Z2",
          ejecucion: `${Math.max(dur-15,12)} min en Z2 (${ppm(zonas.Z2)})${pace("Z2")}, ${LIMITE_FACIL}`,
          enfriamiento: "5 min suave" },
        bloques: bl,
        tssEstimado: Math.round(dur * 1.0) };
    }
    case "tempo": {
      const reps = repsAjustadas(repsTempo(dispTrabajo), escalas);
      const recMin = recAjustada(2, escalas);
      const nivelEstrat = estrategiaPrescripcion(evidenceConfidence, sesgoInfraestimacion).nivel;
      const bl = bloquesPara("tempo", minSesion, minSesion, umbral, escalas, nivelEstrat >= 3);
      const zrTxt = zr ? ` a ${zr.Z3}-${zr.Z4}/km` : "";
      return { familia, titulo: "Threshold - Tempo / Umbral",
        duracionMin: durTotal(bl) ?? (calMin + reps * (8 + recMin) + enfMin), zona: "Z3-Z4",
        estructura: { calentamiento: `${calMin} min progresivo hasta Z2`,
          ejecucion: textoEjecucion("tempo", `${reps} x 8 min`, zr, zonas, "Z3", "Z4", evidenceConfidence, sesgoInfraestimacion)
            + `, rec ${recMin} min suave`,
          enfriamiento: `${enfMin} min Z1` },
        bloques: bl,
        tssEstimado: Math.round(minSesion * 1.3 * escalas.volumen) };
    }
    case "intervalos": {
      const reps = repsAjustadas(repsInter(dispTrabajo), escalas);
      const recMin = recAjustada(2.5, escalas);
      const nivelEstratI = estrategiaPrescripcion(evidenceConfidence, sesgoInfraestimacion).nivel;
      const bl = bloquesPara("intervalos", minSesion, minSesion, umbral, escalas, nivelEstratI >= 3);
      return { familia, titulo: "Threshold - Intervalos VO2",
        duracionMin: durTotal(bl) ?? Math.round(calMin + reps * (3 + recMin) + enfMin), zona: "Z5",
        estructura: { calentamiento: `${calMin} min con 3 rectas progresivas`,
          ejecucion: textoEjecucion("intervalos", `${reps} x 3 min`, zr, zonas, "Z4", "Z5", evidenceConfidence, sesgoInfraestimacion)
            + `, rec ${recMin} min trote`,
          enfriamiento: `${enfMin} min Z1` },
        bloques: bl,
        tssEstimado: Math.round(minSesion * 1.5 * escalas.volumen) };
    }
    case "cuestas": {
      const reps = repsAjustadas(repsCuest(dispTrabajo), escalas);
      const recMin = recAjustada(1.5, escalas);
      const bl = bloquesPara("cuestas", minSesion, minSesion, umbral, escalas);
      return { familia, titulo: "Threshold - Cuestas",
        duracionMin: durTotal(bl) ?? Math.round(calMin + reps * (1 + recMin) + enfMin), zona: "Z4-Z5",
        estructura: { calentamiento: `${calMin} min llano Z1-Z2`,
          ejecucion: `${reps} x 1 min cuesta arriba fuerte (${ppm(zonas.Z4)}+)`
            + `${(evidenceConfidence ?? 1) <= 0.5 ? ` · RPE ${RPE_POR_FAMILIA.cuestas}/10` : ""}, baja trotando`,
          enfriamiento: `${enfMin} min suave` },
        bloques: bl,
        tssEstimado: Math.round(minSesion * 1.4 * escalas.volumen) };
    }
    default:
      return { familia: "descanso", titulo: "Descanso", duracionMin: 0, zona: "-", estructura: {}, tssEstimado: 0 };
  }
}

// ---- GENERADOR PRINCIPAL: una semana ----
export function generarSemana(params: {
  ctlActual: number; ctlPico: number; fcmax: number; config: PlanConfig; semanaIdx: number;
  umbralSegPorKm?: number | null;
  tsb?: number | null;
  /** CAPACIDAD DEMOSTRADA: la tirada larga nunca baja de aquí (min). */
  volumenMinimoLargoMin?: number | null;
  /** Confianza en el ETP: decide si se prescribe por ritmo, FC o RPE. */
  evidenceConfidence?: number | null;
  /**
   * ¿incertidumbre.ts detectó una posible INFRAESTIMACIÓN del ETP?
   * Regla del coach: el motor NO corrige el ETP por esto; cambia la ESTRATEGIA
   * de prescripción (Nivel 4: RPE+FC, pace orientativo, priorizar recalibración).
   */
  sesgoInfraestimacion?: boolean;
}): SemanaPlan {
  const { ctlActual, ctlPico, fcmax, config, semanaIdx, umbralSegPorKm, tsb,
          volumenMinimoLargoMin, evidenceConfidence, sesgoInfraestimacion } = params;
  const mom = momentoEntrenamiento(ctlActual, ctlPico);
  const cap = capacidadDesdePico(ctlPico);
  const zonas = zonasDesdeFCmax(fcmax);
  const factorVol = factorVolumenSemana(semanaIdx % 4);

  // min base del usuario, con techo de su capacidad, modulado por la curva de volumen
  const minBase = Math.min(config.disponibilidad.minPorSesion, cap.techoMin);
  const minSesion = Math.round(minBase * factorVol);

  // Escalas de prescripción por READINESS. Solo se aplican a la semana 1:
  // el readiness es de hoy y no predice el estado dentro de tres semanas.
  const escalas = escalasDeSemana(semanaIdx, tsb, ctlActual);

  // Las zonas de ritmo del TEXTO deben salir de las MISMAS escalas que los bloques,
  // o la app mostraría un ritmo distinto al que recibe el reloj.
  const zr = (umbralSegPorKm && umbralSegPorKm > 0)
    ? zonasRitmoAjustadas(umbralSegPorKm, escalas)
    : null;

  const asign = asignarSemana(config.disponibilidad.diasEntreno, config.disponibilidad.diaLargo, semanaIdx, config.objetivo);

  const dias: EntrenoDia[] = DOW.map((d) => {
    const fam = asign[d];
    if (!fam) return { dia: d, familia: "descanso", titulo: "Descanso", duracionMin: 0, zona: "-", estructura: {}, tssEstimado: 0 };
    return { dia: d, ...construirEntreno(fam, minSesion, zonas, zr,
      (umbralSegPorKm && umbralSegPorKm > 0) ? umbralSegPorKm : null, escalas,
      // El piso de capacidad demostrada escala con la curva de volumen: en
      // semana de descarga (factorVol 0.65) el piso baja igual que el resto,
      // para que la tirada larga de descarga SÍ se reduzca. Sin esto, el piso
      // fijo anulaba la descarga (la tirada quedaba clavada en el máximo).
      (volumenMinimoLargoMin != null ? Math.round(volumenMinimoLargoMin * factorVol) : null),
      evidenceConfidence ?? null, sesgoInfraestimacion ?? false) };
  });

  return { semanaIdx, momento: mom, etiqueta: mom.etiqueta,
    esDescarga: (semanaIdx % 4) === 3, factorVolumen: factorVol, dias };
}

// ---- Generar bloque de N semanas ----
export function generarBloque(params: {
  ctlActual: number; ctlPico: number; fcmax: number; config: PlanConfig; numSemanas: number;
  umbralSegPorKm?: number | null;
  tsb?: number | null;
  /** CAPACIDAD DEMOSTRADA: la tirada larga nunca baja de aquí (min). */
  volumenMinimoLargoMin?: number | null;
  /** Confianza en el ETP: decide ritmo vs FC vs RPE. */
  evidenceConfidence?: number | null;
  /** ¿Se detectó posible infraestimación del ETP? (Nivel 4 del coach) */
  sesgoInfraestimacion?: boolean;
}): SemanaPlan[] {
  const out: SemanaPlan[] = [];
  for (let s = 0; s < params.numSemanas; s++) {
    out.push(generarSemana({ ...params, semanaIdx: s }));
  }
  return out;
}