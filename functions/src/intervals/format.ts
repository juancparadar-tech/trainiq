/**
 * Threshold — Mapeo EntrenoDia → formato Intervals.icu
 * ------------------------------------------------------------------
 * Traduce los BLOQUES estructurados del motor a la sintaxis de Intervals.icu
 * VALIDADA en el reloj (ver SINTAXIS_VALIDADA.md):
 *   - [dur] freeride|ramp|recovery [pace o rango] Pace
 *
 * PRESS LAP (validado manualmente en Intervals + Garmin):
 *   - Press lap 11m ramp Z2 Pace (...)   → el paso NO termina solo; espera el botón lap.
 *   La duración (11m) queda como ESTIMACIÓN para que el reloj muestre el objetivo.
 *
 * Regla acordada con el coach/atleta:
 *   - CUESTAS: calentamiento y recuperación con "Press lap".
 *       · Calentamiento: llegar a la base de la cuesta puede tomar más o menos tiempo.
 *       · Recuperación: bajar trotando no se puede medir en tiempo ni distancia.
 *   - TEMPO, INTERVALOS, FÁCIL, LARGO: tiempo fijo (se corren en circuito/plano medible).
 *   - El paso de TRABAJO siempre es de duración fija (la cuesta arriba dura lo que dura).
 *
 * Si el entreno no trae bloques (sin umbral), cae a una descripción legible.
 */
import { EntrenoDia, Paso, BloquePasos, Familia } from "../planner";
import { IntervalsEvent } from "./client";

/** Marca visible en el calendario del reloj. */
const MARCA = "Threshold - ";

/** Duración a formato Intervals: "8m", "2m30s". */
function fmtDur(min: number): string {
  const totalSec = Math.round(min * 60);
  const m = Math.floor(totalSec / 60);
  const s = totalSec % 60;
  return s === 0 ? `${m}m` : `${m}m${s}s`;
}

/** seg/km a "m:ss". */
function fmtPaceSeg(seg: number): string {
  const m = Math.floor(seg / 60);
  const s = Math.round(seg % 60);
  return `${m}:${String(s).padStart(2, "0")}`;
}

/** tipo de paso → keyword de Intervals que hace que el Garmin lea el pace. */
function keyword(tipo: Paso["tipo"]): string {
  if (tipo === "recuperacion") return "recovery";
  if (tipo === "rampa") return "ramp";
  return "freeride";
}

/**
 * ¿Este paso debe esperar el botón lap en vez de terminar por tiempo?
 * Solo en CUESTAS, y solo para calentamiento (llegar a la base) y
 * recuperación (bajar trotando). El trabajo siempre es fijo.
 */
function esperaLap(familia: Familia, tipo: Paso["tipo"]): boolean {
  if (familia !== "cuestas") return false;
  return tipo === "calentamiento" || tipo === "rampa" || tipo === "recuperacion";
}

/** Una línea de paso en sintaxis validada. */
function stepLine(p: Paso, familia: Familia): string {
  const kw = keyword(p.tipo);
  // Eje de medida: distancia si el paso la trae (validado en reloj: "3km ..."),
  // si no, tiempo como siempre. La sintaxis de pace en distancia lleva "/km".
  const porDist = typeof p.distKm === "number" && p.distKm > 0;
  const dur = porDist ? `${p.distKm}km` : fmtDur(p.durMin);
  const paceSuf = porDist ? "/km" : "";
  const lap = esperaLap(familia, p.tipo) ? "Press lap " : "";
  const min = p.paceMinSegKm, max = p.paceMaxSegKm;

  // ADAPTIVE CONTROLLER (Skill 6): si el motor decidio que este paso se gobierna
  // por FC (Nivel 3-4: PQ baja o sesgo de infraestimacion detectado), el ritmo
  // no es una referencia confiable. Sintaxis validada en el reloj: "Z3 HR".
  if (p.controlador === "hr") {
    const z = p.zonaHR
      || (p.tipo === "trabajo" ? "Z4" : p.tipo === "recuperacion" ? "Z1" : "Z2");
    return `- ${lap}${dur} ${kw} ${z} HR`;
  }

  if (min && max && min !== max) {
    // rango: lento(min, seg mayor)-rápido(max, seg menor) → "6:47-6:17"
    return `- ${lap}${dur} ${kw} ${fmtPaceSeg(min)}-${fmtPaceSeg(max)}${paceSuf} Pace`;
  }
  const pv = min || max;
  if (pv) return `- ${lap}${dur} ${kw} ${fmtPaceSeg(pv)}${paceSuf} Pace`;

  // sin pace → fallback HR por tipo
  const hz = p.tipo === "trabajo" ? "Z4" : p.tipo === "recuperacion" ? "Z1" : "Z2";
  return `- ${lap}${dur} ${kw} ${hz} HR`;
}

/** Encabezado de sección para un bloque. */
function header(b: BloquePasos): string {
  if (b.reps > 1) return `${b.reps}x`;
  const t = b.pasos[0]?.tipo;
  if (t === "calentamiento" || t === "rampa") return "Warmup";
  if (t === "enfriamiento") return "Cooldown";
  return "Main";
}

/** Descripción desde bloques estructurados (camino principal). */
function descFromBloques(bloques: BloquePasos[], familia: Familia): string {
  const lines: string[] = [];
  for (const b of bloques) {
    lines.push(header(b));
    for (const p of b.pasos) lines.push(stepLine(p, familia));
    lines.push("");
  }
  return lines.join("\n").trim();
}

/** Fallback legible si no hay bloques (sin umbral). */
function descFromProse(e: EntrenoDia): string {
  const est = e.estructura || {};
  const l: string[] = [];
  if (est.calentamiento) l.push(`Warmup\n- ${est.calentamiento}`);
  if (est.ejecucion) l.push(`Main\n- ${est.ejecucion}`);
  if (est.enfriamiento) l.push(`Cooldown\n- ${est.enfriamiento}`);
  return l.join("\n\n");
}

/**
 * Mapea un EntrenoDia + fecha a un IntervalsEvent listo para POST.
 */
export function entrenoAIntervals(e: EntrenoDia, uid: string, fechaISO: string, semanaIdx: number): IntervalsEvent {
  const description = (e.bloques && e.bloques.length)
    ? descFromBloques(e.bloques, e.familia)
    : descFromProse(e);
  // El prefijo va en el NOMBRE, no solo en el external_id: es lo único que se
  // ve en el calendario del reloj, y sin él un entreno de Threshold parece uno
  // cargado a mano.
  const titulo = e.titulo.startsWith(MARCA) ? e.titulo : `${MARCA}${e.titulo}`;

  return {
    name: titulo,
    category: "WORKOUT",
    start_date_local: `${fechaISO}T06:00:00`,
    type: "Run",
    description,
    external_id: `threshold-${uid}-w${semanaIdx}-${e.dia}`,
  };
}

/** Prefijo de external_id para encontrar/borrar todos los entrenos de un usuario. */
export function prefijoThreshold(uid: string): string {
  return `threshold-${uid}-`;
}

/**
 * Prefijo histórico (antes de renombrar la app de TrainIQ a Threshold).
 * Se mantiene solo para poder seguir borrando entrenos viejos que quedaron
 * en Intervals.icu con el external_id antiguo — sin esto quedarían huérfanos
 * y nunca se limpiarían.
 */
export function prefijoLegacyTrainIQ(uid: string): string {
  return `trainiq-${uid}-`;
}