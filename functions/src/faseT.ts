/**
 * Threshold — Orquestador de la Fase T (para index.ts)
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
import {
  decidirTest, construirTest, sesionASustituir, DecisionTest, ContextoDecision, HistorialAtleta,
} from "./testPrescrito";
import { HrVelStream, SplitMetrico } from "./strava/client";
import * as ledger from "./ledger";
import { zonasDesdeFCmax } from "./planner";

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
  /** Trae los parciales por km TAL CUAL los calculó Strava (splits_metric) --
   *  ver strava/client.ts::activitySplits. Preferido sobre reconstruir desde
   *  el stream: es la misma fuente que pinta la pantalla "Parciales" de
   *  Strava, así que no puede desalinearse de ella. */
  traerSplits: (activityId: string) => Promise<SplitMetrico[] | null>;
}

/** ¿Vale la pena guardar los streams de esta sesión? Antes solo calidad y
 *  fondos; se agrega "facil" para que cualquier sesión del plan tenga
 *  gráfica/parciales/desnivel al ejecutarse, no solo las duras. */
function guardarStreamDe(familia: string): boolean {
  return ["tempo", "intervalos", "cuestas", "test", "largo", "facil"].includes(familia);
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

      // Reparto Z1-Z5 de la sesión. Sin esto una carrera del plan mostraba
      // menos que una libre: el stream ya está descargado, solo faltaba
      // contarlo.
      if (stream && Array.isArray((stream as any).hr) && fcMax && fcMax > 120) {
        const z = zonasDesdeFCmax(fcMax);
        const cuenta: Record<string, number> = { Z1: 0, Z2: 0, Z3: 0, Z4: 0, Z5: 0 };
        for (const ppm of (stream as any).hr as number[]) {
          if (typeof ppm !== "number" || ppm < 60 || ppm > 230) continue;
          const k = ppm <= z.Z1[1] ? "Z1" : ppm <= z.Z2[1] ? "Z2"
            : ppm <= z.Z3[1] ? "Z3" : ppm <= z.Z4[1] ? "Z4" : "Z5";
          cuenta[k]++;
        }
        const total = Object.values(cuenta).reduce((a, b) => a + b, 0);
        if (total > 60) (ejecucion as any).distribZonas = cuenta;
      }

      sesion.ejecucion = ejecucion;
      sesion.estado = "ejecutada";

      // Guardar el stream (memoria 60 días) para superponer en la gráfica.
      if (stream) {
        // splitsMetric: los parciales por km que Strava YA calculó
        // (splits_metric de la actividad) -- ver el bug corregido en
        // strava/client.ts::activitySplits. Preferido sobre reconstruir del
        // stream: es la misma fuente que Strava pinta en su propia pantalla
        // "Parciales", así que nunca se desalinea de ella.
        const splits = await deps.traerSplits(match.id).catch(() => null);
        await db.doc(`users/${uid}/streams/${match.id}`).set({
          stravaId: match.id, fecha: match.fecha,
          hr: stream.hr, velMs: stream.velMs, timeS: stream.timeS, n: stream.n,
          ...(stream.altM ? { altM: stream.altM } : {}),
          // distM: la distancia acumulada REAL de Strava, no reconstruida por
          // el front integrando velMs -- ver el bug corregido en
          // strava/client.ts::HrVelStream. Sin esto los parciales por km de
          // la app podían desalinearse de los que muestra Strava.
          ...(stream.distM ? { distM: stream.distM } : {}),
          ...(splits ? { splitsMetric: splits } : {}),
          guardadoEn: ahora,
        });
      }

      // ANÁLISIS: el motor lee la sesión.
      const res = analizarSesion(sesion, ejecucion, stream, etpActual, fcMax, null);
      sesion.analisis = res.analisis;

      // ¿Ajusta el ETP? Clase A/B inmediato; C se acumula para el semanal.
      if (res.ajusteETP && res.clasificacion && etpActual) {
        const clase = res.clasificacion.clase;
        const aj = res.ajusteETP;

        // LEDGER: registrar el evento, se aplique o no. Que el motor haya visto
        // evidencia y decidido esperar también es información.
        try {
          if (aj.conflicto) {
            await ledger.registrar(uid, ledger.porConflicto(
              hoy, etpActual, aj.etpNuevo, clase, aj.razon,
              ejecucion.stravaId, ejecucion.fechaReal, null, null,
            ));
          } else if (aj.cambioSegKm !== 0) {
            await ledger.registrar(uid, ledger.porSesion(
              hoy, aj.etpAnterior, aj.etpNuevo, clase,
              res.analisis.nombreClase ?? clase,
              res.analisis.evidenceScore ?? 0,
              aj.limitado, aj.razon,
              ejecucion.stravaId, ejecucion.fechaReal, null, null,
            ));
          }
        } catch (e) { /* el ledger no debe romper el análisis */ }

        if (aj.cambioSegKm !== 0) {
          if (clase === "A" || clase === "B") ajusteInmediato = aj.etpNuevo;
          else if (clase === "C") huboCalidad = true;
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
  // El ledger también respeta la memoria de 60 días.
  try { await ledger.purgarLedger(uid, hoy); } catch (e) { /* no crítico */ }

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

// ============================================================================
// TEST PRESCRITO
// ============================================================================

/**
 * Días desde la última evidencia de alta intensidad (clase A o B).
 *
 * El fisiólogo pide no prescribir un test si el atleta ya corrió algo duro en
 * los últimos 42 días: esa evidencia sirve, y pedirle un test sería redundante.
 *
 * Devuelve null si nunca hubo evidencia de alta intensidad en la memoria.
 */
export async function diasSinEvidenciaAlta(uid: string, hoy: string): Promise<number | null> {
  const snap = await db.collection(`users/${uid}/sessions`)
    .where("estado", "==", "ejecutada").get();

  let masReciente: string | null = null;
  snap.forEach((d: FirebaseFirestore.QueryDocumentSnapshot) => {
    const s = d.data() as Sesion;
    const clase = s.analisis?.claseEvidencia;
    if (clase === "A" || clase === "B") {
      const f = s.ejecucion?.fechaReal ?? s.fecha;
      if (!masReciente || f > masReciente) masReciente = f;
    }
  });

  return masReciente ? diasEntre(masReciente, hoy) : null;
}

/** Días desde el último test prescrito que se ejecutó. null si nunca hizo uno. */
export async function diasDesdeUltimoTest(uid: string, hoy: string): Promise<number | null> {
  const snap = await db.collection(`users/${uid}/sessions`)
    .where("estado", "==", "ejecutada").get();

  let masReciente: string | null = null;
  snap.forEach((d: FirebaseFirestore.QueryDocumentSnapshot) => {
    const s = d.data() as Sesion;
    if (s.prescripcion.familia === "test") {
      const f = s.ejecucion?.fechaReal ?? s.fecha;
      if (!masReciente || f > masReciente) masReciente = f;
    }
  });

  return masReciente ? diasEntre(masReciente, hoy) : null;
}

/**
 * Evalúa si hace falta un test y, si procede, PROPONE la sesión a sustituir.
 *
 * NO lo agenda directamente: el atleta decide (decisión de producto). El motor
 * deja la propuesta en `plan/current.testPropuesto` y la app pregunta.
 *
 *   «No lo presentéis como "haz un test". Presentadlo como "necesitamos
 *    recalibrar tu capacidad para mejorar la precisión de tus entrenamientos".»
 */
export interface PropuestaTest {
  decision: DecisionTest;
  /** Fecha de la sesión que se sustituiría. null si no hay candidata. */
  fechaSustituir: string | null;
  /** Qué se pierde al sustituir (para que el atleta lo sepa). */
  sesionSustituida: string | null;
  propuestaEn: number;
}

export async function evaluarTest(
  uid: string,
  sesiones: Sesion[],
  ctx: { evidenceConfidence: number; readiness: number; ctl: number; historial: HistorialAtleta;
         sesgoInfraestimacion?: boolean },
  hoy: string,
): Promise<PropuestaTest | null> {
  const [sinEvidencia, desdeTest] = await Promise.all([
    diasSinEvidenciaAlta(uid, hoy),
    diasDesdeUltimoTest(uid, hoy),
  ]);

  const decision = decidirTest({
    evidenceConfidence: ctx.evidenceConfidence,
    readiness: ctx.readiness,
    ctl: ctx.ctl,
    historial: ctx.historial,
    diasSinEvidenciaAlta: sinEvidencia,
    diasDesdeUltimoTest: desdeTest,
    sesgoInfraestimacion: ctx.sesgoInfraestimacion ?? false,
  });

  if (!decision.agendar) return null;

  const fecha = sesionASustituir(sesiones, hoy);
  if (!fecha) return null;   // no hay entreno de calidad que sustituir

  const sesion = sesiones.find((s) => s.fecha === fecha);
  return {
    decision,
    fechaSustituir: fecha,
    sesionSustituida: sesion ? sesion.prescripcion.titulo.replace("Threshold - ", "") : null,
    propuestaEn: Date.now(),
  };
}

/**
 * Aplica el test: convierte la sesión elegida en el test prescrito.
 * Se llama solo cuando el atleta acepta.
 */
export async function agendarTest(
  uid: string, fecha: string, durMin: number, etpSegKm: number | null,
): Promise<void> {
  const ref = db.doc(`users/${uid}/sessions/${fecha}`);
  const snap = await ref.get();
  if (!snap.exists) throw new Error("La sesión no existe");

  const s = snap.data() as Sesion;
  if (s.estado !== "pendiente") throw new Error("Esa sesión ya no está pendiente");

  const test = construirTest(durMin, etpSegKm);
  await ref.update({
    prescripcion: {
      ...test,
      etpUsadoSegKm: etpSegKm ?? null,
      readinessUsado: s.prescripcion.readinessUsado ?? null,
      evidenceConfidence: s.prescripcion.evidenceConfidence ?? 0,
    },
    regeneradaEn: Date.now(),
  });

  // Limpiar la propuesta: ya se resolvió.
  await db.doc(`users/${uid}/plan/current`).update({ testPropuesto: null });
}

/** El atleta dijo "ahora no". Se aplaza la propuesta 7 días. */
export async function aplazarTest(uid: string, hoy: string): Promise<void> {
  const hasta = isoDay(new Date(new Date(hoy + "T12:00:00Z").getTime() + 7 * 86400000));
  await db.doc(`users/${uid}/plan/current`).update({
    testPropuesto: null,
    testAplazadoHasta: hasta,
  });
}

/**
 * Infiere la experiencia del atleta desde su historial de Strava.
 *
 * El fisiólogo: «CTL mide adaptación reciente, no experiencia deportiva». Como
 * no le preguntamos su experiencia, la deducimos de lo que ha corrido.
 */
export function inferirHistorial(actividades: ActividadStrava[]): HistorialAtleta {
  let hayCarreraLarga = false;
  let hayEsfuerzoSostenido = false;
  let masAntigua: string | null = null;

  for (const a of actividades) {
    if (!a.sport.toLowerCase().includes("run")) continue;
    if (a.distanciaM >= 10000) hayCarreraLarga = true;
    if (a.movingTimeS > 20 * 60) hayEsfuerzoSostenido = true;
    if (!masAntigua || a.fecha < masAntigua) masAntigua = a.fecha;
  }

  const meses = masAntigua
    ? Math.floor(diasEntre(masAntigua, isoDay(new Date())) / 30)
    : 0;

  return { hayCarreraLarga, hayEsfuerzoSostenido, mesesDeHistorial: meses };
}

/**
 * ACTIVIDADES HUÉRFANAS: corridas que no se emparejaron con ninguna sesión.
 *
 * Cuentan para el CTL (el motor las ve), pero no aparecían en ningún lado. El
 * atleta hacía su tirada más larga en meses y la app no la mostraba.
 *
 * Devuelve las carreras de los últimos N días que ninguna sesión reclamó.
 */
export async function actividadesHuerfanas(
  uid: string, actividades: ActividadStrava[], hoy: string, dias = 30,
): Promise<ActividadStrava[]> {
  const desde = isoDay(new Date(new Date(hoy + "T12:00:00Z").getTime() - dias * 86400000));

  const snap = await db.collection(`users/${uid}/sessions`)
    .where("fecha", ">=", desde).get();
  const usadas = new Set<string>();
  snap.forEach((d: FirebaseFirestore.QueryDocumentSnapshot) => {
    const s = d.data() as Sesion;
    if (s.ejecucion?.stravaId) usadas.add(s.ejecucion.stravaId);
  });

  return actividades
    .filter((a) => a.fecha >= desde)
    .filter((a) => a.sport.toLowerCase().includes("run"))
    .filter((a) => a.movingTimeS >= 600)          // +10 min: descarta ruido
    .filter((a) => !usadas.has(a.id))
    .sort((a, b) => b.fecha.localeCompare(a.fecha));
}