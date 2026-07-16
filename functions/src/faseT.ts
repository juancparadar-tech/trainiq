/**
 * TrainIQ — Orquestador de la Fase T (para index.ts)
 * ============================================================================
 * Reúne el motor de sesiones y lo conecta con Firestore y Strava. Expone dos
 * operaciones que index.ts invoca desde las Cloud Functions:
 *
 *   computeStateT()  — el corazón. Al abrir la app:
 *                        1. empareja sesiones pendientes con Strava
 *                        2. marca ejecutadas / saltadas
 *                        3. analiza cada ejecución (Evidence Score, ETP)
 *                        4. genera semanas faltantes (ventana rodante)
 *                      Idempotente: una sesión ya analizada no se reprocesa.
 *
 *   generarPlanT()   — primera generación / regeneración limpia. Escribe
 *                      sesiones individuales, no un blob.
 *
 * DECISIONES DE PRODUCTO (del atleta):
 *   - Regeneración limpia: no se migra el blob viejo.
 *   - ETP inmediato solo para clase A/B (carrera/test). Clase C se acumula para
 *     el recálculo semanal, para que los ritmos no bailen cada día.
 *   - Streams guardados solo para sesiones de calidad y tiradas largas.
 */

import { getFirestore } from "firebase-admin/firestore";
import {
  Sesion, PlanRodante, isoDay, mondayOf, semanasFaltantes, debeRecalcularETP,
  estaCongelada, fechaDeSesion, DIAS_MEMORIA, fueraDeMemoria, diasEntre,
} from "./sesiones";
import {
  construirSesiones, buscarEjecucion, aEjecucion, nuevoEstado, analizarSesion,
  SemanaGenerada, ActividadStrava, ContextoMotor,
} from "./motorSesiones";
import { HrVelStream } from "./strava/client";

const db = getFirestore();

// ============================================================================
// LECTURA / ESCRITURA DE SESIONES
// ============================================================================

async function leerSesiones(uid: string, desde: string, hasta: string): Promise<Map<string, Sesion>> {
  const snap = await db.collection(`users/${uid}/sessions`)
    .where("fecha", ">=", desde).where("fecha", "<=", hasta).get();
  const m = new Map<string, Sesion>();
  snap.forEach((d) => m.set(d.id, d.data() as Sesion));
  return m;
}

async function escribirSesiones(uid: string, sesiones: Sesion[]): Promise<void> {
  // Firestore limita a 500 escrituras por batch. Aquí nunca hay tantas, pero
  // dividimos por seguridad.
  const chunks: Sesion[][] = [];
  for (let i = 0; i < sesiones.length; i += 400) chunks.push(sesiones.slice(i, i + 400));
  for (const chunk of chunks) {
    const batch = db.batch();
    for (const s of chunk) {
      batch.set(db.doc(`users/${uid}/sessions/${s.fecha}`), s, { merge: true });
    }
    await batch.commit();
  }
}

// ============================================================================
// MATCHING + ANÁLISIS (idempotente)
// ============================================================================

export interface DepsStrava {
  /** Trae los streams (hr/vel/time) de una actividad, o null si no hay. */
  traerStream: (activityId: string) => Promise<HrVelStream | null>;
}

/** ¿Vale la pena guardar los streams de esta sesión? Solo calidad y fondos. */
function guardarStreamDe(familia: string): boolean {
  return ["tempo", "intervalos", "cuestas", "test", "largo"].includes(familia);
}

/**
 * Empareja las sesiones pendientes con actividades de Strava, marca su estado,
 * y analiza las recién ejecutadas. Devuelve el ajuste de ETP acumulado.
 */
export async function procesarEjecuciones(
  uid: string,
  sesiones: Map<string, Sesion>,
  actividades: ActividadStrava[],
  etpActual: number | null,
  fcMax: number | null,
  deps: DepsStrava,
  hoy: string,
): Promise<{
  actualizadas: Sesion[];
  ajusteInmediatoETP: number | null;   // solo clases A/B
  huboEvidenciaCalidad: boolean;        // clase C: dispara recálculo semanal
}> {
  const ahora = Date.now();
  const actualizadas: Sesion[] = [];
  const yaUsadas = new Set<string>();

  // Actividades ya vinculadas a una sesión ejecutada no se reutilizan.
  for (const s of sesiones.values()) {
    if (s.ejecucion?.stravaId) yaUsadas.add(s.ejecucion.stravaId);
  }

  let ajusteInmediato: number | null = null;
  let huboCalidad = false;

  // Orden cronológico: procesar las más antiguas primero.
  const ordenadas = [...sesiones.values()].sort((a, b) => a.fecha.localeCompare(b.fecha));

  for (const sesion of ordenadas) {
    // Ya resuelta (ejecutada/saltada/descanso): no reprocesar. IDEMPOTENCIA.
    if (sesion.estado === "ejecutada" || sesion.estado === "saltada" || sesion.estado === "descanso") {
      continue;
    }

    const match = buscarEjecucion(sesion, actividades, yaUsadas);

    if (match) {
      yaUsadas.add(match.id);

      // Streams solo para sesiones de calidad y fondos.
      const quiereStream = guardarStreamDe(sesion.prescripcion.familia);
      const stream = quiereStream ? await deps.traerStream(match.id) : null;

      const ejecucion = aEjecucion(match, stream !== null);
      sesion.ejecucion = ejecucion;
      sesion.estado = "ejecutada";

      // Guardar el stream (memoria 60 días) para superponer en la gráfica.
      if (stream) {
        await db.doc(`users/${uid}/streams/${match.id}`).set({
          stravaId: match.id, fecha: match.fecha,
          hr: stream.hr, velMs: stream.velMs, timeS: stream.timeS, n: stream.n,
          guardadoEn: ahora,
        });
      }

      // ANÁLISIS: el motor lee la sesión.
      const res = analizarSesion(sesion, ejecucion, stream, etpActual, fcMax, null);
      sesion.analisis = res.analisis;

      // ¿Ajusta el ETP? Clase A/B inmediato; C se acumula para el semanal.
      if (res.ajusteETP && res.ajusteETP.cambioSegKm !== 0 && res.clasificacion) {
        const clase = res.clasificacion.clase;
        if (clase === "A" || clase === "B") {
          ajusteInmediato = res.ajusteETP.etpNuevo;   // libre, se aplica ya
        } else if (clase === "C") {
          huboCalidad = true;   // dispara recálculo semanal del ETP
        }
      }

      actualizadas.push(sesion);
    } else {
      // ¿Ya se puede dar por saltada?
      const est = nuevoEstado(sesion, null, ahora);
      if (est === "saltada") {
        sesion.estado = "saltada";
        actualizadas.push(sesion);
      }
    }
  }

  return { actualizadas, ajusteInmediatoETP: ajusteInmediato, huboEvidenciaCalidad: huboCalidad };
}

// ============================================================================
// GENERACIÓN DE SEMANAS FALTANTES (ventana rodante)
// ============================================================================

/**
 * Genera las semanas que falten para mantener la ventana de 4 hacia adelante.
 * `generarSemanas` es una función que produce N semanas del planner a partir de
 * un índice global (la inyecta index.ts, que tiene acceso al planner y al ctx).
 */
export async function mantenerVentana(
  uid: string,
  plan: PlanRodante,
  hoy: string,
  ctx: ContextoMotor,
  generarSemanas: (semanaIdxBase: number, n: number) => SemanaGenerada[],
): Promise<{ nuevas: Sesion[]; generadoHasta: string; proximaSemanaIdx: number }> {
  const faltan = semanasFaltantes(plan.generadoHasta, hoy);
  if (faltan <= 0) {
    return { nuevas: [], generadoHasta: plan.generadoHasta, proximaSemanaIdx: plan.proximaSemanaIdx };
  }

  const semanas = generarSemanas(plan.proximaSemanaIdx, faltan);
  const existentes = await leerSesiones(uid, hoy, "2099-12-31");
  const { nuevas } = construirSesiones(semanas, plan.inicioPlan, plan.proximaSemanaIdx, hoy, ctx, existentes);

  // Nueva frontera de generación.
  const ultimaFecha = nuevas.reduce((max, s) => (s.fecha > max ? s.fecha : max), plan.generadoHasta);

  return {
    nuevas,
    generadoHasta: ultimaFecha,
    proximaSemanaIdx: plan.proximaSemanaIdx + faltan,
  };
}

// ============================================================================
// PURGA DE MEMORIA (60 días)
// ============================================================================

export async function purgarMemoria(uid: string, hoy: string): Promise<number> {
  const limite = isoDay(new Date(new Date(hoy + "T12:00:00Z").getTime() - DIAS_MEMORIA * 86400000));
  const viejas = await db.collection(`users/${uid}/sessions`).where("fecha", "<", limite).get();
  const streams = await db.collection(`users/${uid}/streams`).where("fecha", "<", limite).get();

  let n = 0;
  const batch = db.batch();
  viejas.forEach((d) => { batch.delete(d.ref); n++; });
  streams.forEach((d) => { batch.delete(d.ref); n++; });
  if (n > 0) await batch.commit();
  return n;
}

// ============================================================================
// LECTURA PARA EL FRONTEND
// ============================================================================

/** Devuelve las sesiones de la ventana visible, ordenadas, para pintar el plan. */
export async function leerVentana(uid: string, hoy: string): Promise<Sesion[]> {
  const lunes = isoDay(mondayOf(new Date(hoy + "T12:00:00Z")));
  const fin = isoDay(new Date(new Date(lunes + "T12:00:00Z").getTime() + 28 * 86400000));
  // Incluir también la semana pasada, para ver lo ejecutado recientemente.
  const inicio = isoDay(new Date(new Date(lunes + "T12:00:00Z").getTime() - 7 * 86400000));
  const m = await leerSesiones(uid, inicio, fin);
  return [...m.values()].sort((a, b) => a.fecha.localeCompare(b.fecha));
}