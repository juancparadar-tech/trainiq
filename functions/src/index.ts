/**
 * Threshold — Cloud Functions (V1)
 * OAuth por usuario + ingesta + estado + generación de plan (motor determinista).
 */
import { onRequest, onCall, HttpsError } from "firebase-functions/v2/https";
import { onSchedule } from "firebase-functions/v2/scheduler";
import { defineSecret } from "firebase-functions/params";
import { getMessaging } from "firebase-admin/messaging";
import { getAuth } from "firebase-admin/auth";
import { db } from "./lib/firestore";
import { encrypt, decrypt } from "./lib/crypto";
import { RITMO_ZONA } from "./lib/ritmoZona";
import { TZ_APP, hoyLocal } from "./lib/fechaLocal";
import { exchangeCode, ensureFresh, listActivities, activityMeanAltitude, activityHrStream, activityHrVelStream, activitySplits, StravaTokens } from "./strava/client";
import { normalizeStravaActivity, StravaActivity } from "./ingest";
import { interpretTSB, isoDay } from "./engine";
import { pmcDesdeIntervals, umbralCarreraIntervals } from "./intervalsPmc";
import { votoDivergenciaExterna, votoDivergenciaFCRitmo, sesgoInfraestimacionDe } from "./incertidumbre";
import { migrarObjetivo, validarObjetivo, validarCarreraPrep } from "./objetivo";
import { generarBloque, PlanConfig, EntrenoDia, zonasDesdeFCmax,
  validarPlanConfig, ConfigInvalidaError } from "./planner";
import { calcularLTHR, zonasDesdeLTHR } from "./lthr";
import { compararEntreno, ActividadEjecutada } from "./comparador";
import { detectarDesvio } from "./comparador/desvio";
import { entrenoAIntervals, prefijoThreshold, prefijoLegacyTrainIQ } from "./intervals/format";
import { pushEvent, deleteThresholdEvents, verifyCredentials, resolveAthleteId } from "./intervals/client";
import { sincronizarWellness } from "./intervals/wellness";
import { assertBeta, puedePasar } from "./betaGate";
import { assertAdmin } from "./lib/adminGate";
export { estadoBeta, solicitarAcceso } from "./betaGate";
export { adminPanel, adminInvitar, adminRevocar, adminRechazar, adminModoBeta, adminAvisoBroadcast } from "./adminApi";
export { adminCrearInvitacion, adminBorrarInvitacion, canjearInvitacion } from "./invitaciones";
export { medirPerfilAtleta, leerPerfilAtleta } from "./perfil";
export { brechasAtleta } from "./perfilEvento";
export { decisionSombra, leerSombra, juzgarSombra, proyectarPlan, activarV3, desactivarV3, regenerarMiPlan, regenerarTodos, miEnfoqueActual } from "./motorV3";
export { avisarSolicitud, avisarCanje } from "./avisosAdmin";
export { adminAtletaDetalle } from "./adminAtleta";
export { adminEliminarAtleta, adminEliminarPlan, adminConfigurarPlan } from "./adminAcciones";
export { estadoConexiones } from "./connections";
export { historicoUmbral } from "./historico";
import { guardarSnapshotUmbral } from "./historico";
import { calcularETP, ActividadConStream, ThresholdEstimate, fusionarFuentes, PESO_MAX, FuenteEvidencia } from "./etp";
import { clasificar } from "./evidencia";
import { calcularReadiness, ReadinessResult } from "./readiness";
import {
  Sesion, PlanRodante, isoDay as isoDayT, mondayOf as mondayOfT,
  fechaDeSesion, semanasFaltantes, debeRecalcularETP,
  lunesDeFecha, semanaIdxDeFecha,
} from "./sesiones";
import { SemanaGenerada, ActividadStrava, ContextoMotor } from "./motorSesiones";
import { guardarSesionesLibres } from "./sesionesLibres";
import {
  procesarEjecuciones, mantenerVentana, purgarMemoria, leerVentana, DepsStrava,
  evaluarTest, agendarTest, aplazarTest, inferirHistorial, actividadesHuerfanas,
} from "./faseT";
import * as ledger from "./ledger";
import { enviarPushAAtleta } from "./pushAvisos";
import { FAM_LABEL } from "./avisoNocturno";
import { calcularCapacidadDemostrada } from "./capacidad";
import { HrVelStream } from "./strava/client";

const STRAVA_CLIENT_ID = defineSecret("STRAVA_CLIENT_ID");
const STRAVA_CLIENT_SECRET = defineSecret("STRAVA_CLIENT_SECRET");
const TOKEN_ENC_KEY = defineSecret("TOKEN_ENC_KEY");

// TZ_APP y hoyLocal() viven en lib/fechaLocal.ts -- compartidos con
// motorV3.ts, que es quien de verdad decide qué entrena el atleta cada día.

const secrets = [STRAVA_CLIENT_ID, STRAVA_CLIENT_SECRET, TOKEN_ENC_KEY];

/** Lunes (00:00) de la semana que contiene la fecha dada. Ancla correcta de fechas del plan. */
function mondayOf(d: Date): Date {
  const x = new Date(d); x.setHours(0, 0, 0, 0);
  const dow = (x.getDay() + 6) % 7; // 0=lunes .. 6=domingo
  x.setDate(x.getDate() - dow);
  return x;
}
const DOW_IDX = ["MO", "TU", "WE", "TH", "FR", "SA", "SU"];
/** Fecha real (YYYY-MM-DD) de un entreno: lunes de la semana del plan + si*7 + díaIdx. */
function fechaEntrenoStr(generadoEn: number, semanaIdx: number, dia: string): string {
  const base = mondayOf(new Date(generadoEn));
  base.setDate(base.getDate() + semanaIdx * 7 + DOW_IDX.indexOf(dia));
  return base.toISOString().slice(0, 10);
}

/** 1) Callback OAuth: Strava redirige aquí con ?code=...&state=<uid>. */
export const stravaCallback = onRequest({ secrets, cors: true }, async (req, res) => {
  const code = String(req.query.code ?? "");
  const uid = String(req.query.state ?? "");
  if (!code || !uid) { res.status(400).send("Falta code o state"); return; }
  // Beta cerrada: sin invitacion no se conecta Strava. Se comprueba aqui y no
  // solo en el front, porque este endpoint es publico (Strava lo llama).
  if (!(await puedePasar(uid))) { res.redirect("https://runthreshold.web.app/?beta=no"); return; }
  try {
    const tokens = await exchangeCode(code);
    await db.doc(`users/${uid}/connections/strava`).set({
      enc: encrypt(JSON.stringify(tokens)),
      connectedAt: Date.now(),
    });
    res.redirect("https://runthreshold.web.app/?strava=ok");
  } catch (e) {
    res.status(500).send(`Error conectando Strava: ${(e as Error).message}`);
  }
});

/** Helper: trae actividades + calcula PMC completo (reutilizado por estado y plan). */
/**
 * Lee planConfig/current y MIGRA el objetivo viejo -> nuevo si hace falta.
 * La migracion se persiste una sola vez para que los beta con config vieja
 * queden en el formato nuevo de forma permanente y no se re-migren cada vez.
 */
async function leerConfigMigrada(uid: string): Promise<PlanConfig | null> {
  const cfgSnap = await db.doc(`users/${uid}/planConfig/current`).get();
  if (!cfgSnap.exists) return null;
  const cfg = cfgSnap.data() as PlanConfig;
  if (cfg && cfg.objetivo) {
    const objMigrado = migrarObjetivo(cfg.objetivo);
    if (objMigrado !== cfg.objetivo) {
      cfg.objetivo = objMigrado;
      await db.doc(`users/${uid}/planConfig/current`).set({ objetivo: objMigrado }, { merge: true });
    }
  }
  return cfg;
}

async function traerYCalcular(uid: string) {
  const snap = await db.doc(`users/${uid}/connections/strava`).get();
  if (!snap.exists) throw new HttpsError("failed-precondition", "Strava no conectado");

  let tokens = JSON.parse(decrypt(snap.data()!.enc as string)) as StravaTokens;
  tokens = await ensureFresh(tokens);
  await db.doc(`users/${uid}/connections/strava`).set({ enc: encrypt(JSON.stringify(tokens)) }, { merge: true });

  const after = Math.floor(Date.now() / 1000) - 200 * 24 * 3600;
  const rawAll = (await listActivities(tokens.access_token, after)) as StravaActivity[];

  // Regla de negocio: cuentan las actividades de más de 10 min (600s) de movimiento.
  // Descarta ruido (caminatas cortas, cinta de 6 min) y deja lo que es entrenamiento real.
  const raw = rawAll.filter((r) => {
    const mt = (r as any).moving_time ?? (r as any).summary?.moving_time ?? 0;
    return mt >= 600;
  });

  const acts = [];
  let fcmaxObs = 0;
  for (const r of raw) {
    acts.push(normalizeStravaActivity(r, null));
    const hr = (r as any).max_heartrate;
    if (typeof hr === "number" && hr > fcmaxObs) fcmaxObs = hr;
  }

  // Última actividad (la más reciente por fecha) para dar confianza al usuario
  let ultima: { nombre: string; fecha: string; distanciaKm: number; tipo: string } | null = null;
  let ultimaTs = 0;
  for (const r of raw) {
    const fechaStr = (r as any).start_date_local ?? (r as any).start_local ?? "";
    const ts2 = fechaStr ? Date.parse(fechaStr) : 0;
    if (ts2 > ultimaTs) {
      ultimaTs = ts2;
      const dist = (r as any).distance ?? (r as any).summary?.distance ?? 0;
      ultima = {
        nombre: (r as any).name ?? "Actividad",
        fecha: fechaStr,
        distanciaKm: Math.round((dist / 1000) * 10) / 10,
        tipo: (r as any).sport_type ?? (r as any).type ?? "",
      };
    }
  }

  // ===== PMC desde Intervals.icu (fuente unica del estado de forma/fatiga) =====
  // Strava da las actividades (arriba) para ETP/Evidence/matching; Intervals da CTL/ATL/TSB.
  const iSnap = await db.doc(`users/${uid}/connections/intervals`).get();
  if (!iSnap.exists) {
    throw new HttpsError("failed-precondition", "Conecta Intervals.icu para calcular tu estado (forma y fatiga).");
  }
  const iCred = JSON.parse(decrypt(iSnap.data()!.enc as string)) as { apiKey: string; athleteId: string };
  const pmc = await pmcDesdeIntervals(iCred, 200);
  return { pmc, acts, fcmaxObs, ultima, tokens, raw, iCred };
}


/**
 * Calcula el ETP (Estimated Threshold Pace) del atleta: su CAPACIDAD fisiológica.
 *
 * REDISEÑO (validado con fisiólogo del deporte):
 *   - Antes: "umbral" = mediana del ritmo cuando la FC estaba en banda.
 *     Ese valor BAJABA cuando el atleta se desentrenaba, lo cual es un error
 *     conceptual: se confundía capacidad con disponibilidad.
 *   - Ahora: ETP estimado desde Critical Speed (d = W' + CS·t), la fuente mejor
 *     validada en la literatura (Jones, Vanhatalo, Burnley, Poole).
 *     El ETP NO baja por desentrenamiento. Lo que baja es el Readiness.
 *
 * Trae streams de las carreras recientes y ajusta el modelo. Si no hay evidencia
 * suficiente, devuelve etp = null con una recomendación concreta. Nunca inventa.
 */
function mediana(xs: number[]): number {
  const a = [...xs].sort((x, y) => x - y);
  const m = Math.floor(a.length / 2);
  return a.length % 2 ? a[m] : Math.round((a[m - 1] + a[m]) / 2);
}
async function calcularETPDelAtleta(
  token: string,
  raw: StravaActivity[],
  acts: { sport: string; distanceM: number; movingTimeS: number; day: string }[],
  fcmaxObs: number,
  iCred?: { apiKey: string; athleteId: string } | null,
  uidParaVotoFC?: string,   // FASE 3: opcional. Solo para el voto FC-ritmo (no toca el ETP).
  etpAnteriorSegPorKm: number | null = null,   // para amortiguar el salto (fisiólogo, ago 2026)
): Promise<ThresholdEstimate> {
  const fcMax = fcmaxObs > 120 ? fcmaxObs : null;   // sin FCmáx fiable -> null (no inventar)
  const hoyMs = Date.now();
  const dias = (d: string) => (hoyMs - new Date(d + "T12:00:00").getTime()) / 86400000;

  // Candidatas: carreras de al menos 3 min (duración mínima del modelo CS),
  // dentro de la ventana más amplia (120 días). Cuida el rate limit de Strava.
  const candidatas: { id: string; day: string }[] = [];
  const metaPorId = new Map<string, { distanceM: number; movingTimeS: number }>();
  for (let i = 0; i < acts.length; i++) {
    const a = acts[i];
    const r = raw[i] as any;
    if (a.sport !== "run") continue;
    if (a.movingTimeS < 180) continue;
    if (dias(a.day) > 120) continue;
    candidatas.push({ id: String(r.id), day: a.day });
    metaPorId.set(String(r.id), { distanceM: a.distanceM, movingTimeS: a.movingTimeS });
  }
  // Más recientes primero; techo de llamadas para no agotar el rate limit.
  candidatas.sort((a, b) => (a.day < b.day ? 1 : -1));
  const seleccion = candidatas.slice(0, 40);

  const conStream: ActividadConStream[] = [];
  const LOTE_STREAMS = 6;
  for (let i = 0; i < seleccion.length; i += LOTE_STREAMS) {
    const lote = seleccion.slice(i, i + LOTE_STREAMS);
    const resultados = await Promise.all(
      lote.map((c) =>
        activityHrVelStream(token, c.id)
          .then((st) => ({ c, st }))
          .catch(() => ({ c, st: null }))),
    );
    for (const { c, st } of resultados) {
      if (st) conStream.push({ id: c.id, day: c.day, stream: st });
    }
  }

  const est = calcularETP(conStream, fcMax, hoyMs, etpAnteriorSegPorKm);

  // --- FUSIÓN MULTI-FUENTE: clasificador + Critical Speed ---
  // CS solo lee esfuerzos máximos; las sesiones de calidad (tempo/intervalos)
  // son evidencia DIRECTA de umbral. Se clasifican con el mismo motor que las
  // sesiones del plan y se fusionan con los pesos del fisiólogo (CS .40,
  // carrera .30, tempo .20). Sin esto, un atleta que solo hace calidad (sin
  // esfuerzos máximos continuos) veía su ETP estimado sobre rodajes.
  if (est.etpSegPorKm) {
    const pacesA: number[] = [];   // clase A/B (carrera/test)
    const pacesC: number[] = [];   // clase C (tempo/intervalos): usa paceParaETP
    let sumaEvC = 0, nC = 0;
    for (const a of conStream) {
      const meta = metaPorId.get(a.id);
      if (!meta) continue;
      const c = clasificar(a.stream, meta.distanceM, meta.movingTimeS, fcMax, est.etpSegPorKm, "", a.day, false, 1.0);
      if (c.clase === "A" || c.clase === "B") {
        pacesA.push(c.metricas.paceMedioSegKm);
      } else if (c.clase === "C") {
        pacesC.push(c.paceParaETP ?? c.metricas.paceMedioSegKm);
        sumaEvC += c.evidencia?.evidenceScore ?? 50; nC++;
      }
    }
    const fuentes: FuenteEvidencia[] = [...est.fuentes];   // ya trae critical_speed
    if (pacesA.length) {
      fuentes.push({ nombre: "carrera", pesoMaximo: PESO_MAX.carrera, etpSegPorKm: mediana(pacesA), confianza: 0.7 });
    }
    if (pacesC.length) {
      const confC = Math.min(0.6, (nC ? sumaEvC / nC : 50) / 100);   // [PROVISIONAL] evidencia parcial, acotada
      fuentes.push({ nombre: "tempo", pesoMaximo: PESO_MAX.tempo, etpSegPorKm: mediana(pacesC), confianza: confC });
    }
    // Solo fusionar si el clasificador aportó alguna fuente nueva.
    if (fuentes.length > est.fuentes.length) {
      const fus = fusionarFuentes(fuentes);
      if (fus.etpSegPorKm) {
        est.etpSegPorKm = fus.etpSegPorKm;
        est.evidenceConfidence = fus.confianzaGlobal;
        est.fuentes = fus.fuentesConPeso;
      }
    }
  }

  // PUNTO 5 — BIAS VOTE de Intervals. Si Intervals reporta un umbral de carrera
  // que diverge del ETP, emite un voto direccional que se suma a las banderas.
  // NUNCA modifica el ETP (regla del coach): solo alimenta la estrategia y la
  // prioridad de recalibracion. El voto es opcional: si Intervals falla, el ETP
  // se devuelve igual.
  if (iCred && est.etpSegPorKm && est.incertidumbre) {
    try {
      const intervalsSegKm = await umbralCarreraIntervals(iCred);
      if (intervalsSegKm) {
        const voto = votoDivergenciaExterna(
          est.etpSegPorKm, intervalsSegKm, "intervals_threshold",
          est.evidenceConfidence,
        );
        if (voto) est.incertidumbre.banderas.push(voto);
      }
    } catch (e) { /* el voto es opcional: no debe romper el calculo del ETP */ }
  }

  // FASE 3 — Voto interno FC-ritmo. Solo si hay uid (desde computeStateCore).
  // NUNCA modifica est.etpSegPorKm: solo suma una bandera, como el voto externo.
  if (uidParaVotoFC && est.etpSegPorKm && est.incertidumbre) {
    try {
      const votoFC = await votoFCRitmoDeAtleta(uidParaVotoFC, est.etpSegPorKm);
      if (votoFC) est.incertidumbre.banderas.push(votoFC);
    } catch (e) { /* opcional: nunca rompe el ETP */ }
  }
  return est;
}

/** 2) Ingesta + estado. */
/** Convierte las actividades crudas de Strava al formato del matcher de Fase T. */
function aActividadesStrava(raw: StravaActivity[]): ActividadStrava[] {
  return raw.map((r) => {
    const a = r as any;
    const fecha = String(a.start_date_local ?? a.start_local ?? "").slice(0, 10);
    return {
      id: String(a.id),
      fecha,
      nombre: a.name ?? "Actividad",
      distanciaM: a.distance ?? a.summary?.distance ?? 0,
      movingTimeS: a.moving_time ?? a.summary?.moving_time ?? 0,
      fcMedia: typeof a.average_heartrate === "number" ? Math.round(a.average_heartrate) : null,
      fcMax: typeof a.max_heartrate === "number" ? Math.round(a.max_heartrate) : null,
      elevacionM: a.total_elevation_gain ?? null,
      relativeEffort: a.suffer_score ?? a.relative_effort ?? null,
      sport: a.sport_type ?? a.type ?? "",
    };
  });
}

/** Trae streams de una actividad como HrVelStream (para el análisis de sesiones). */
function hacerDepsStrava(token: string): DepsStrava {
  return {
    traerStream: async (activityId: string) => {
      try { return await activityHrVelStream(token, activityId); }
      catch { return null; }
    },
    traerSplits: async (activityId: string) => {
      try { return await activitySplits(token, activityId); }
      catch { return null; }
    },
  };
}

/**
 * Zonas de FC del atleta. Prefiere la LTHR (modelo firmado por el coach); si no
 * hay evidencia suficiente, cae a FCmax como referencia DESCRIPTIVA (para el
 * analisis de sesiones ejecutadas), marcando la fuente. La prescripcion nunca
 * fija zonas de FC sin LTHR: se guia por ritmo/RPE.
 */
async function zonasFCDelAtleta(
  uid: string, fcmax: number | null | undefined,
): Promise<{ zonas: any | null; fuente: "lthr" | "fcmax" | "ninguna"; lthr: number | null; provisional: boolean }> {
  const streams: any[] = [];
  try {
    const snap = await db.collection(`users/${uid}/streams`).get();
    snap.forEach((d) => streams.push(d.data()));
  } catch (e) { /* sin streams: se cae a fcmax */ }
  if (streams.length && fcmax) {
    const l = calcularLTHR(streams, fcmax);
    if (l) return { zonas: zonasDesdeLTHR(l.lthr), fuente: "lthr", lthr: l.lthr, provisional: l.esProvisional };
  }
  if (fcmax && fcmax > 120) {
    return { zonas: zonasDesdeFCmax(fcmax), fuente: "fcmax", lthr: null, provisional: true };
  }
  return { zonas: null, fuente: "ninguna", lthr: null, provisional: true };
}

/**
 * FASE 3 — Calcula el voto de divergencia FC-ritmo del atleta desde sus
 * sesiones de calidad ejecutadas. Compara la zona de FC esperada (guiaFC de la
 * prescripcion) con la real (distribZonas ejecutada). Solo vota con LTHR real
 * (salvaguarda). NUNCA modifica el ETP: emite una bandera que alimenta el
 * sesgo y la estrategia, igual que los votos externos.
 */
async function votoFCRitmoDeAtleta(uid: string, etpSegKm: number): Promise<any | null> {
  try {
    // 1. LTHR: salvaguarda. Sin LTHR real (no provisional), no se vota.
    const planCur = (await db.doc(`users/${uid}/plan/current`).get()).data() || {};
    const fcMax = Number((planCur as any).fcmax) || 0;
    if (!fcMax) return null;
    const streams: any[] = [];
    const ss = await db.collection(`users/${uid}/streams`).get();
    ss.forEach((d) => streams.push(d.data()));
    const lthrRes = calcularLTHR(streams, fcMax);
    if (!lthrRes || lthrRes.esProvisional) return null;   // salvaguarda estricta
    const zonasFC = zonasDesdeLTHR(lthrRes.lthr);
    // Zona de FC dominante a partir de una distribZonas (segundos por zona).
    const zonaDominante = (dz: any): number | null => {
      if (!dz) return null;
      let mejorZ = 0, mejorT = -1;
      for (let z = 1; z <= 5; z++) {
        const t = Number(dz["Z" + z]) || 0;
        if (t > mejorT) { mejorT = t; mejorZ = z; }
      }
      return mejorZ > 0 ? mejorZ : null;
    };
    // 2. Ultimas sesiones de CALIDAD ejecutadas con guiaFC + distribZonas.
    const snap = await db.collection(`users/${uid}/sessions`)
      .where("estado", "==", "ejecutada").get();
    const divergencias: number[] = [];
    let famPredominante = "tempo";
    snap.forEach((d) => {
      const s = d.data() as any;
      const fam = s.prescripcion?.familia;
      if (!["tempo", "intervalos", "umbral"].includes(fam)) return;   // solo calidad
      const dz = s.distribZonas || s.ejecucion?.distribZonas;
      const zonaReal = zonaDominante(dz);
      // Zona esperada: la del paso principal de la prescripcion (guiaFC).
      const pasoPrin = s.prescripcion?.bloques?.[0]?.pasos?.[0];
      const zonaEsp = pasoPrin?.zona;
      if (!zonaReal || !zonaEsp) return;
      divergencias.push(zonaReal - zonaEsp);
      famPredominante = fam;
    });
    if (divergencias.length < 2) return null;   // necesita evidencia repetida
    // Divergencia promedio, redondeada a zona.
    const prom = divergencias.reduce((a, b) => a + b, 0) / divergencias.length;
    const zonaEspRef = 4;                 // referencia de calidad
    const zonaRealRef = Math.round(zonaEspRef + prom);
    return votoDivergenciaFCRitmo(zonaEspRef, zonaRealRef, true, famPredominante, etpSegKm);
  } catch (e) {
    return null;   // el voto es opcional: nunca rompe computeState
  }
}

async function computeStateCore(uid: string, forzarETP = false) {
  const { pmc, acts, ultima, fcmaxObs, tokens, raw, iCred } = await traerYCalcular(uid);
  const today = pmc[pmc.length - 1];
  const interp = interpretTSB(today.tsb);
  const hoy = hoyLocal();

  await db.doc(`users/${uid}/state/${hoy}`).set({
    ctl: today.ctl, atl: today.atl, tsb: today.tsb, categoria: interp.categoria, at: Date.now(),
  });

  // ===== FASE T: línea de tiempo de sesiones =====
  // Si no hay plan rodante todavía, no hacemos nada aquí: el atleta genera su
  // plan con generatePlan. computeState solo mantiene vivo un plan existente.
  const planSnap = await db.doc(`users/${uid}/plan/current`).get();
  const plan = planSnap.exists ? (planSnap.data() as PlanRodante) : null;

  let sesionesVisibles: Sesion[] = [];
  let resumenFaseT: any = null;
  let huerfanas: any[] = [];

  if (plan && plan.inicioPlan) {
    const fcMax = fcmaxObs > 120 ? fcmaxObs : null;
    const actividades = aActividadesStrava(raw);
    const deps = hacerDepsStrava(tokens.access_token);

    // 1) Leer las sesiones de la ventana (semana pasada + 4 futuras).
    const lunes = isoDayT(mondayOfT(new Date(hoy + "T12:00:00Z")));
    const inicioV = isoDayT(new Date(new Date(lunes + "T12:00:00Z").getTime() - 7 * 86400000));
    const finV = isoDayT(new Date(new Date(lunes + "T12:00:00Z").getTime() + 35 * 86400000));
    const snap = await db.collection(`users/${uid}/sessions`)
      .where("fecha", ">=", inicioV).where("fecha", "<=", finV).get();
    const mapa = new Map<string, Sesion>();
    snap.forEach((d: FirebaseFirestore.QueryDocumentSnapshot) => mapa.set(d.id, d.data() as Sesion));

    // 2) Emparejar con Strava, marcar ejecutadas/saltadas, analizar (idempotente).
    const proc = await procesarEjecuciones(
      uid, mapa, actividades, plan.etpSegPorKm, fcMax, deps, hoy,
    );
    if (proc.actualizadas.length > 0) {
      const batch = db.batch();
      for (const s of proc.actualizadas) batch.set(db.doc(`users/${uid}/sessions/${s.fecha}`), s, { merge: true });
      await batch.commit();

      // Aviso: se acaba de detectar un entreno del plan como ejecutado.
      // Solo las que ESTE pase marcó (no las que ya venían "ejecutada"):
      // procesarEjecuciones es idempotente y solo agrega a `actualizadas` las
      // que recién cambiaron, así que esto nunca reenvía en corridas futuras.
      for (const s of proc.actualizadas) {
        if (s.estado !== "ejecutada") continue;
        const nombre = String(s.prescripcion?.titulo || FAM_LABEL[s.prescripcion?.familia || ""] || "Entreno");
        const veredicto = (s.analisis?.explicacion || "").split(".")[0];
        enviarPushAAtleta(uid,
          `Registramos tu ${nombre.toLowerCase()}`,
          veredicto || "Toca para ver el análisis completo.",
          "entreno-ejecutado", "/",
        ).catch(() => { /* push opcional */ });
      }
    }

    // 2.5) Rellenar/refrescar streams guardados ANTES de los fixes de
    // parciales (ago 2026, ver strava/client.ts::HrVelStream/activitySplits):
    //   1. Sin `splitsMetric` -- streams de antes de pedir los parciales YA
    //      CALCULADOS por Strava (la fuente definitiva: ni reconstruyendo
    //      desde el stream de distancia con resolution=high coincidían con
    //      lo que Strava/Intervals.icu muestran para la misma carrera --
    //      verificado dato por dato. El reloj graba la vuelta de cada km en
    //      vivo, con su propio GPS+sensores; reconstruirla después del
    //      stream continuo es un cálculo distinto que nunca cuadra exacto).
    //   2. Sin `distM` -- streams de antes de pedir el stream `distance`
    //      (queda como respaldo si la actividad no trae splits_metric).
    // `procesarEjecuciones` nunca reprocesa una sesión ya "ejecutada", así
    // que sin este relleno un atleta que ya había corrido antes de estos
    // fixes seguía viendo los parciales mal calculados para siempre, aunque
    // el código ya estuviera corregido. Se limita a 3 por corrida (cada vez
    // que se abre la app o llega un webhook de Strava) para no gastar de más
    // el rate limit de Strava -- en pocos días cualquier atleta activo queda
    // al día solo.
    try {
      const cutoff = isoDayT(new Date(Date.now() - 14 * 86400000));
      const streamsSnap = await db.collection(`users/${uid}/streams`)
        .where("fecha", ">=", cutoff).get();
      // Más recientes primero: sin esto, el orden que devuelve Firestore es
      // arbitrario y el cupo de 3 por corrida podía gastarse en streams
      // viejos mientras la carrera de HOY -- la que el atleta está mirando
      // en ese momento -- se quedaba sin turno indefinidamente.
      const faltantes = streamsSnap.docs
        .filter((d) => { const s = d.data() as any; return !s.splitsMetric || !s.distM; })
        .sort((a, b) => String((b.data() as any).fecha).localeCompare(String((a.data() as any).fecha)))
        .slice(0, 3);
      for (const d of faltantes) {
        const splits = await deps.traerSplits(d.id);
        if (splits) await d.ref.set({ splitsMetric: splits }, { merge: true });
        const s = d.data() as any;
        if (s.distM) continue; // ya tiene distM de resolution=high -- solo faltaba splitsMetric
        const fresco = await deps.traerStream(d.id);
        // Reemplaza TODO el stream, no solo distM: si solo se pisara distM,
        // quedaría un array de alta resolución (hasta 10.000 puntos) alineado
        // por índice contra velMs/timeS/hr de la resolución vieja (1000
        // puntos) -- cada índice representaría un instante distinto en cada
        // array, corrompiendo la interpolación en vez de arreglarla.
        if (fresco?.distM) {
          await d.ref.set({
            hr: fresco.hr, velMs: fresco.velMs, timeS: fresco.timeS, n: fresco.n,
            distM: fresco.distM,
            ...(fresco.altM ? { altM: fresco.altM } : {}),
          }, { merge: true });
        }
      }
    } catch (e: any) { console.error("computeStateCore: relleno distM falló", e?.message); }

    // 3) Ajuste de ETP:
    //    - Clase A/B (carrera/test): inmediato.
    //    - Clase C (tempo): dispara recálculo semanal.
    let etpNuevo = plan.etpSegPorKm;
    let etpCambio: string | null = null;
    // Detalle completo del último recálculo de ETP hecho en ESTA corrida (o
    // null si no tocaba recalcular). Antes computeStateCore recalculaba el
    // ThresholdEstimate completo (con criticalSpeed.duracionesUsadas,
    // incertidumbre, razón...) y solo guardaba el número de ritmo -- el
    // resto se descartaba en cada corrida y solo quedaba lo que
    // generatePlan hubiera escrito una vez, al crear el plan. Se guarda
    // aquí para persistirlo abajo junto con etpNuevo.
    let etpDetalle: ThresholdEstimate | null = null;
    // `forzarETP`: salta la compuerta semanal cuando el admin pide un
    // recálculo explícito (botón "Recalcular ahora") -- sin esto, forzar
    // computeStateCore no alcanza a re-ejecutar calcularETPDelAtleta si no
    // ha pasado suficiente tiempo desde el último recálculo, y el
    // criticalSpeed guardado se queda con lo que sea que tenía antes
    // (por ejemplo, sin duracionesUsadas si viene de antes de ese campo).
    const tocaSemanal = forzarETP || debeRecalcularETP(plan.etpActualizadoEn, hoy, proc.huboEvidenciaCalidad);

    if (proc.ajusteInmediatoETP !== null) {
      etpNuevo = proc.ajusteInmediatoETP;
      etpCambio = "Una carrera o test actualizó tu ritmo umbral.";
    } else if (tocaSemanal) {
      const etpRes = await calcularETPDelAtleta(tokens.access_token, raw, acts, fcmaxObs, iCred, uid, plan.etpSegPorKm ?? null);
      etpDetalle = etpRes;
      if (etpRes.etpSegPorKm) {
        const anterior = plan.etpSegPorKm;
        etpNuevo = etpRes.etpSegPorKm;
        etpCambio = "Recalibración semanal de tu ritmo umbral.";

        // LEDGER: solo si el valor cambió de verdad. Una recalibración que
        // confirma el ETP no merece entrada — sería ruido, no historia.
        if (anterior !== etpNuevo) {
          try {
            await ledger.registrar(uid, ledger.porRecalibracion(
              hoy, anterior ?? null, etpNuevo,
              plan.evidenceConfidence ?? null, etpRes.evidenceConfidence,
              etpRes.criticalSpeed?.ventanaDias ?? 90,
              etpRes.criticalSpeed?.nActividades ?? 0,
            ));
          } catch (e) { /* el ledger no debe romper el plan */ }
        
          // Aviso al atleta: su ritmo umbral cambió. El motor decide, la app
          // explica. Efecto secundario: sin await, no rompe el flujo.
          const fmtP = (x: number) => `${Math.floor(x / 60)}:${String(Math.round(x % 60)).padStart(2, "0")}`;
          if (anterior && etpNuevo) {
            const dir = etpNuevo < anterior ? "mejoró" : "se ajustó";
            enviarPushAAtleta(uid,
              `Tu ritmo umbral ${dir}`,
              `Pasó de ${fmtP(anterior)} a ${fmtP(etpNuevo)}/km. Toca para ver por qué.`,
              "etp-cambio", "/",
            ).catch(() => { /* push opcional */ });
          }
        }
      }
    }

    // 4) Mantener la ventana rodante: generar semanas faltantes.
    const ctx: ContextoMotor = {
      etpSegPorKm: etpNuevo, readiness: plan.readiness, evidenceConfidence: plan.evidenceConfidence,
    };
    const ctlActual = today.ctl;
    const ctlPico = Math.max(...pmc.map((p) => p.ctl));
    const fcmax = fcmaxObs > 120 ? fcmaxObs : 190;
    const cfg = await leerConfigMigrada(uid);
    // Nivel 4 (coach): leer del plan guardado si hay bandera de INFRAESTIMACION.
    // El motor no corrige el ETP; cambia la estrategia de prescripcion.
    // Lógica en sesgoInfraestimacionDe() -- ÚNICA fuente (ver ese comentario).
    const sesgoInfraComputeState = sesgoInfraestimacionDe((plan as any)?.incertidumbre?.banderas);

    if (cfg && !validarPlanConfig(cfg)) {
      const genSemanas = (base: number, n: number): SemanaGenerada[] => {
        const out: SemanaGenerada[] = [];
        for (let k = 0; k < n; k++) {
          // BUG CORREGIDO (jul 2026): esta ruta (computeState -> mantenerVentana)
          // NO pasaba evidenceConfidence, asi que el motor generaba las sesiones
          // como si tuviera confianza TOTAL en el ETP (pace como referencia
          // principal, sin degradacion). Es la ruta mas frecuente (abrir la app
          // o "Actualizar plan"), asi que la mayoria de sesiones se prescribian
          // sin la degradacion que el coach especifico.
          const bloque = generarBloque({ ctlActual, ctlPico, fcmax, config: cfg, numSemanas: 1,
            umbralSegPorKm: etpNuevo, tsb: today.tsb,
            evidenceConfidence: plan.evidenceConfidence ?? null,
            sesgoInfraestimacion: sesgoInfraComputeState });
          out.push({ semanaIdx: k, dias: bloque[0].dias as any });
        }
        return out;
      };
      // LA VENTANA RODANTE DEL MOTOR VIEJO SOLO CORRE SI EL V3 ESTÁ APAGADO.
      //
      // Aquí estaba el fallo de las sesiones sin gráfica ni kilómetros: este
      // camino —el más frecuente, porque corre en cada «Actualizar plan» y en
      // cada apertura de la app— escribía sesiones nuevas con el formato del
      // motor antiguo, sin `bloques` compilados. Convivían con las del v3 y el
      // resultado era un plan mitad y mitad: unas semanas con perfil y
      // kilómetros, otras en blanco.
      //
      // La política queda explícita: el v3 es la ÚNICA fuente de
      // prescripciones. El flujo de estado puede marcar ejecuciones —eso es lo
      // que hace `procesarEjecuciones` más arriba, con merge— pero no inventa
      // sesiones. Extender el plan es cosa de `escribirPlanV3`.
      const cfgV3 = (await db.doc(`users/${uid}/planConfig/current`).get()).data() as any;
      const vent = await mantenerVentana(uid, { ...plan, etpSegPorKm: etpNuevo }, hoy, ctx, genSemanas);
      if (cfgV3?.motorV3 === false && vent.nuevas.length > 0) {
        const batch = db.batch();
        for (const s of vent.nuevas) batch.set(db.doc(`users/${uid}/sessions/${s.fecha}`), s, { merge: true });
        await batch.commit();
      }

      // Actualizar el estado del plan rodante.
      //
      // BUG CORREGIDO (ago 2026, con capturas de la app: la tabla "Tus zonas
      // de ritmo" mostraba umbral 6:04/km mientras la sesión prescrita para
      // ESE MISMO día traía un tramo de "Umbral" a 5:12-5:38/km -- 46
      // segundos/km de diferencia). plan/current guarda el umbral en DOS
      // campos que deberían ser el mismo número (umbralSegPorKm, que lee
      // escribirPlanV3/motorV3.ts para prescribir, y etpSegPorKm, que lee el
      // front para pintar las zonas): al generar el plan se escriben juntos
      // desde el mismo valor, pero esta actualización -- la que corre en
      // CADA sync de Strava, cuando el ETP se recalibra -- solo tocaba
      // etpSegPorKm. Con `merge:true`, umbralSegPorKm se quedaba congelado
      // en lo que fuera al generar el plan, mientras etpSegPorKm seguía
      // avanzando con cada recalibración: dos "umbrales actuales" del mismo
      // atleta divergiendo con el tiempo, cada consumidor leyendo uno.
      // umbralSegPorKm se actualiza ahora en el mismo punto, siempre.
      await db.doc(`users/${uid}/plan/current`).set({
        etpSegPorKm: etpNuevo,
        umbralSegPorKm: etpNuevo,
        etpActualizadoEn: (etpCambio && tocaSemanal) ? hoy : plan.etpActualizadoEn,
        generadoHasta: vent.generadoHasta,
        proximaSemanaIdx: vent.proximaSemanaIdx,
        readiness: calcularReadiness(today.tsb, ctlActual).readiness,
        tsb: today.tsb, ctlActual, actualizadoEn: Date.now(),
        // Persistir el detalle completo del recálculo de ESTA corrida (ver
        // comentario en etpDetalle más arriba) -- si no tocaba recalcular
        // (etpDetalle null), no se toca lo que ya había, gracias al merge.
        ...(etpDetalle ? {
          criticalSpeed: etpDetalle.criticalSpeed ?? null,
          evidenceConfidence: etpDetalle.evidenceConfidence,
          // Desglose (R/Q/S/Cob) de ESTA corrida -- sin esto, una subida de
          // confianza nunca es auditable después del hecho (fisiólogo, ago
          // 2026): no se puede saber qué factor se movió.
          desglose: etpDetalle.desglose ?? null,
          incertidumbre: etpDetalle.incertidumbre ?? null,
          etpRazon: etpDetalle.razon,
          etpRecomendacion: etpDetalle.recomendacion,
          // Trazabilidad completa de la amortiguación (fisiólogo, ago 2026,
          // P0): "un mecanismo que no puede probar cuál era el valor que
          // amortiguó no está verificado, está plausible". Persiste el
          // etpAnteriorSegPorKm EXACTO que se usó en esta corrida, para
          // poder auditar si es un valor estable o el output de un
          // recálculo automático inmediatamente anterior.
          amortiguacion: etpDetalle.amortiguacion ?? null,
        } : {}),
      }, { merge: true });
    }

    // 5) ¿Hace falta un test? El motor no lo agenda solo: lo PROPONE.
    //    El atleta decide (decisión de producto). La propuesta vive en
    //    plan/current.testPropuesto y la app la muestra.
    try {
      const planAct = (await db.doc(`users/${uid}/plan/current`).get()).data() || {};
      const aplazadoHasta = planAct.testAplazadoHasta as string | undefined;
      const yaHayPropuesta = !!planAct.testPropuesto;

      // No proponer si el atleta lo aplazó y aún no pasa la fecha.
      const puedeProponer = !aplazadoHasta || hoy >= aplazadoHasta;

      if (puedeProponer && !yaHayPropuesta) {
        const todasSesiones = await leerVentana(uid, hoy);
        const rd = calcularReadiness(today.tsb, today.ctl);
        const propuesta = await evaluarTest(uid, todasSesiones, {
          evidenceConfidence: plan.evidenceConfidence ?? 0,
          readiness: rd.readiness,
          ctl: today.ctl,
          historial: inferirHistorial(actividades),
          // Punto 4 de la regla del coach: con sesgo direccional detectado,
          // el motor prioriza obtener evidencia nueva.
          sesgoInfraestimacion: sesgoInfraComputeState,
        }, hoy);
        if (propuesta) {
          await db.doc(`users/${uid}/plan/current`).set(
            { testPropuesto: propuesta, testAplazadoHasta: null }, { merge: true });
        }
      }
    } catch (e) { /* no crítico: el plan se muestra igual */ }

    // 6) Purga de memoria (60 días) — barato, corre en background.
    try { await purgarMemoria(uid, hoy); } catch (e) { /* no crítico */ }

    // 7) Devolver la ventana visible al frontend.
    sesionesVisibles = await leerVentana(uid, hoy);
    // Actividades que corriste pero que ninguna sesión reclamó. Cuentan para el
    // CTL pero antes no se veían en ningún lado.
    try {
      huerfanas = await actividadesHuerfanas(uid, actividades, hoy);
      // Persistir: actividadesHuerfanas solo mira 30 dias atras, asi que el
      // historial perdia las carreras libres viejas. Se guardan una vez, con
      // el id de Strava como clave: idempotente, no duplica.
      await guardarSesionesLibres(uid, huerfanas, plan.etpSegPorKm, fcMax, deps);
      // (guardarHuerfanas antiguo: escribia solo en actividades/, sin clasificar)
    } catch (e) { /* no crítico */ }
    // Fuerza, bici, natacion: se registran para verlas, no entran en la carga.
    try { await guardarCruzado(uid, raw); } catch (e) { /* no crítico */ }
    resumenFaseT = {
      etpSegPorKm: etpNuevo, etpCambio,
      ejecutadasNuevas: proc.actualizadas.filter((s) => s.estado === "ejecutada").length,
      saltadasNuevas: proc.actualizadas.filter((s) => s.estado === "saltada").length,
    };
  }

  // Serie del PMC para la gráfica: últimos 90 días. Ya lo calculamos entero
  // para llegar al estado de hoy; devolverlo cuesta ~3 KB y evita una función
  // aparte y un round-trip extra.
  const pmcSerie = pmc.slice(-90).map((p) => ({
    day: p.day, ctl: p.ctl, atl: p.atl, tsb: p.tsb,
  }));

  // Sueño y HRV desde Intervals: alimentan el panel de Condición física.
  // Va FUERA del bloque del plan a propósito — el sueño existe con plan o sin él.
  // Nunca crítico: si el atleta no tiene reloj que registre sueño, no pasa nada.
  try {
    const n = await sincronizarWellness(uid, iCred);
    console.log("wellness:", uid, n, "dias guardados");
  } catch (e: any) { console.error("wellness:", e?.message); }

  return {
    state: today, interpretation: interp, activities: acts.length, ultima,
    sesiones: sesionesVisibles, faseT: resumenFaseT, huerfanas,
    pmc: pmcSerie,
  };
}


/** Reparto del tiempo en zonas de FC, desde la serie de pulsaciones. */
function repartoZonas(hr: number[], zonas: Record<string, [number, number]>): Record<string, number> {
  const out: Record<string, number> = {};
  for (const m of hr) {
    for (const [z, [lo, hi]] of Object.entries(zonas)) {
      if (m >= lo && m <= hi) { out[z] = (out[z] || 0) + 1; break; }
    }
  }
  const total = Object.values(out).reduce((a, b) => a + b, 0) || 1;
  for (const z of Object.keys(out)) out[z] = Math.round((out[z] / total) * 1000) / 10;
  return out;
}

/** Guarda las carreras fuera del plan para que el historial no dependa de la
 *  ventana de 30 dias de actividadesHuerfanas.
 *
 *  COSTE: escribe SOLO las que faltan, y pide la serie de pulsaciones UNA vez
 *  por carrera (queda guardada). El comparador ya hacia esto para las sesiones
 *  del plan, pero las libres no pasan por ahi y se quedaban sin zonas. */
async function guardarHuerfanas(
  uid: string, lista: any[], tokens?: StravaTokens, fcmax?: number,
): Promise<void> {
  if (!lista || !lista.length) return;

  const fechas = lista.map((a) => a.fecha).sort();
  const yaEstan = new Set<string>();
  const snap = await db.collection(`users/${uid}/actividades`)
    .where("fecha", ">=", fechas[0])
    .select("stravaId")
    .get();
  snap.forEach((d) => yaEstan.add(String((d.data() as any).stravaId || d.id)));

  const faltan = lista.filter((a) => a && a.id && !yaEstan.has(String(a.id)));
  if (!faltan.length) return;

  const zfc1 = await zonasFCDelAtleta(uid, fcmax);
  const zonasFC = zfc1.zonas;

  const lote = db.batch();
  for (const a of faltan) {
    let distribZonas: Record<string, number> | null = null;
    if (zonasFC && tokens?.access_token) {
      try {
        const hr = await activityHrStream(tokens.access_token, a.id);
        if (hr && hr.length > 30) distribZonas = repartoZonas(hr, zonasFC as any);
      } catch (e) { /* sin pulsometro o sin permiso: se guarda igual */ }
    }
    lote.set(db.doc(`users/${uid}/actividades/${a.id}`), {
      stravaId: String(a.id),
      fecha: a.fecha,
      nombre: a.nombre || "Carrera",
      movingTimeS: a.movingTimeS || 0,
      distanciaM: a.distanciaM || 0,
      fcMedia: a.fcMedia || null,
      desnivelM: a.desnivelM || null,
      sport: a.sport || "Run",
      ...(distribZonas ? { distribZonas } : {}),
      at: Date.now(),
    }, { merge: true });
  }
  await lote.commit();
}

export const computeState = onCall({ secrets }, async (req) => {
  const uid = req.auth?.uid;
  if (!uid) throw new HttpsError("unauthenticated", "Requiere sesion");
  await assertBeta(uid);
  return computeStateCore(uid);
});

/** 3) Generar plan: lee config + estado real + pico histórico, corre el motor. */
export const generatePlan = onCall({ secrets }, async (req) => {
  const uid = req.auth?.uid;
  if (!uid) throw new HttpsError("unauthenticated", "Requiere sesión");
  await assertBeta(uid);

  // Config del plan (la que guarda el configurador)
  const cfg = await leerConfigMigrada(uid);
  if (!cfg) throw new HttpsError("failed-precondition", "Configura tu plan primero");

  // Validar ANTES de correr el motor. Un documento a medio escribir (p.ej. sin
  // `diasEntreno`) producía un TypeError opaco: "Error generando plan: INTERNAL".
  // Ahora el atleta recibe un mensaje accionable y el frontend lo lleva a Configurar.
  const problemaConfig = validarPlanConfig(cfg);
  if (problemaConfig) {
    throw new HttpsError("failed-precondition", problemaConfig);
  }

  // Estado + pico histórico + FCmáx desde datos reales
  const { pmc, acts, fcmaxObs, tokens, raw, iCred } = await traerYCalcular(uid);
  const today = pmc[pmc.length - 1];
  const ctlActual = today.ctl;
  const ctlPico = Math.max(...pmc.map((p) => p.ctl)); // pico del histórico
  const fcmax = fcmaxObs > 120 ? fcmaxObs : 190; // fallback si no hay FC fiable

  // ===== CAPACIDAD: el ETP (Estimated Threshold Pace) =====
  // Estimado desde Critical Speed. NO baja porque el atleta esté desentrenado.
  const etp = await calcularETPDelAtleta(tokens.access_token, raw, acts, fcmaxObs, iCred);
  const umbralSegPorKm = etp.etpSegPorKm;   // el planner sigue usando este nombre

  // ===== DISPONIBILIDAD: el Readiness =====
  // Qué porcentaje de esa capacidad puede expresar HOY, con riesgo aceptable.
  //   Fatigue State (TSB)  x  Training Capacity Modifier (CTL)
  const tsb = today.tsb;
  const readiness: ReadinessResult = calcularReadiness(tsb, ctlActual);

  // ===== CAPACIDAD DEMOSTRADA =====
  // El fisiólogo, comparando el plan contra Garmin: «Un atleta que hace 17 km
  // controlados ha demostrado que tolera ese volumen, aunque su CTL sea bajo.
  // Esa evidencia debe actuar como límite inferior.»
  let volumenMinimoLargo: number | null = null;
  try {
    const hoyCap = hoyLocal();
    const snapSes = await db.collection(`users/${uid}/sessions`).get();
    const sesionesEjec = snapSes.docs.map((d: FirebaseFirestore.QueryDocumentSnapshot) => d.data() as Sesion);
    // Las huérfanas cuentan igual: el atleta las corrió.
    const extras = aActividadesStrava(raw)
      .filter((a) => a.sport.toLowerCase().includes("run") && a.movingTimeS >= 1200)
      .map((a) => ({
        fecha: a.fecha, duracionMin: a.movingTimeS / 60,
        distanciaKm: a.distanciaM / 1000,
        deriva: null, execution: null,
      }));
    const cap = calcularCapacidadDemostrada(sesionesEjec, hoyCap, extras);
    volumenMinimoLargo = cap.volumenMinimoMin;
  } catch (e) { /* sin capacidad demostrada, el plan sigue */ }

  // Generar bloque de 4 semanas (1 ciclo 3:1)
  // Segunda red: si el motor detecta una config imposible, no es un fallo interno,
  // es un problema de configuración del atleta. Se comunica como tal.
  let plan;
  try {
    // Nivel 4 (coach): si incertidumbre detecto posible INFRAESTIMACION del ETP,
    // el motor no corrige el ETP — cambia la estrategia de prescripcion.
    // Lógica en sesgoInfraestimacionDe() -- ÚNICA fuente (ver ese comentario).
    const sesgoInfra = sesgoInfraestimacionDe((etp.incertidumbre as any)?.banderas);
    plan = generarBloque({ ctlActual, ctlPico, fcmax, config: cfg, numSemanas: 4,
      umbralSegPorKm, tsb,
      volumenMinimoLargoMin: volumenMinimoLargo,
      evidenceConfidence: etp.evidenceConfidence,
      sesgoInfraestimacion: sesgoInfra });
  } catch (e) {
    if (e instanceof ConfigInvalidaError) {
      throw new HttpsError("failed-precondition",
        "Tu configuración de plan está incompleta. Configura tus días de entreno y vuelve a intentar.");
    }
    throw e;
  }

  // ===== FASE T: escribir SESIONES individuales, no un blob =====
  // Regeneración limpia (decisión del atleta): borrar sesiones futuras previas y
  // reconstruir. Las PASADAS no se tocan: su historia es inmutable.
  const hoy = hoyLocal();
  const inicioPlan = isoDayT(mondayOfT(new Date(hoy + "T12:00:00Z")));

  // Borrar sesiones futuras (>= hoy) para regenerar limpio; conservar el pasado.
  // NUNCA se borra lo ya ejecutado ni lo saltado: aunque una sesión ejecutada
  // sea de hoy (>= hoy), su historia es inmutable. Sin esta guarda, regenerar
  // el plan —o mover la fecha de carrera— borraba la carrera que el atleta
  // acababa de correr, dejándola invisible en el historial.
  const futuras = await db.collection(`users/${uid}/sessions`).where("fecha", ">=", hoy).get();
  if (!futuras.empty) {
    const b = db.batch();
    futuras.forEach((d: FirebaseFirestore.QueryDocumentSnapshot) => {
      const s = d.data() as any;
      if (s.estado === "ejecutada" || s.estado === "saltada" || s.ejecucion) return;
      b.delete(d.ref);
    });
    await b.commit();
  }

  // Convertir las semanas del planner en sesiones.
  const ctxGen: ContextoMotor = {
    etpSegPorKm: etp.etpSegPorKm ?? null,
    readiness: readiness.readiness,
    evidenceConfidence: etp.evidenceConfidence,
  };
  const semanasGen: SemanaGenerada[] = plan.map((s: any, i: number) => ({ semanaIdx: i, dias: s.dias }));
  const existentesPasado = new Map<string, Sesion>();
  const { construirSesiones } = await import("./motorSesiones");
  const { nuevas } = construirSesiones(semanasGen, inicioPlan, 0, hoy, ctxGen, existentesPasado);

  // Si este atleta ya está conmutado al motor v3, el antiguo no escribe: sus
  // sesiones pisarían las del v3 en cuanto se regenerara el plan, que es
  // justo lo que pasaba al reconfigurar el objetivo.
  const cfgMotor = (await db.doc(`users/${uid}/planConfig/current`).get()).data() as any;
  if (cfgMotor?.motorV3 !== false) {
    const { escribirPlanV3 } = await import("./motorV3");
    const r = await escribirPlanV3(uid);
    return { ok: true, motor: "v3", ...r };
  }

  if (nuevas.length > 0) {
    const chunks: Sesion[][] = [];
    for (let i = 0; i < nuevas.length; i += 400) chunks.push(nuevas.slice(i, i + 400));
    for (const chunk of chunks) {
      const b = db.batch();
      for (const s of chunk) b.set(db.doc(`users/${uid}/sessions/${s.fecha}`), s);
      await b.commit();
    }
  }

  const generadoHasta = nuevas.reduce((max, s) => (s.fecha > max ? s.fecha : max), inicioPlan);

  // Estado del plan rodante (reemplaza al blob de 4 semanas).
  const planRodante: PlanRodante = {
    inicioPlan,
    generadoHasta,
    proximaSemanaIdx: plan.length,
    etpSegPorKm: etp.etpSegPorKm ?? null,
    evidenceConfidence: etp.evidenceConfidence,
    etpRazon: etp.razon,
    etpRecomendacion: etp.recomendacion,
    etpActualizadoEn: hoy,
    readiness: readiness.readiness,
    fatigueState: readiness.fatigueState,
    readinessAccion: readiness.accion,
    readinessRecomendacion: readiness.recomendacion,
    advertencia: readiness.advertencia ?? null,
    ctlActual, ctlPico, tsb, fcmax,
    objetivo: cfg.objetivo,
    momento: plan[0].etiqueta,
    actualizadoEn: Date.now(),
  };
  await db.doc(`users/${uid}/plan/current`).set({
    ...planRodante,
    // Compat con el frontend actual mientras migra a leer sesiones:
    umbralSegPorKm: etp.etpSegPorKm ?? null,
    criticalSpeed: etp.criticalSpeed ?? null,
    desglose: etp.desglose ?? null,
    incertidumbre: etp.incertidumbre ?? null,
    amortiguacion: etp.amortiguacion ?? null,
    generadoEn: Date.now(),
    semanas: plan,   // el frontend viejo aún lo lee; se quitará al migrar la UI
  });

  // Histórico: snapshot del día. La serie arranca cuando se despliega esto y crece.
  await guardarSnapshotUmbral(uid, hoyLocal(), {
    umbralSegPorKm: etp.etpSegPorKm ?? null,
    fcUmbral: null,   // el ETP ya no depende de una FC umbral
    ctl: ctlActual ?? null,
    atl: today.atl ?? null,
    tsb: tsb ?? null,
    motivo: etp.razon ?? null,
  });

  return {
    plan, ctlActual, ctlPico, fcmax, momento: plan[0].momento,
    // Capacidad
    umbralSegPorKm: etp.etpSegPorKm,
    etpSegPorKm: etp.etpSegPorKm,
    evidenceConfidence: etp.evidenceConfidence,
    etpRazon: etp.razon,
    etpRecomendacion: etp.recomendacion,
    criticalSpeed: etp.criticalSpeed,
    // Disponibilidad
    tsb,
    readiness: readiness.readiness,
    fatigueState: readiness.fatigueState,
    readinessAccion: readiness.accion,
    readinessRecomendacion: readiness.recomendacion,
    advertencia: readiness.advertencia ?? null,
    // compat con el frontend actual
    umbralMotivo: etp.razon,
  };
});


/** 4) Comparar planeado vs ejecutado: para cada entreno pasado, busca la carrera
 *  de Strava de ese día y evalúa si se cumplió la intención del entreno. */
export const compararPlan = onCall({ secrets }, async (req) => {
  const uid = req.auth?.uid;
  if (!uid) throw new HttpsError("unauthenticated", "Requiere sesión");
  await assertBeta(uid);

  // Traer el plan actual
  const planSnap = await db.doc(`users/${uid}/plan/current`).get();
  if (!planSnap.exists) throw new HttpsError("failed-precondition", "No hay plan para comparar");
  const planData = planSnap.data()!;
  const fcmax = (planData.fcmax as number) || 190;
  const zfc = await zonasFCDelAtleta(uid, fcmax);
  const zonasFC = zfc.zonas;

  // Traer tokens + actividades recientes
  const snap = await db.doc(`users/${uid}/connections/strava`).get();
  if (!snap.exists) throw new HttpsError("failed-precondition", "Strava no conectado");
  let tokens = JSON.parse(decrypt(snap.data()!.enc as string)) as StravaTokens;
  tokens = await ensureFresh(tokens);
  await db.doc(`users/${uid}/connections/strava`).set({ enc: encrypt(JSON.stringify(tokens)) }, { merge: true });

  const after = Math.floor(Date.now() / 1000) - 30 * 24 * 3600; // últimos 30 días
  const rawAll = (await listActivities(tokens.access_token, after)) as any[];
  // Solo carreras de más de 10 min
  const carreras = rawAll.filter((r) => {
    const mt = r.moving_time ?? r.summary?.moving_time ?? 0;
    const sp = (r.sport_type ?? r.type ?? "").toLowerCase();
    return mt >= 600 && sp.includes("run");
  });

  // Fecha (YYYY-MM-DD) de cada carrera
  function fechaDe(r: any): string {
    const s = r.start_date_local ?? r.start_local ?? r.start_date ?? "";
    return s ? String(s).slice(0, 10) : "";
  }

  // Recorrer los entrenos del plan que ya pasaron (fecha <= hoy) y compararlos
  const hoy = new Date();
  const resultados: any[] = [];
  const semanas = (planData.semanas as any[]) || [];
  const generadoEn = planData.generadoEn as number;

  for (let si = 0; si < semanas.length; si++) {
    const sem = semanas[si];
    for (const d of (sem.dias as EntrenoDia[])) {
      if (d.familia === "descanso") continue;
      // fecha real del entreno (anclada al lunes de la semana del plan)
      const fechaStr = fechaEntrenoStr(generadoEn, si, d.dia);
      const fechaEntreno = new Date(fechaStr + "T12:00:00");
      if (fechaEntreno > hoy) continue; // aún no toca

      // buscar carrera de ese día
      const match = carreras.find((r) => fechaDe(r) === fechaStr);
      let ejec: ActividadEjecutada | null = null;
      if (match) {
        const hrStream = await activityHrStream(tokens.access_token, match.id);
        ejec = {
          fecha: fechaStr, sport: "run",
          distanciaM: match.distance ?? match.summary?.distance ?? 0,
          movingTimeS: match.moving_time ?? match.summary?.moving_time ?? 0,
          hrStream: hrStream ?? undefined,
          relativeEffort: match.relative_effort ?? match.summary?.relative_effort ?? null,
        };
      }
      const r = compararEntreno(d, ejec, zonasFC as any);
      resultados.push({ fecha: fechaStr, dia: d.dia, semana: si + 1, ...r });
    }
  }

  return { resultados, total: resultados.length };
});


/** 5) Conectar Intervals.icu: recibe SOLO la API Key, deduce el Athlete ID
 *  y guarda ambos cifrados. Menos fricción: el usuario pega una sola cosa. */
export const conectarIntervals = onCall({ secrets }, async (req) => {
  const uid = req.auth?.uid;
  if (!uid) throw new HttpsError("unauthenticated", "Requiere sesión");
  await assertBeta(uid);
  const apiKey = String(req.data?.apiKey ?? "").trim();
  if (!apiKey) throw new HttpsError("invalid-argument", "Falta la API Key");

  // Deducir el Athlete ID desde la propia key (Intervals: /athlete/0 = dueño de la key).
  const athleteId = await resolveAthleteId(apiKey);
  if (!athleteId) {
    throw new HttpsError("invalid-argument", "API Key inválida. Revisa que la copiaste completa desde Intervals.icu (Settings → Developer).");
  }

  await db.doc(`users/${uid}/connections/intervals`).set({ enc: encrypt(JSON.stringify({ apiKey, athleteId })) });
  return { ok: true, athleteId };
});

/**
 * Núcleo de "guardar objetivo + disponibilidad", con la misma validación que
 * usa el motor (`validarObjetivo`) para que nunca entre basura — sea el
 * atleta guardando lo suyo o el coach configurándolo desde admin.
 */
export async function guardarObjetivoDe(uid: string, objetivoIn: any, dispIn: any) {
  // 1) Validar el objetivo con la misma logica del motor.
  const errObj = validarObjetivo(objetivoIn);
  if (errObj) throw new HttpsError("invalid-argument", errObj);

  // 2) Validar disponibilidad.
  const dias: string[] = Array.isArray(dispIn?.diasEntreno) ? dispIn.diasEntreno : [];
  if (dias.length < 2) {
    throw new HttpsError("invalid-argument", "Elige al menos 2 días de entreno.");
  }
  const diaLargo = dispIn?.diaLargo;
  if (!diaLargo || !dias.includes(diaLargo)) {
    throw new HttpsError("invalid-argument", "El día de carrera larga debe estar entre los días de entreno.");
  }
  const min = Number(dispIn?.minPorSesion);
  if (!Number.isFinite(min) || min < 20 || min > 180) {
    throw new HttpsError("invalid-argument", "Los minutos por sesión deben estar entre 20 y 180.");
  }

  // 3) Construir el objetivo SOLO con los campos de su tipo (evita arrastrar
  //    campos contradictorios, p.ej. una carrera con metaForma vieja).
  const ahora = Date.now();
  const ref = db.doc(`users/${uid}/planConfig/current`);
  const prev = await ref.get();
  const prevObj: any = prev.exists ? (prev.data() as any)?.objetivo : null;

  let objetivo: any;
  if (objetivoIn.tipo === "carrera") {
    objetivo = {
      tipo: "carrera",
      distanciaPreset: objetivoIn.distanciaPreset ?? null,
      distanciaKm: objetivoIn.distanciaPreset === "custom" ? (objetivoIn.distanciaKm ?? null) : null,
      fechaCarrera: objetivoIn.fechaCarrera,
      tiempoMetaSeg: objetivoIn.tiempoMetaSeg ?? null,
    };
    // Carreras de preparación (opcional, estilo "carrera de afinamiento" de
    // Runna): cada una se valida por separado contra ESTE objetivo -- una
    // carrera de prep solo tiene sentido relativa a su carrera meta.
    if (Array.isArray(objetivoIn.carrerasPrep) && objetivoIn.carrerasPrep.length) {
      for (const cp of objetivoIn.carrerasPrep) {
        const errCp = validarCarreraPrep(objetivo, cp);
        if (errCp) throw new HttpsError("invalid-argument", errCp);
      }
      objetivo.carrerasPrep = objetivoIn.carrerasPrep.map((cp: any) => ({
        fecha: cp.fecha, distanciaKm: Number(cp.distanciaKm),
        enfoque: cp.enfoque, nombre: cp.nombre || null,
      }));
    }
  } else {
    objetivo = {
      tipo: "forma",
      metaForma: objetivoIn.metaForma,
      horizonteSemanas: objetivoIn.horizonteSemanas ?? 12,
    };
  }
  objetivo.creadoEn = prevObj?.creadoEn ?? ahora;
  objetivo.actualizadoEn = ahora;

  // Reemplazo total del campo objetivo: borra el mapa viejo y escribe el nuevo,
  // para que no sobrevivan campos de otro tipo.
  const { FieldValue } = await import("firebase-admin/firestore");
  await ref.set({ objetivo: FieldValue.delete() }, { merge: true }).catch(() => {});
  await ref.set({
    objetivo,
    disponibilidad: { diasEntreno: dias, diaLargo, minPorSesion: min },
    actualizadoEn: ahora,
    ...(prev.exists ? {} : { creadoEn: ahora }),
  }, { merge: true });
}

/** Guarda el objetivo + disponibilidad del atleta con validacion en el backend.
 *  El front YA NO escribe directo a Firestore: llama a esta funcion, que valida
 *  con validarObjetivo (la misma que usa el motor) para que nunca entre basura. */
export const guardarObjetivo = onCall({ secrets }, async (req) => {
  const uid = req.auth?.uid;
  if (!uid) throw new HttpsError("unauthenticated", "Requiere sesión");
  await assertBeta(uid);
  await guardarObjetivoDe(uid, req.data?.objetivo, req.data?.disponibilidad);
  return { ok: true };
});

/**
 * Núcleo compartido de "enviar el plan a Intervals.icu → Garmin".
 *
 * Extraído de `enviarAReloj` para que la variante admin (`enviarATodosLosRelojes`)
 * empuje exactamente lo mismo, por el mismo camino, en vez de reimplementar la
 * llamada a Intervals con otro criterio (el anti-patrón de "dos representaciones
 * de la misma sesión por caminos distintos" que ya pagamos antes en este motor).
 * Borra los entrenos de Threshold previos en el rango (evita duplicados/huérfanos)
 * y reenvía. Lanza si el atleta no tiene Intervals.icu conectado o no hay
 * sesiones en el rango — el llamador decide si eso es fatal o se salta.
 */
/**
 * Borra los entrenos de Threshold (y del legacy TrainIQ) que ya están en el
 * calendario de Intervals.icu del atleta, en el rango dado. No toca nada en
 * Firestore ni requiere que haya sesiones nuevas para enviar — a diferencia
 * de `enviarPlanAIntervalsDe`, sirve para el caso "vaciar el reloj" sin
 * reemplazar por nada (p. ej. al eliminar el plan de un atleta desde admin).
 * Silenciosa si no tiene Intervals.icu conectado: no hay nada que limpiar.
 */
export async function limpiarEventosRelojDe(uid: string, oldest: string, newest: string): Promise<number> {
  const cSnap = await db.doc(`users/${uid}/connections/intervals`).get();
  if (!cSnap.exists) return 0;
  const { apiKey, athleteId } = JSON.parse(decrypt(cSnap.data()!.enc as string));
  try {
    return await deleteThresholdEvents(
      apiKey, athleteId, [prefijoThreshold(uid), prefijoLegacyTrainIQ(uid)], oldest, newest);
  } catch (e) { return 0; }
}

async function enviarPlanAIntervalsDe(uid: string, soloFecha: string | null) {
  const cSnap = await db.doc(`users/${uid}/connections/intervals`).get();
  if (!cSnap.exists) throw new HttpsError("failed-precondition", "Conecta Intervals.icu primero");
  const { apiKey, athleteId } = JSON.parse(decrypt(cSnap.data()!.enc as string));

  const hoy = new Date(); hoy.setHours(0, 0, 0, 0);
  const hoyStr = soloFecha || hoy.toISOString().slice(0, 10);
  const finRango = new Date(hoy); finRango.setDate(finRango.getDate() + 45);
  const newest = soloFecha || finRango.toISOString().slice(0, 10);

  // Borrar los entrenos de Threshold previos en el rango va ANTES de mirar si
  // hay sesiones nuevas. Antes iba después de esa comprobación: si un atleta
  // se quedaba sin sesiones (plan borrado, cambio a coach externo...), la
  // función tiraba error antes de limpiar, y los entrenos viejos se quedaban
  // huérfanos en el reloj para siempre.
  const borrados = await limpiarEventosRelojDe(uid, hoyStr, newest);

  // ===== FASE T: enviar desde las SESIONES, no del blob =====
  const snap = await db.collection(`users/${uid}/sessions`)
    .where("fecha", ">=", hoyStr).where("fecha", "<=", newest).get();
  if (snap.empty) throw new HttpsError("failed-precondition", "No hay sesiones para enviar");

  // empujar solo sesiones PENDIENTES (no reenviar ejecutadas ni saltadas)
  let enviados = 0;
  const sesiones = snap.docs.map((d: FirebaseFirestore.QueryDocumentSnapshot) => d.data() as Sesion).sort((a: Sesion, b: Sesion) => a.fecha.localeCompare(b.fecha));
  let omitidosNatacion = 0;
  for (const s of sesiones) {
    if (s.prescripcion.familia === "descanso") continue;
    // Natación todavía no tiene su Workout Compiler (entrenoAIntervals solo
    // sabe generar sintaxis de running: pace en /km, tipo "Run"). Enviarla
    // igual produciría un entreno sin sentido en el reloj. Se omite adrede
    // hasta que exista el mapeo propio para Swim.
    if ((s.prescripcion as any).deporte === "natacion") { omitidosNatacion++; continue; }
    // Al pedir una fecha concreta el atleta sabe lo que hace (p. ej. la cambio
    // a mano en el reloj), asi que ahi si se permite reenviar.
    if (!soloFecha && (s.estado === "ejecutada" || s.estado === "saltada")) continue;
    // Reconstruir el EntrenoDia que espera entrenoAIntervals desde la prescripción.
    const d: EntrenoDia = {
      dia: s.dia, familia: s.prescripcion.familia as any, titulo: s.prescripcion.titulo,
      duracionMin: s.prescripcion.duracionMin, zona: s.prescripcion.zona,
      estructura: s.prescripcion.estructura, tssEstimado: s.prescripcion.tssEstimado,
      bloques: s.prescripcion.bloques as any,
    } as EntrenoDia;
    await pushEvent(apiKey, athleteId, entrenoAIntervals(d, uid, s.fecha, s.semanaIdx));
    enviados++;
  }
  return { ok: true, enviados, borrados, omitidosNatacion };
}

/** 6) Enviar el plan restante (desde HOY) a Intervals.icu → Garmin.
 *  Borra los entrenos de Threshold previos (evita duplicados/huérfanos) y reenvía. */
export const enviarAReloj = onCall({ secrets }, async (req) => {
  const uid = req.auth?.uid;
  if (!uid) throw new HttpsError("unauthenticated", "Requiere sesión");
  await assertBeta(uid);

  // Con `fecha` se envia UNA sesion; sin ella, el plan entero. El boton por
  // entreno necesitaba esto: antes solo existia el envio completo, que borra y
  // reescribe los 45 dias en Intervals para reenviar un solo dia.
  const soloFecha: string | null = (req.data && typeof req.data.fecha === "string")
    ? req.data.fecha : null;
  return enviarPlanAIntervalsDe(uid, soloFecha);
});

/**
 * 6b) ADMIN — reenvía el plan completo de TODOS los atletas con Intervals.icu
 * conectado. Pensada para el día que un cambio de motor (ej. calentamiento o
 * ritmo) ya se regeneró en Firestore vía `regenerarTodos` y hace falta que
 * también llegue a los relojes, sin que cada atleta tenga que entrar a la app
 * y tocar el botón uno por uno.
 *
 * Reusa `enviarPlanAIntervalsDe`: mismo camino que el envío individual, nunca
 * una segunda implementación de la llamada a Intervals con otro criterio.
 * Nunca falla en bloque: un atleta sin Intervals conectado, o sin sesiones en
 * rango, se anota como "sin acción" y se sigue con el resto.
 */
export const enviarATodosLosRelojes = onCall({ secrets, timeoutSeconds: 540, memory: "1GiB" }, async (req) => {
  await assertAdmin(req.auth?.uid);
  const refs = await db.collection("users").listDocuments();
  const out: { uid: string; ok: boolean; enviados?: number; borrados?: number; motivo?: string }[] = [];
  for (const ref of refs) {
    const uid = ref.id;
    try {
      const conn = await ref.collection("connections").doc("intervals").get();
      if (!conn.exists) { out.push({ uid, ok: false, motivo: "sin Intervals.icu conectado" }); continue; }
      const r = await enviarPlanAIntervalsDe(uid, null);
      out.push({ uid, ok: true, enviados: r.enviados, borrados: r.borrados });
    } catch (e: any) {
      out.push({ uid, ok: false, motivo: e?.message || "error" });
    }
  }
  return { ok: true, atletas: out };
});

/** 7) PASO 5 — Revisar desvío: corre el comparador y decide si SUGERIR ajuste. */
export const revisarDesvio = onCall({ secrets }, async (req) => {
  const uid = req.auth?.uid;
  if (!uid) throw new HttpsError("unauthenticated", "Requiere sesión");
  await assertBeta(uid);

  const planSnap = await db.doc(`users/${uid}/plan/current`).get();
  if (!planSnap.exists) throw new HttpsError("failed-precondition", "No hay plan");
  const planData = planSnap.data()!;
  const fcmax = (planData.fcmax as number) || 190;
  const zfc = await zonasFCDelAtleta(uid, fcmax);
  const zonasFC = zfc.zonas;

  const snap = await db.doc(`users/${uid}/connections/strava`).get();
  if (!snap.exists) throw new HttpsError("failed-precondition", "Strava no conectado");
  let tokens = JSON.parse(decrypt(snap.data()!.enc as string)) as StravaTokens;
  tokens = await ensureFresh(tokens);
  await db.doc(`users/${uid}/connections/strava`).set({ enc: encrypt(JSON.stringify(tokens)) }, { merge: true });

  const after = Math.floor(Date.now() / 1000) - 21 * 24 * 3600; // últimas 3 semanas
  const rawAll = (await listActivities(tokens.access_token, after)) as any[];
  const carreras = rawAll.filter((r) => {
    const mt = r.moving_time ?? 0; const sp = (r.sport_type ?? r.type ?? "").toLowerCase();
    return mt >= 600 && sp.includes("run");
  });
  const fechaDe = (r: any) => String(r.start_date_local ?? r.start_date ?? "").slice(0, 10);

  const hoy = new Date();
  const generadoEn = planData.generadoEn as number;
  const semanas = (planData.semanas as any[]) || [];
  const resultados: any[] = [];
  for (let si = 0; si < semanas.length; si++) {
    for (const d of (semanas[si].dias as EntrenoDia[])) {
      if (d.familia === "descanso") continue;
      const fechaStr = fechaEntrenoStr(generadoEn, si, d.dia);
      if (new Date(fechaStr + "T12:00:00") > hoy) continue;
      const match = carreras.find((r) => fechaDe(r) === fechaStr);
      let ejec: ActividadEjecutada | null = null;
      if (match) {
        const hrStream = await activityHrStream(tokens.access_token, match.id);
        ejec = { fecha: fechaStr, sport: "run", distanciaM: match.distance ?? 0,
          movingTimeS: match.moving_time ?? 0, hrStream: hrStream ?? undefined,
          relativeEffort: match.relative_effort ?? null };
      }
      resultados.push(compararEntreno(d, ejec, zonasFC as any));
    }
  }
  const desvio = detectarDesvio(resultados, undefined, undefined);
  return { desvio, evaluados: resultados.length };
});



/**
 * 7) Aceptar el test propuesto.
 *
 * El motor propone, el atleta decide. Esta función convierte la sesión elegida
 * en el test prescrito, sustituyendo el entreno de calidad. Nunca se añade
 * carga: el test ocupa el lugar de otra sesión.
 */
export const aceptarTest = onCall({ secrets }, async (req) => {
  const uid = req.auth?.uid;
  if (!uid) throw new HttpsError("unauthenticated", "Requiere sesión");
  await assertBeta(uid);

  const planSnap = await db.doc(`users/${uid}/plan/current`).get();
  const plan = planSnap.data() || {};
  const prop = plan.testPropuesto;
  if (!prop || !prop.fechaSustituir) {
    throw new HttpsError("failed-precondition", "No hay ningún test propuesto");
  }

  try {
    await agendarTest(uid, prop.fechaSustituir, prop.decision.duracionMin, plan.etpSegPorKm ?? null);
  } catch (e: any) {
    throw new HttpsError("failed-precondition", e.message || "No se pudo agendar el test");
  }

  return {
    ok: true,
    fecha: prop.fechaSustituir,
    duracionMin: prop.decision.duracionMin,
  };
});

/**
 * 8) Aplazar el test propuesto.
 * El atleta dijo "ahora no". El motor no insiste: espera 7 días antes de
 * volver a proponerlo. Un test que se siente impuesto no se hace bien.
 */
export const aplazarTestPrescrito = onCall({ secrets }, async (req) => {
  const uid = req.auth?.uid;
  if (!uid) throw new HttpsError("unauthenticated", "Requiere sesión");
  await assertBeta(uid);
  const hoy = hoyLocal();
  await aplazarTest(uid, hoy);
  return { ok: true };
});

/**
 * 9) El Evidence Ledger: por qué cambió tu ritmo umbral.
 *
 * Cada entrada es un evento con su causa y su evidencia. Es la auditoría del
 * motor: el atleta ve por qué cambió su umbral, y nosotros podemos depurar
 * cuando algo no cuadra.
 */
export const leerEtpLedger = onCall({ secrets }, async (req) => {
  const uid = req.auth?.uid;
  if (!uid) throw new HttpsError("unauthenticated", "Requiere sesión");
  await assertBeta(uid);
  const entradas = await ledger.leerLedger(uid);
  return { entradas };
});
export { avisoNocturno, resumenSemanal } from "./avisoNocturno";


async function uidsConStrava(): Promise<string[]> {
  const users = await db.collection("users").listDocuments();
  const out: string[] = [];
  for (const u of users) {
    const c = await u.collection("connections").doc("strava").get();
    if (c.exists) out.push(u.id);
  }
  return out;
}

/**
 * Versión bajo demanda de recalcularPeriodico, para admin.
 *
 * El recálculo automático corre dos veces al día (5am/7pm Bogotá). Este
 * botón existe para cuando el admin necesita el resultado YA -- por ejemplo,
 * para auditar la cobertura de duraciones de Critical Speed sin esperar al
 * próximo ciclo. Mismo cuerpo que recalcularPeriodico, gateado a admin en
 * vez de al scheduler.
 */
export const recalcularEtpTodos = onCall({ secrets, timeoutSeconds: 540 }, async (req) => {
  await assertAdmin(req.auth?.uid);
  const uids = await uidsConStrava();
  const out: { uid: string; ok: boolean; motivo?: string }[] = [];
  for (const uid of uids) {
    try {
      await computeStateCore(uid, true);   // forzarETP: salta la compuerta semanal
      const c = (await db.doc(`users/${uid}/planConfig/current`).get()).data() as any;
      if (c?.motorV3 !== false) {
        const { escribirPlanV3 } = await import("./motorV3");
        await escribirPlanV3(uid).catch((e: any) =>
          console.error("recalcularEtpTodos: v3 falló con", uid, e?.message));
      }
      out.push({ uid, ok: true });
    } catch (e: any) {
      out.push({ uid, ok: false, motivo: e?.message || "error" });
    }
  }
  return { ok: true, atletas: out };
});

export const recalcularPeriodico = onSchedule(
  { schedule: "0 5,19 * * *", timeZone: "America/Bogota", region: "us-central1", secrets, timeoutSeconds: 540 },
  async () => {
    const uids = await uidsConStrava();
    let ok = 0; let err = 0;
    for (const uid of uids) {
      try {
        await computeStateCore(uid);
        // Los atletas conmutados al v3 reciben su plan del motor nuevo. Sin
        // esto, el recálculo periódico devolvía el plan viejo cada tres horas.
        const c = (await db.doc(`users/${uid}/planConfig/current`).get()).data() as any;
        if (c?.motorV3 !== false) {
          const { escribirPlanV3 } = await import("./motorV3");
          await escribirPlanV3(uid).catch((e: any) =>
            console.error("v3 falló con", uid, e?.message));
        }
        ok++;
      }
      catch (e: any) { err++; console.error("recalcularPeriodico: fallo con", uid, e?.message); }
    }
    console.log(`recalcularPeriodico: ${ok} recalculados, ${err} con error`);
  }
);


/**
 * Resumen push tras subir una actividad.
 *
 * El atleta acaba de correr: es el momento en que mas quiere ver el resultado.
 * Se manda una sola notificacion con lo que hizo y como quedo su estado.
 *
 * Silencioso a proposito si no hay token: no todos activan recordatorios.
 */
async function avisarResultado(uid: string, actividadId: number) {
  const userRef = db.collection("users").doc(uid);
  const pushSnap = await userRef.collection("connections").doc("push").get();
  const push = pushSnap.exists ? (pushSnap.data() as any) : null;
  if (!push?.activo || !push?.token) return;

  // No repetir si ya avisamos de ESTA actividad (Strava manda create y update).
  if (push.ultimaActividadAvisada === actividadId) return;

  const hoy = hoyLocal();
  const st = await userRef.collection("state").doc(hoy).get();
  const ctl = (st.data() as any)?.ctl;
  const tsb = (st.data() as any)?.tsb;

  const ses = await userRef.collection("sessions").doc(hoy).get();
  const d = ses.exists ? (ses.data() as any) : null;
  const ej = d?.ejecucion;

  let titulo = "Actividad registrada";
  let cuerpo = "";

  if (ej) {
    const min = Math.round((ej.movingTimeS || 0) / 60);
    const km = ej.distanciaM ? (ej.distanciaM / 1000).toFixed(1) : null;
    const paceS = ej.movingTimeS && ej.distanciaM
      ? Math.round(ej.movingTimeS / (ej.distanciaM / 1000)) : null;
    const pace = paceS ? `${Math.floor(paceS / 60)}:${String(paceS % 60).padStart(2, "0")}/km` : null;

    const grado = d?.analisis?.grado || d?.analisis?.cumplimiento;
    titulo = grado ? `Entreno ${String(grado).toLowerCase()}` : "Entreno registrado";
    cuerpo = [
      [min ? `${min} min` : null, km ? `${km} km` : null, pace].filter(Boolean).join(" \u00b7 "),
      typeof ctl === "number" ? `Base ${Math.round(ctl * 10) / 10}` : null,
      typeof tsb === "number" ? `frescura ${tsb > 0 ? "+" : ""}${tsb}` : null,
    ].filter(Boolean).join(". ");
  } else {
    cuerpo = typeof ctl === "number"
      ? `Tu estado ya esta actualizado. Base ${Math.round(ctl * 10) / 10}.`
      : "Tu estado ya esta actualizado.";
  }

  try {
    await getMessaging().send({
      token: push.token,
      data: { titulo, cuerpo, tag: "resultado-entreno", url: "/" },
      webpush: { headers: { Urgency: "high", TTL: "21600" }, fcmOptions: { link: "/" } },
    });
    await pushSnap.ref.set({ ultimaActividadAvisada: actividadId }, { merge: true });
  } catch (e: any) {
    console.error("avisarResultado:", e?.message);
  }
}

export const stravaWebhook = onRequest({ secrets, cors: false }, async (req, res) => {
  if (req.method === "GET") {
    const challenge = req.query["hub.challenge"];
    if (req.query["hub.verify_token"] !== "threshold-verify") { res.status(403).send("token invalido"); return; }
    res.status(200).json({ "hub.challenge": challenge });
    return;
  }
  res.status(200).send("ok");
  try {
    const ev = req.body || {};
    if (ev.object_type !== "activity") return;
    if (!["create", "update"].includes(ev.aspect_type)) return;
    const q = await db.collection("users").where("stravaAthleteId", "==", ev.owner_id).limit(1).get();
    let uid: string | null = q.empty ? null : q.docs[0].id;
    if (!uid) {
      const users = await db.collection("users").listDocuments();
      for (const u of users) {
        const c = await u.collection("connections").doc("strava").get();
        const aid = (c.data() as any)?.athlete?.id ?? (c.data() as any)?.athleteId;
        if (aid === ev.owner_id) { uid = u.id; break; }
      }
    }
    if (!uid) { console.log("stravaWebhook: sin usuario para athlete", ev.owner_id); return; }
    await computeStateCore(uid);
    // El plan se reescribe en cuanto llega la actividad: es el momento en que
    // el estado del atleta ha cambiado de verdad, y así el motor se dispara
    // desde su carrera y no desde una pantalla de administración.
    try {
      const c = (await db.doc(`users/${uid}/planConfig/current`).get()).data() as any;
      if (c?.motorV3 !== false && c?.objetivo) {
        const { escribirPlanV3 } = await import("./motorV3");
        await escribirPlanV3(uid);
      }
    } catch (e: any) { console.error("stravaWebhook: v3 falló", e?.message); }
    console.log("stravaWebhook: recalculado", uid, "por actividad", ev.object_id);
    // Solo al crear: en los "update" el atleta ya fue avisado.
    if (ev.aspect_type === "create") await avisarResultado(uid, ev.object_id);
  } catch (e: any) { console.error("stravaWebhook:", e?.message); }
});

/**
 * ZONAS DE FC RETROACTIVAS
 * ---------------------------------------------------------------------------
 * Las carreras guardadas antes de que existiera el reparto por zonas no tienen
 * `distribZonas`, asi que su detalle sale en blanco. Esto lo rellena leyendo
 * la serie de pulsaciones de Strava.
 *
 * Va por tandas de 30 y no de golpe por el limite de Strava (100 peticiones
 * cada 15 minutos): una historia de 300 carreras agotaria la cuota y dejaria al
 * atleta sin sincronizacion durante un cuarto de hora. El front vuelve a
 * llamar mientras `quedan` sea mayor que cero.
 *
 * De las mas recientes hacia atras: si el atleta se cansa a mitad, se queda con
 * lo que mas mira.
 */
export const rellenarZonas = onCall({ secrets, timeoutSeconds: 540 }, async (req) => {
  const uid = req.auth?.uid;
  if (!uid) throw new HttpsError("unauthenticated", "Requiere sesión");
  await assertBeta(uid);

  const planSnap = await db.doc(`users/${uid}/plan/current`).get();
  const fcmax = (planSnap.data()?.fcmax as number) || 0;
  if (!fcmax || fcmax <= 120) {
    return { ok: false, motivo: "sin-fcmax", hechas: 0, quedan: 0 };
  }
  const zfc = await zonasFCDelAtleta(uid, fcmax);
  const zonasFC = zfc.zonas;

  const snapTok = await db.doc(`users/${uid}/connections/strava`).get();
  if (!snapTok.exists) throw new HttpsError("failed-precondition", "Strava no conectado");
  let tokens = JSON.parse(decrypt(snapTok.data()!.enc as string)) as StravaTokens;
  tokens = await ensureFresh(tokens);
  await db.doc(`users/${uid}/connections/strava`).set(
    { enc: encrypt(JSON.stringify(tokens)) }, { merge: true });

  // Sin where("distribZonas","==",null): los documentos antiguos no tienen el
  // campo, y Firestore no puede filtrar por ausencia. Se leen y se descartan
  // en memoria, que para una coleccion de este tamaño es barato.
  const todas = await db.collection(`users/${uid}/actividades`).orderBy("fecha", "desc").get();
  const pendientes = todas.docs.filter((d) => {
    const a = d.data() as any;
    return !a.distribZonas && a.stravaId;
  });
  // La salida temprana va DESPUÉS de las sesiones del plan: si no, un atleta
  // con todas sus carreras libres al día se iba sin rellenar las del plan.

  // Las sesiones del plan ejecutadas también necesitan su reparto: hasta ahora
  // solo se rellenaban las carreras libres y una sesión del plan mostraba
  // menos que una suelta.
  const ses = await db.collection(`users/${uid}/sessions`).get();
  const sesPend = ses.docs.filter((d) => {
    const x = d.data() as any;
    return x.estado === "ejecutada" && x.ejecucion
      && !x.ejecucion.distribZonas && x.ejecucion.stravaId;
  });

  let hechasSes = 0;
  if (sesPend.length) {
    const loteS = db.batch();
    for (const d of sesPend.slice(0, 20)) {
      const x = d.data() as any;
      try {
        const hr = await activityHrStream(tokens.access_token, x.ejecucion.stravaId);
        if (!hr || !hr.length) continue;
        const cuenta: Record<string, number> = { Z1: 0, Z2: 0, Z3: 0, Z4: 0, Z5: 0 };
        for (const ppm of hr) {
          if (typeof ppm !== "number" || ppm < 60 || ppm > 230) continue;
          const k = ppm <= zonasFC.Z1[1] ? "Z1" : ppm <= zonasFC.Z2[1] ? "Z2"
            : ppm <= zonasFC.Z3[1] ? "Z3" : ppm <= zonasFC.Z4[1] ? "Z4" : "Z5";
          cuenta[k]++;
        }
        const tot = Object.values(cuenta).reduce((a, b) => a + b, 0);
        if (tot > 60) {
          loteS.set(d.ref, { ejecucion: { ...x.ejecucion, distribZonas: cuenta } }, { merge: true });
          hechasSes++;
        }
      } catch (e) { /* sin stream: se salta */ }
    }
    if (hechasSes) await loteS.commit();
  }

  const tanda = pendientes.slice(0, 30);
  const lote = db.batch();
  let hechas = 0, sinPulso = 0;

  for (const d of tanda) {
    const a = d.data() as any;
    try {
      const hr = await activityHrStream(tokens.access_token, a.stravaId);
      if (hr && hr.length > 30) {
        lote.set(d.ref, { distribZonas: repartoZonas(hr, zonasFC as any) }, { merge: true });
        hechas++;
      } else {
        // Marcar que ya se intento: sin esto, cada tanda volveria a pedir las
        // mismas carreras sin pulsometro y nunca se acabaria la cola.
        lote.set(d.ref, { distribZonas: {}, sinPulso: true }, { merge: true });
        sinPulso++;
      }
    } catch (e) {
      lote.set(d.ref, { distribZonas: {}, sinPulso: true }, { merge: true });
      sinPulso++;
    }
  }
  await lote.commit();

  return { ok: true, hechas, sinPulso, quedan: pendientes.length - tanda.length };
});

/**
 * Entrenamiento cruzado: fuerza, bici, natacion, lo que no es correr.
 *
 * Se guarda en `crossTraining` y NO en `actividades` a proposito: todo lo que
 * vive en `actividades` entra en el modelo de carga, y el modelo esta calibrado
 * en TSS de carrera. Una hora de pesas contada como volumen de rodaje inflaria
 * la fatiga y el motor recortaria carrera que si toca.
 *
 * Aqui solo se registra para que el atleta lo vea en su historial y el coach
 * pueda explicar piernas cargadas que el motor no ve.
 */
async function guardarCruzado(uid: string, raw: StravaActivity[]): Promise<number> {
  if (!raw || !raw.length) return 0;

  const otros = raw.filter((r) => {
    const a = r as any;
    const sp = String(a.sport_type ?? a.type ?? "").toLowerCase();
    const mt = a.moving_time ?? a.summary?.moving_time ?? 0;
    // Fuera lo que ya cuenta el motor y los registros de menos de 10 minutos,
    // que suelen ser arranques por error.
    if (sp.includes("run")) return false;
    return mt >= 600;
  });
  if (!otros.length) return 0;

  const fechaDe = (r: any) => String(r.start_date_local ?? r.start_date ?? "").slice(0, 10);
  const fechas = otros.map((r) => fechaDe(r)).filter(Boolean).sort();
  if (!fechas.length) return 0;

  const yaEstan = new Set<string>();
  try {
    const snap = await db.collection(`users/${uid}/crossTraining`)
      .where("fecha", ">=", fechas[0]).select("stravaId").get();
    snap.forEach((d) => yaEstan.add(String((d.data() as any).stravaId || d.id)));
  } catch (e) { /* primera vez */ }

  const faltan = otros.filter((r) => !yaEstan.has(String((r as any).id)));
  if (!faltan.length) return 0;

  const lote = db.batch();
  let n = 0;
  for (const r of faltan.slice(0, 400)) {
    const a = r as any;
    lote.set(db.doc(`users/${uid}/crossTraining/${a.id}`), {
      stravaId: String(a.id),
      fecha: fechaDe(a),
      nombre: a.name ?? "Entreno",
      // `sport_type` distingue WeightTraining de Workout; `type` es mas basto.
      sport: a.sport_type ?? a.type ?? "Workout",
      tipo: clasificarCruzado(String(a.sport_type ?? a.type ?? "")),
      movingTimeS: a.moving_time ?? a.summary?.moving_time ?? 0,
      distanciaM: a.distance ?? a.summary?.distance ?? null,
      fcMedia: typeof a.average_heartrate === "number" ? Math.round(a.average_heartrate) : null,
      fcMax: typeof a.max_heartrate === "number" ? Math.round(a.max_heartrate) : null,
      desnivelM: a.total_elevation_gain ?? null,
      kcal: a.calories ?? a.kilojoules ?? null,
      at: Date.now(),
    }, { merge: true });
    n++;
  }
  if (!n) return 0;
  await lote.commit();
  return n;
}

/** Agrupa los deportes de Strava en las familias que el atleta reconoce. */
function clasificarCruzado(sport: string): string {
  const s = sport.toLowerCase();
  if (s.includes("weight") || s.includes("crossfit") || s.includes("strength")) return "fuerza";
  if (s.includes("ride") || s.includes("cycl") || s.includes("bike") || s.includes("spinning")) return "bici";
  if (s.includes("swim")) return "natacion";
  if (s.includes("walk") || s.includes("hike")) return "caminata";
  if (s.includes("yoga") || s.includes("pilates")) return "movilidad";
  if (s.includes("elliptical") || s.includes("stair")) return "cardio";
  return "otro";
}

/** Sesión extra: selecciona del catálogo una sesión complementaria según el
 *  estado, el plan y el tiempo disponible. No la escribe al plan (es adicional). */
export const sesionExtraCallable = onCall({ secrets }, async (req) => {
  const uid = req.auth?.uid;
  if (!uid) throw new HttpsError("unauthenticated", "Requiere sesión");
  await assertBeta(uid);
  const fechaObjetivo = String(req.data?.fechaObjetivo || "");
  const minutosDisponibles = Number(req.data?.minutosDisponibles || 0);
  const deporte = req.data?.deporte === "natacion" ? "natacion" as const : "running" as const;
  if (!fechaObjetivo) throw new HttpsError("invalid-argument", "Falta la fecha objetivo");
  if (!minutosDisponibles || minutosDisponibles < 1) {
    throw new HttpsError("invalid-argument", "Faltan los minutos disponibles");
  }
  const { sesionExtra } = await import("./sesionExtra");

  let umbralNatacionSeg100m: number | null = null;
  if (deporte === "natacion") {
    const iSnap = await db.doc(`users/${uid}/connections/intervals`).get();
    if (iSnap.exists) {
      const iCred = JSON.parse(decrypt(iSnap.data()!.enc as string)) as { apiKey: string; athleteId: string };
      const { umbralNatacionIntervals } = await import("./intervalsPmc");
      umbralNatacionSeg100m = await umbralNatacionIntervals(iCred);
    }
  }
  return await sesionExtra({ uid, fechaObjetivo, minutosDisponibles, deporte, umbralNatacionSeg100m });
});

/** Agenda una sesión extra: la escribe en sessions/{fecha} con el formato del
 *  plan (bloques con ritmos), para que aparezca en la semana y se pueda enviar
 *  al reloj. No pisa una sesión existente. */
export const agendarSesionExtra = onCall({ secrets }, async (req) => {
  const uid = req.auth?.uid;
  if (!uid) throw new HttpsError("unauthenticated", "Requiere sesión");
  await assertBeta(uid);
  const fecha = String(req.data?.fecha || "");
  const eje = String(req.data?.eje || "base");
  const eleccion = req.data?.eleccion;
  const deporte = req.data?.deporte === "natacion" ? "natacion" as const : "running" as const;
  if (!fecha || !eleccion || !eleccion.pasos) {
    throw new HttpsError("invalid-argument", "Faltan datos de la sesión");
  }
  // No pisar una sesión ya existente ese día.
  const ref = db.doc(`users/${uid}/sessions/${fecha}`);
  const existe = await ref.get();
  if (existe.exists) {
    throw new HttpsError("already-exists", "Ya tienes una sesión ese día. Elige otro día para la extra.");
  }

  // ---- Natación: estructura y unidades propias (metros, pace/100m), no pasa
  // por la tabla RITMO_ZONA de running (ver natacion.ts). No se envía al
  // reloj todavía: entrenoAIntervals solo sabe exportar running (Workout
  // Compiler pendiente de extender a Swim). ----
  if (deporte === "natacion") {
    const txtNat = (tipo: string) => {
      const ps = eleccion.pasos.filter((p: any) => p.tipo === tipo);
      if (!ps.length) return "";
      return ps.map((p: any) => {
        const rep = p.reps && p.reps > 1 ? `${p.reps} × ` : "";
        const rec = p.recuperacionSeg ? ` (desc. ${p.recuperacionSeg}s)` : "";
        return `${rep}${p.distM}m${rec}`;
      }).join(", ");
    };
    const lunFechaN = lunesDeFecha(fecha);
    const domFechaN = new Date(new Date(lunFechaN + "T12:00:00Z").getTime() + 6 * 86400000).toISOString().slice(0, 10);
    let semanaIdxN: number | null = null;
    let semanaPlanN: number | null = null;
    const vecinasN = await db.collection(`users/${uid}/sessions`)
      .where("fecha", ">=", lunFechaN).where("fecha", "<=", domFechaN).get();
    for (const d of vecinasN.docs) {
      const v = d.data() as any;
      if (v.semanaIdx !== undefined && v.semanaIdx !== null) {
        semanaIdxN = v.semanaIdx; semanaPlanN = v.semanaPlan ?? null; break;
      }
    }
    const sesionNat = {
      fecha, motor: "v3", estado: "pendiente" as const, origen: "extra" as const,
      ...(semanaIdxN !== null ? { semanaIdx: semanaIdxN, semanaPlan: semanaPlanN } : {}),
      eje: "natacion", esExtra: true,
      prescripcion: {
        deporte: "natacion",
        titulo: eleccion.nombre || "Natación",
        nombre: eleccion.nombre || "Natación",
        familia: "natacion",
        // Sin esto la hoja de detalle mostraba el "undefined" del campo que
        // faltaba, literal: `zona` nunca se escribía a nivel de prescripción,
        // solo por paso (eleccion.pasos[].zona, en unidades de natación, no
        // Z1-Z5 de running). Se deriva del paso "principal" -- es el que
        // define de qué trata la sesión, calentamiento/enfriamiento siempre
        // van en recuperación.
        zona: (() => {
          const ppal = eleccion.pasos.find((p: any) => p.tipo === "principal");
          const ZONA_LBL: Record<string, string> = {
            recuperacion: "Recuperación", base: "Base aeróbica", umbral: "Umbral",
          };
          return (ppal && ZONA_LBL[ppal.zona]) || "Base aeróbica";
        })(),
        duracionMin: eleccion.minTotales,
        distTotalM: eleccion.distTotalM,
        bloques: eleccion.pasos.map((p: any) => ({
          reps: p.reps || 1,
          pasos: [{
            tipo: p.tipo, distM: p.distM,
            paceMinSeg100m: p.paceMinSeg100m, paceMaxSeg100m: p.paceMaxSeg100m,
            zona: p.zona, recuperacionSeg: p.recuperacionSeg || 0, nota: p.nota || null,
          }],
        })),
        estructura: {
          pasos: eleccion.pasos,
          calentamiento: txtNat("calentamiento"),
          ejecucion: txtNat("principal"),
          enfriamiento: txtNat("enfriamiento"),
        },
        pasos: eleccion.pasos,
      },
      explicacion: `Sesión extra: ${eleccion.intencion || "complementa tu plan"}.`,
      at: Date.now(),
    };
    await ref.set(sesionNat, { merge: true });
    return { ok: true, fecha, titulo: sesionNat.prescripcion.titulo };
  }

  // Ritmos por zona desde el ETP del atleta. Única fuente: lib/ritmoZona.ts
  // (antes esto era una copia local desincronizada, ver ese archivo).
  const planCur = (await db.doc(`users/${uid}/plan/current`).get()).data() || {};
  const umbralSeg = Number(planCur.umbralSegPorKm) || 0;
  const pMin = (z: number) => umbralSeg ? Math.round(umbralSeg * RITMO_ZONA[z as 1|2|3|4|5] * 1.03) : null;
  const pMax = (z: number) => umbralSeg ? Math.round(umbralSeg * RITMO_ZONA[z as 1|2|3|4|5] * 0.97) : null;

  // Convertir pasos del catálogo -> bloques con ritmos (formato que la app lee).
  const bloques = eleccion.pasos.map((p: any) => ({
    reps: p.reps || 1,
    pasos: [
      {
        tipo: p.tipo,
        durMin: p.min,
        paceMinSegKm: pMin(p.zona),
        paceMaxSegKm: pMax(p.zona),
        zona: p.zona,
        nota: p.nota || null,
      },
      ...(p.recuperacionMin ? [{
        tipo: "recuperacion",
        durMin: p.recuperacionMin,
        paceMinSegKm: pMin(1),
        paceMaxSegKm: pMax(2),
        zona: 1,
      }] : []),
    ],
  }));

  const txt = (tipo: string) => {
    const ps = eleccion.pasos.filter((p: any) => p.tipo === tipo);
    if (!ps.length) return "";
    return ps.map((p: any) => {
      const rep = p.reps && p.reps > 1 ? `${p.reps} × ` : "";
      const rec = p.recuperacionMin ? ` recuperando ${p.recuperacionMin} min` : "";
      return `${rep}${p.min} min en Z${p.zona}${rec}`;
    }).join(", ");
  };

  // Heredar semanaIdx/semanaPlan de una sesión del plan en la misma semana
  // calendario (lunes-domingo), para que la extra se agrupe en su semana y no
  // en una aparte. Si no hay vecina, se calcula desde inicioPlan (misma
  // función que usa moverSesion.ts — una sola fuente de verdad).
  const lunFecha = lunesDeFecha(fecha);
  const domFecha = new Date(new Date(lunFecha + "T12:00:00Z").getTime() + 6 * 86400000).toISOString().slice(0, 10);
  let semanaIdx: number | null = null;
  let semanaPlan: number | null = null;
  const vecinas = await db.collection(`users/${uid}/sessions`)
    .where("fecha", ">=", lunFecha).where("fecha", "<=", domFecha).get();
  for (const d of vecinas.docs) {
    const v = d.data() as any;
    if (v.semanaIdx !== undefined && v.semanaIdx !== null) {
      semanaIdx = v.semanaIdx; semanaPlan = v.semanaPlan ?? null; break;
    }
  }
  if (semanaIdx === null) {
    // Sin vecinas: calcular desde inicioPlan.
    const inicio = String(planCur.inicioPlan || "");
    if (inicio) {
      semanaIdx = semanaIdxDeFecha(inicio, fecha);
      semanaPlan = semanaIdx + 1;
    }
  }

  // Mapear el eje a una familia con color en la app (CE_FAM_COLOR).
  // Si se usara el eje crudo ("base"), el punto de color no se pintaría.
  const FAMILIA_DE_EJE: Record<string, string> = {
    base: "facil", durabilidad: "largo", umbral: "tempo",
    vo2: "intervalos", resistFatiga: "intervalos",
    economia: "cuestas", velocidad: "cuestas",
  };
  const familia = FAMILIA_DE_EJE[eje] || "facil";

  const zonaPrincipal = eleccion.pasos.find((p: any) => p.tipo === "principal")?.zona
    || eleccion.pasos[0]?.zona || 2;

  const sesion = {
    fecha,
    motor: "v3",
    estado: "pendiente" as const,
    origen: "extra" as const,
    ...(semanaIdx !== null ? { semanaIdx, semanaPlan } : {}),
    eje,
    esExtra: true,
    prescripcion: {
      zona: "Z" + zonaPrincipal,
      titulo: eleccion.plantilla?.nombre || "Sesión extra",
      nombre: eleccion.plantilla?.nombre || "Sesión extra",
      familia,
      duracionMin: eleccion.minTotales,
      bloques,
      estructura: {
        pasos: eleccion.pasos.map((p: any) => ({
          tipo: p.tipo, min: p.min, zona: p.zona,
          reps: p.reps || 1, recuperacionMin: p.recuperacionMin || 0, nota: p.nota || null,
        })),
        calentamiento: txt("calentamiento"),
        ejecucion: txt("principal"),
        enfriamiento: txt("enfriamiento"),
      },
      pasos: eleccion.pasos,
    },
    explicacion: `Sesión extra: ${eleccion.plantilla?.intencion || "complementa tu plan"}.`,
    at: Date.now(),
  };

  await ref.set(sesion, { merge: true });
  return { ok: true, fecha, titulo: sesion.prescripcion.titulo };
});

/** Mueve un entreno de un día a otro (o intercambia). No recalcula el plan. */
export const moverSesionCallable = onCall({ secrets }, async (req) => {
  const uid = req.auth?.uid;
  if (!uid) throw new HttpsError("unauthenticated", "Requiere sesión");
  await assertBeta(uid);
  const fechaOrigen = String(req.data?.fechaOrigen || "");
  const fechaDestino = String(req.data?.fechaDestino || "");
  if (!fechaOrigen || !fechaDestino) {
    throw new HttpsError("invalid-argument", "Faltan fechas de origen o destino");
  }
  const { moverSesion } = await import("./moverSesion");
  const r = await moverSesion(uid, fechaOrigen, fechaDestino);
  if (!r.ok) throw new HttpsError("failed-precondition", r.motivo || "No se pudo mover");
  return r;
});

/**
 * Núcleo de "borrar la cuenta por completo": revoca el acceso a Strava
 * (best-effort), borra TODO el árbol en Firestore (users/{uid} y todas sus
 * subcolecciones: connections, plan, planConfig, sessions, streams,
 * actividades, crossTraining, state) y borra el usuario de Firebase Auth.
 *
 * Compartido entre `eliminarCuenta` (el atleta se borra a sí mismo) y
 * `adminEliminarAtleta` (el coach borra a otro) — mismo camino, para que un
 * borrado admin nunca deje algo huérfano que el borrado propio sí limpiaba.
 */
export async function eliminarCuentaDe(uid: string) {
  // Revocar el acceso en Strava es best-effort: si falla (token vencido,
  // Strava caído), no debe bloquear el borrado de los datos del atleta.
  try {
    const snap = await db.doc(`users/${uid}/connections/strava`).get();
    if (snap.exists) {
      const tokens = JSON.parse(decrypt(snap.data()!.enc as string)) as StravaTokens;
      await fetch("https://www.strava.com/oauth/deauthorize", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: `access_token=${encodeURIComponent(tokens.access_token)}`,
      });
    }
  } catch (e) { /* best-effort: no bloquea el borrado */ }

  // Borra el documento del usuario y TODAS sus subcolecciones de un solo
  // golpe. No hace falta enumerar cada subcolección a mano ni mantener esa
  // lista sincronizada cuando se agregue una nueva.
  await db.recursiveDelete(db.doc(`users/${uid}`));

  // Por último, la cuenta de Auth. Si esto falla tras borrar Firestore, el
  // atleta queda sin datos pero con login: se puede reintentar sin duplicar
  // nada, porque el borrado de Firestore ya es idempotente (recursiveDelete
  // sobre un doc que ya no existe no falla).
  await getAuth().deleteUser(uid);
}

/**
 * Elimina la cuenta del atleta por completo. Es irreversible. La
 * confirmación ("estás seguro") vive en el frontend; aquí no se pide
 * confirmación adicional porque quien llama YA está autenticado como ese
 * uid — no se puede borrar la cuenta de otra persona por esta vía.
 */
export const eliminarCuenta = onCall({ secrets }, async (req) => {
  const uid = req.auth?.uid;
  if (!uid) throw new HttpsError("unauthenticated", "Requiere sesión");
  await eliminarCuentaDe(uid);
  return { ok: true };
});
