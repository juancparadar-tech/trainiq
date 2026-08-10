/**
 * FASE 0 DEL MOTOR v3 — MEDIR, SIN DECIDIR
 * ---------------------------------------------------------------------------
 * Calcula el Current Profile de los siete ejes y reconstruye la Adaptation
 * Memory sobre el histórico que ya está en Firestore. No prescribe, no ordena
 * adaptaciones y no toca el plan: eso es fase 2. Aquí solo se produce el dato
 * y se deja visible en la consola del entrenador.
 *
 * El objetivo real de esta fase es de validación: comprobar sobre atletas de
 * carne y hueso que la deriva aeróbica separa a un corredor duro de uno que se
 * desmorona, y que los cortes del 5 % y el 8 % discriminan de verdad. Si no lo
 * hacen, se corrigen en `config/motorV3` sin desplegar nada.
 *
 * Escribe:
 *   users/{uid}/perfil/current            los siete ejes, con confianza
 *   users/{uid}/adaptationMemory/{eje}    memoria por eje
 *
 * Ubicación: functions/src/perfil.ts
 */

import { onCall, HttpsError } from "firebase-functions/v2/https";
import { defineSecret } from "firebase-functions/params";
import { getAuth } from "firebase-admin/auth";
import { db } from "./lib/firestore";
import { encrypt, decrypt } from "./lib/crypto";
import { ensureFresh, activityHrVelStream, StravaTokens } from "./strava/client";

const STRAVA_CLIENT_ID = defineSecret("STRAVA_CLIENT_ID");
const STRAVA_CLIENT_SECRET = defineSecret("STRAVA_CLIENT_SECRET");
const TOKEN_ENC_KEY = defineSecret("TOKEN_ENC_KEY");
const secrets = [STRAVA_CLIENT_ID, STRAVA_CLIENT_SECRET, TOKEN_ENC_KEY];

const DIA = 86400000;
const isoDia = (t: number) => new Date(t).toISOString().slice(0, 10);
const diasDesde = (iso: string) =>
  Math.floor((Date.now() - Date.parse(iso + "T12:00:00Z")) / DIA);

export type Eje =
  | "base" | "umbral" | "vo2" | "velocidad"
  | "economia" | "durabilidad" | "resistFatiga";

export const EJES: Eje[] = [
  "base", "umbral", "vo2", "velocidad", "economia", "durabilidad", "resistFatiga",
];

/* ------------------------------------------------------------------ *
 * Configuración: defectos calibrables del anexo de cierre de firmas.
 * Viven en config/motorV3 para poder afinarlos sin desplegar; estos
 * valores son solo el punto de partida.
 * ------------------------------------------------------------------ */

const DEFECTOS = {
  vidaMedia:   { velocidad: 14, vo2: 21, umbral: 32, resistFatiga: 42,
                 economia: 56, durabilidad: 56, base: 84 } as Record<Eje, number>,
  abandonoDias:{ velocidad: 14, vo2: 21, umbral: 24, resistFatiga: 30,
                 economia: 42, durabilidad: 42, base: 60 } as Record<Eje, number>,
  desacople:   { buena: 5, aceptable: 8, minMin: 60, idealMin: 75 },
  confianza:   { pleno: 1.0, pocas: 0.75, proxy: 0.60, piso: 0.50 },
  ventanaCronica: 28,
};

type Config = typeof DEFECTOS;

async function leerConfig(): Promise<Config> {
  try {
    const d = (await db.doc("config/motorV3").get()).data() as any;
    if (!d) return DEFECTOS;
    // Mezcla superficial por clave: un documento a medio rellenar no debe
    // dejar la mitad de los defectos en undefined.
    return {
      vidaMedia: { ...DEFECTOS.vidaMedia, ...(d.vidaMedia || {}) },
      abandonoDias: { ...DEFECTOS.abandonoDias, ...(d.abandonoDias || {}) },
      desacople: { ...DEFECTOS.desacople, ...(d.desacople || {}) },
      confianza: { ...DEFECTOS.confianza, ...(d.confianza || {}) },
      ventanaCronica: d.ventanaCronica || DEFECTOS.ventanaCronica,
    };
  } catch (e) {
    return DEFECTOS;
  }
}

/* ------------------------------------------------------------------ *
 * Deriva aeróbica (desacople pulso/ritmo)
 * ------------------------------------------------------------------ */

/** Por qué se descartó un stream. Sin esto, «sin stream utilizable» no se puede depurar. */
export type MotivoDescarte =
  | "sin-respuesta" | "sin-pulso" | "sin-velocidad"
  | "pocas-muestras" | "pocos-pares-validos" | "tercio-corto" | "eficiencia-nula";

/** Normaliza el stream de Strava, que según el endpoint viene con otros nombres. */
function adaptarStream(st: any): { hr: number[]; vel: number[] } | MotivoDescarte {
  if (!st) return "sin-respuesta";
  const hr: any = st.hr || st.heartrate || st.heartRate || st.hrStream || null;
  if (!Array.isArray(hr) || !hr.length) return "sin-pulso";

  // `velMs` es el nombre que usa nuestro cliente de Strava; los demás son
  // variantes de la API y de otros clientes, por si cambia.
  let vel: any = st.velMs || st.vel || st.velocity || st.velocity_smooth
    || st.velocitySmooth || st.velStream || st.speed || null;

  // Si no hay serie de velocidad pero sí de distancia, se deriva. Es lo normal
  // en varios clientes de Strava: piden distance y time, no velocity_smooth.
  if (!Array.isArray(vel) || !vel.length) {
    const dist: any = st.dist || st.distance || st.distancia || st.distStream || null;
    if (Array.isArray(dist) && dist.length > 1) {
      const tiempo: any = st.timeS || st.t || st.time || st.tiempo || null;
      vel = new Array(dist.length).fill(0);
      for (let i = 1; i < dist.length; i++) {
        const dd = dist[i] - dist[i - 1];
        const dt = (Array.isArray(tiempo) && tiempo.length === dist.length)
          ? (tiempo[i] - tiempo[i - 1]) : 1;
        vel[i] = dt > 0 ? dd / dt : 0;
      }
      vel[0] = vel[1];
    }
  }

  // Último recurso: ritmo en segundos por km, que es la inversa de la velocidad.
  if (!Array.isArray(vel) || !vel.length) {
    const pace: any = st.pace || st.ritmo || null;
    if (Array.isArray(pace) && pace.length) {
      vel = pace.map((p: number) => (p > 0 ? 1000 / p : 0));
    }
  }

  if (!Array.isArray(vel) || !vel.length) return "sin-velocidad";
  if (hr.length < 120 || vel.length < 120) return "pocas-muestras";
  return { hr, vel };
}

/**
 * Desacople entre el primer tercio y el último de una carrera continua.
 *
 * Se compara el factor de eficiencia —velocidad por pulsación— y no el ritmo a
 * secas: si el corredor afloja para mantener el pulso, el ritmo empeora pero la
 * eficiencia no, y eso NO es pérdida de resistencia a la fatiga. Medirlo solo
 * con ritmo castigaría al que se autorregula bien.
 *
 * Devuelve el porcentaje de pérdida: positivo es degradación.
 */
export function derivaAerobica(stream: any, cfg: Config, duracionS?: number): {
  ok: true; desacople: number; muestras: number; categoria: string;
} | { ok: false; motivo: MotivoDescarte } {
  const s = adaptarStream(stream);
  if (typeof s === "string") return { ok: false, motivo: s };

  // Un punto por segundo en los streams de Strava. Se descartan las paradas
  // (velocidad casi nula) y las lecturas de pulso imposibles: un semáforo
  // largo, con velocidad 0 y pulso cayendo, inventaría una deriva enorme.
  const pares: { v: number; h: number }[] = [];
  const n = Math.min(s.hr.length, s.vel.length);
  for (let i = 0; i < n; i++) {
    const v = s.vel[i], h = s.hr[i];
    if (typeof v !== "number" || typeof h !== "number") continue;
    if (v < 1.2 || h < 70 || h > 230) continue;   // < 1.2 m/s ≈ andando
    pares.push({ v, h });
  }
  const total = pares.length;
  // El umbral va sobre las muestras DISPONIBLES, no sobre la duración: Strava
  // devuelve los streams submuestreados a ~1000 puntos, así que una tirada de
  // dos horas tiene los mismos puntos que una de una, y exigir un número
  // derivado de los segundos descartaba siempre las largas.
  const disponibles = Math.min(s.hr.length, s.vel.length);
  if (total < Math.max(120, disponibles * 0.5)) {
    return { ok: false, motivo: "pocos-pares-validos" };
  }

  // El primer tercio arranca a los 10 minutos: el calentamiento tiene el pulso
  // todavía subiendo y daría una eficiencia inicial artificialmente alta.
  const inicio = Math.floor(total * 0.1);
  const utiles = pares.slice(inicio);
  const t = Math.floor(utiles.length / 3);
  if (t < 40) return { ok: false, motivo: "tercio-corto" };

  const ef = (arr: { v: number; h: number }[]) => {
    let sv = 0, sh = 0;
    for (const p of arr) { sv += p.v; sh += p.h; }
    return (sv / arr.length) / (sh / arr.length);
  };

  const efIni = ef(utiles.slice(0, t));
  const efFin = ef(utiles.slice(utiles.length - t));
  if (!efIni || !efFin) return { ok: false, motivo: "eficiencia-nula" };

  const desacople = Math.round(((efIni - efFin) / efIni) * 1000) / 10;
  const categoria = desacople < cfg.desacople.buena ? "buena"
    : desacople <= cfg.desacople.aceptable ? "aceptable" : "mala";

  return { ok: true, desacople, muestras: total, categoria };
}

/* ------------------------------------------------------------------ *
 * Dosis por eje a partir de una actividad
 * ------------------------------------------------------------------ */

/**
 * Traduce una actividad a minutos por eje.
 *
 * `distribZonas` cuenta muestras de pulso (una por segundo), no minutos: hay
 * que dividir. Sin pulsómetro no hay reparto y la actividad solo puede aportar
 * a los ejes que se miden por duración.
 */
/**
 * P0-2 (firmado por el coach): la economía se cubre con el trabajo que YA se
 * hace, no con una sesión dedicada repetida. Estas plantillas, aunque su eje
 * principal sea base/velocidad, entrenan economía como efecto real (strides,
 * progresiones, cuestas cortas). Cuando se ejecutan, registran también un
 * estímulo de economía, lo que resetea su diasDesdeUltimoEstimulo y evita que
 * el motor prescriba "Cuestas medias" cada 8 días por mantenimiento.
 *
 * Se identifica por id de plantilla prescrita (auditable y explícito).
 */
const EJES_SECUNDARIOS: Record<string, Eje[]> = {
  "rodaje-strides": ["economia"],
  "strides": ["economia"],
  "cuestas-cortas": ["economia"],
  "progresivo": ["economia"],
};
/** Dosis de economía que aporta una sesión con strides/progresiones (minutos
 * equivalentes). Es un estímulo de mantenimiento, no de desarrollo: basta para
 * marcar el eje como "atendido". */
const DOSIS_ECONOMIA_SECUNDARIA = 8;

function dosisDeActividad(a: any): Partial<Record<Eje, number>> {
  const min = (a.movingTimeS || 0) / 60;
  if (min < 5) return {};

  const z = a.distribZonas || null;
  const out: Partial<Record<Eje, number>> = {};

  if (z && Object.keys(z).length) {
    const seg = (k: string) => (typeof z[k] === "number" ? z[k] : 0);
    const suma = ["Z1", "Z2", "Z3", "Z4", "Z5"].reduce((s, k) => s + seg(k), 0);
    // Defensa: si el reparto viniera ya en minutos, la suma se parecería a los
    // minutos de la sesión en lugar de a los segundos.
    const aMin = suma > min * 5 ? 1 / 60 : 1;
    out.base = (seg("Z1") + seg("Z2")) * aMin;
    out.umbral = (seg("Z3") + seg("Z4")) * aMin;
    out.vo2 = seg("Z5") * aMin;
  } else {
    // Sin zonas, toda la carrera cuenta como base: es la hipótesis conservadora
    // (no atribuye intensidad que no se ha demostrado).
    out.base = min;
  }

  // Durabilidad: solo las tiradas que de verdad son largas.
  if (min >= 75) out.durabilidad = min;
  // Resistencia a la fatiga: los minutos pasada la primera hora son los que la
  // entrenan; antes de eso la sesión no llega a exigirla.
  if (min >= 60) out.resistFatiga = min - 60;

  // P0-2: ejes secundarios de la plantilla (p. ej. strides -> economia).
  const secundarios = a.plantillaId ? EJES_SECUNDARIOS[a.plantillaId] : null;
  if (secundarios) {
    for (const eje of secundarios) {
      out[eje] = Math.max(out[eje] ?? 0, DOSIS_ECONOMIA_SECUNDARIA);
    }
  }
  return out;
}

/** Fuerza y técnica: la economía se dosifica en sesiones, no en minutos. */
function dosisDeCruzado(c: any): Partial<Record<Eje, number>> {
  const tipo = String(c.tipo || c.sport || "").toLowerCase();
  if (tipo.includes("fuerza") || tipo.includes("weight") || tipo.includes("strength")) {
    return { economia: 1 };
  }
  return {};
}

/* ------------------------------------------------------------------ *
 * Velocidad: mejores parciales del histórico
 * ------------------------------------------------------------------ */

/**
 * Mejor tiempo sostenido para una distancia dada, dentro de una actividad.
 *
 * Ventana deslizante sobre la distancia acumulada. Los streams vienen
 * submuestreados —un punto cada varios segundos en las tiradas largas—, así que
 * el resultado es aproximado por arriba: el mejor 400 real puede ser algo más
 * rápido que el que se encuentra aquí. Para ordenar ejes basta; para presumir
 * de récord personal, no, y por eso este eje no se le enseña al atleta.
 */
function mejorParcial(st: any, metros: number): number | null {
  if (!st) return null;
  const vel: any = st.velMs || st.vel || st.velocity || st.velocity_smooth || null;
  const tiempo: any = st.timeS || st.t || st.time || null;
  if (!Array.isArray(vel) || vel.length < 10) return null;

  // Distancia acumulada a partir de velocidad y tiempo.
  const n = vel.length;
  const acum = new Array(n).fill(0);
  for (let i = 1; i < n; i++) {
    const dt = (Array.isArray(tiempo) && tiempo.length === n)
      ? Math.max(0, tiempo[i] - tiempo[i - 1]) : 1;
    const v = typeof vel[i] === "number" && vel[i] > 0 ? vel[i] : 0;
    acum[i] = acum[i - 1] + v * dt;
  }
  if (acum[n - 1] < metros) return null;

  const t = (i: number) =>
    (Array.isArray(tiempo) && tiempo.length === n) ? tiempo[i] : i;

  let mejor = Infinity, j = 0;
  for (let i = 0; i < n; i++) {
    while (j < n && acum[j] - acum[i] < metros) j++;
    if (j >= n) break;
    const dur = t(j) - t(i);
    if (dur > 0 && dur < mejor) mejor = dur;
  }
  return mejor === Infinity ? null : Math.round(mejor);
}

/* ------------------------------------------------------------------ *
 * Memoria y perfil
 * ------------------------------------------------------------------ */

interface MemoriaEje {
  eje: Eje;
  diasDesdeUltimoEstimulo: number | null;
  dosisRodante: number;       // media semanal ponderada, ventana de 28 días
  decaimiento: number;        // 0…1
  abandonado: boolean;
  unidad: string;
}

const UNIDAD: Record<Eje, string> = {
  base: "min/sem Z1–Z2",
  umbral: "min/sem Z3–Z4",
  vo2: "min/sem Z5",
  velocidad: "s/sem rápidos",
  economia: "sesiones/sem",
  durabilidad: "min de tirada",
  resistFatiga: "min tras la hora 1",
};

/**
 * Umbral de estímulo por eje: por debajo de esto la dosis no cuenta como haber
 * trabajado el eje. Sin este filtro, ocho minutos en Z4 de un rodaje cualquiera
 * marcarían el umbral como recién trabajado y la memoria nunca detectaría un
 * abandono real.
 */
const MINIMO_ESTIMULO: Record<Eje, number> = {
  base: 30, umbral: 15, vo2: 5, velocidad: 30,
  economia: 1, durabilidad: 75, resistFatiga: 15,
};

function construirMemoria(
  eventos: { fecha: string; dosis: Partial<Record<Eje, number>> }[],
  cfg: Config,
): Record<Eje, MemoriaEje> {
  const out = {} as Record<Eje, MemoriaEje>;

  // La crónica es dosis SEMANAL, así que hay que agrupar en semanas antes de
  // promediar. Promediar por evento daría la dosis media por sesión: quien
  // corre cuatro veces 45 min saldría con 45 y no con 180, y la economía —que
  // vale 1 por sesión de fuerza— valdría siempre 1 hiciera una al mes o tres
  // por semana. El techo de rampa de la fase 2 se apoya en este número, así
  // que el error se heredaría multiplicado.
  const N_SEMANAS = Math.max(2, Math.ceil((cfg.ventanaCronica * 2) / 7));

  for (const eje of EJES) {
    let ultimo: string | null = null;
    const semanas = new Array(N_SEMANAS).fill(0);

    for (const ev of eventos) {
      const d = ev.dosis[eje];
      if (!d) continue;
      const dias = diasDesde(ev.fecha);
      if (dias < 0) continue;

      if (d >= MINIMO_ESTIMULO[eje] && (!ultimo || ev.fecha > ultimo)) ultimo = ev.fecha;

      const b = Math.floor(dias / 7);
      if (b < N_SEMANAS) semanas[b] += d;
    }

    // Media exponencial sobre los totales semanales: la semana pasada pesa más
    // que la de hace un mes, para que la crónica reaccione a un cambio de
    // hábito sin olvidar de golpe. Las semanas vacías cuentan como cero —si no,
    // quien corrió una sola vez en seis semanas parecería tener esa dosis
    // semanal.
    let acumulado = 0, peso = 0;
    for (let b = 0; b < N_SEMANAS; b++) {
      const w = Math.pow(0.5, (b * 7 + 3.5) / cfg.ventanaCronica);
      acumulado += semanas[b] * w;
      peso += w;
    }

    const diasSin = ultimo === null ? null : diasDesde(ultimo);
    // Sin estímulo nunca registrado, el decaimiento es total: el eje no existe
    // en este atleta y debe poder subir en el ranking por abandono.
    const decaimiento = diasSin === null
      ? 1
      : 1 - Math.pow(0.5, diasSin / cfg.vidaMedia[eje]);

    out[eje] = {
      eje,
      diasDesdeUltimoEstimulo: diasSin,
      dosisRodante: peso > 0 ? Math.round((acumulado / peso) * 10) / 10 : 0,
      decaimiento: Math.round(decaimiento * 100) / 100,
      abandonado: diasSin === null || diasSin > cfg.abandonoDias[eje],
      unidad: UNIDAD[eje],
    };
  }

  return out;
}

/* ------------------------------------------------------------------ *
 * Callable
 * ------------------------------------------------------------------ */

async function assertAdmin(uid: string | undefined): Promise<string> {
  if (!uid) throw new HttpsError("unauthenticated", "Requiere sesion");
  const email = ((await getAuth().getUser(uid)).email || "").trim().toLowerCase();
  let admins: string[] = [];
  try {
    admins = (((await db.doc("config/admin").get()).data() as any)?.emails || [])
      .map((e: string) => String(e).trim().toLowerCase());
  } catch (e) { /* sin doc */ }
  if (!email || !admins.includes(email)) {
    throw new HttpsError("permission-denied", "admin/no-autorizado");
  }
  return email;
}

/**
 * Mide el perfil de un atleta y reconstruye su memoria. Se invoca a mano desde
 * la consola: en fase 0 nadie depende de este dato, así que no hay motivo para
 * gastar un barrido periódico en calcularlo.
 */
export const medirPerfilAtleta = onCall(
  { secrets, timeoutSeconds: 300, memory: "512MiB" },
  async (req) => {
    await assertAdmin(req.auth?.uid);
    const uid = String(req.data?.uid || "");
    if (!uid) throw new HttpsError("invalid-argument", "Falta uid");

    const cfg = await leerConfig();
    const desde = isoDia(Date.now() - 180 * DIA);

    const [actSnap, cruSnap, sesSnap] = await Promise.all([
      db.collection(`users/${uid}/actividades`).where("fecha", ">=", desde).get(),
      db.collection(`users/${uid}/crossTraining`).where("fecha", ">=", desde).get()
        .catch(() => null),
      db.collection(`users/${uid}/sessions`).where("fecha", ">=", desde).get()
        .catch(() => null),
    ]);

    /* --- Eventos de dosis, para la memoria --- */
    const eventos: { fecha: string; dosis: Partial<Record<Eje, number>> }[] = [];
    const carreras: any[] = [];

    actSnap.forEach((d) => {
      const a = d.data() as any;
      if (!a.fecha) return;
      carreras.push({ id: d.id, ...a });
      eventos.push({ fecha: a.fecha, dosis: dosisDeActividad(a) });
    });

    // Las sesiones del plan ejecutadas que no tengan actividad suelta asociada
    // también son estímulo; se evita contarlas dos veces por fecha y duración.
    sesSnap?.forEach((d) => {
      const s = d.data() as any;
      if (s.estado !== "ejecutada" || !s.ejecucion) return;
      const ya = carreras.some((c) => c.fecha === s.fecha);
      if (ya) return;
      const pseudo = {
        movingTimeS: s.ejecucion.movingTimeS || 0,
        distribZonas: s.distribZonas || s.ejecucion.distribZonas || null,
        // Sin arrastrar el id de Strava, una tirada larga que vino por el plan
        // quedaba fuera del análisis de deriva aunque tuviera stream.
        stravaId: s.ejecucion.stravaId || s.stravaId || s.actividadId || null,
        // P0-2: el id de la plantilla prescrita permite que dosisDeActividad
        // reconozca strides/progresiones y les asigne estimulo de economia.
        plantillaId: s.plantillaId || null,
      };
      carreras.push({ id: d.id, fecha: s.fecha, ...pseudo, dePlan: true });
      eventos.push({ fecha: s.fecha, dosis: dosisDeActividad(pseudo) });
    });

    cruSnap?.forEach((d) => {
      const c = d.data() as any;
      if (!c.fecha) return;
      eventos.push({ fecha: c.fecha, dosis: dosisDeCruzado(c) });
    });

    const memoria = construirMemoria(eventos, cfg);

    /* --- Durabilidad: duración sostenida máxima de las últimas 6 semanas --- */
    const desde6s = isoDia(Date.now() - 42 * DIA);
    let durabilidadMin = 0;
    for (const c of carreras) {
      if (c.fecha >= desde6s) {
        durabilidadMin = Math.max(durabilidadMin, Math.round((c.movingTimeS || 0) / 60));
      }
    }

    /* --- Resistencia a la fatiga: deriva aeróbica de las tiradas largas --- */
    const largas = carreras
      .filter((c) => (c.movingTimeS || 0) >= cfg.desacople.minMin * 60 && c.stravaId)
      .sort((a, b) => (a.fecha < b.fecha ? 1 : -1))
      .slice(0, 8);

    /* --- Velocidad: las carreras rápidas del histórico --- */
    // Se eligen por ritmo medio, no por duración: una sesión de series puede
    // durar 50 minutos y aun así contener el mejor 400 del atleta. Se descartan
    // las tiradas muy largas, donde el ritmo medio no dice nada de velocidad.
    const desde90 = isoDia(Date.now() - 90 * DIA);
    const rapidas = carreras
      .filter((c) => c.stravaId && c.fecha >= desde90
        && (c.distanciaM || 0) > 1500 && (c.movingTimeS || 0) > 0
        && (c.movingTimeS || 0) < 90 * 60
        && !largas.some((l: any) => l.stravaId === c.stravaId))
      .sort((a, b) =>
        (a.movingTimeS / a.distanciaM) - (b.movingTimeS / b.distanciaM))
      .slice(0, 6);

    const candidatas = largas.concat(rapidas);

    const derivas: { fecha: string; desacople: number; categoria: string; min: number }[] = [];
    const descartes: Record<string, number> = {};
    // Qué claves trae el stream de verdad: sin esto, «sin serie de velocidad»
    // obliga a adivinar el nombre del campo en lugar de leerlo.
    let clavesStream: string[] | null = null;
    let sinStream = 0;

    let mejor400: number | null = null, mejor1k: number | null = null;

    if (candidatas.length) {
      const snapTok = await db.doc(`users/${uid}/connections/strava`).get();
      if (snapTok.exists) {
        let tokens = JSON.parse(decrypt(snapTok.data()!.enc as string)) as StravaTokens;
        tokens = await ensureFresh(tokens);
        await db.doc(`users/${uid}/connections/strava`).set(
          { enc: encrypt(JSON.stringify(tokens)) }, { merge: true });

        const LOTE = 4;
        for (let i = 0; i < candidatas.length; i += LOTE) {
          const lote = candidatas.slice(i, i + LOTE);
          const res = await Promise.all(lote.map((c) =>
            activityHrVelStream(tokens.access_token, c.stravaId)
              .then((st: any) => ({ c, st }))
              .catch(() => ({ c, st: null }))));
          for (const { c, st } of res) {
            if (!clavesStream && st && typeof st === "object") {
              clavesStream = Object.keys(st).map((k) => {
                const v = (st as any)[k];
                return Array.isArray(v) ? `${k}[${v.length}]` : k;
              });
            }
            // Los mejores parciales salen de CUALQUIER stream, largo o corto:
            // un buen 1 km puede estar dentro de una tirada larga.
            const p400 = mejorParcial(st, 400);
            if (p400 && (mejor400 === null || p400 < mejor400)) mejor400 = p400;
            const p1k = mejorParcial(st, 1000);
            if (p1k && (mejor1k === null || p1k < mejor1k)) mejor1k = p1k;

            // La deriva solo tiene sentido en las tiradas largas.
            const esLarga = (c.movingTimeS || 0) >= cfg.desacople.minMin * 60;
            if (!esLarga) continue;

            const d = derivaAerobica(st, cfg, c.movingTimeS || 0);
            if (d.ok) {
              derivas.push({
                fecha: c.fecha, desacople: d.desacople, categoria: d.categoria,
                min: Math.round((c.movingTimeS || 0) / 60),
              });
            } else {
              sinStream++;
              descartes[d.motivo] = (descartes[d.motivo] || 0) + 1;
            }
          }
        }
      }
    }

    const desacopleMedio = derivas.length
      ? Math.round((derivas.reduce((s, d) => s + d.desacople, 0) / derivas.length) * 10) / 10
      : null;

    /* --- Confianza por eje: es lo que decide si un eje puede competir --- */
    const conZonas = carreras.filter((c) => c.distribZonas && Object.keys(c.distribZonas).length).length;
    const ratioZonas = carreras.length ? conZonas / carreras.length : 0;

    const confianza: Record<Eje, number> = {
      base: ratioZonas > 0.5 ? cfg.confianza.pleno : cfg.confianza.pocas,
      umbral: ratioZonas > 0.5 ? cfg.confianza.pleno : cfg.confianza.proxy,
      // VO₂ es proxy por definición: sin test máximo no se mide, se estima.
      vo2: cfg.confianza.proxy,
      // Ya se mide, pero el stream submuestreado redondea por arriba y el
      // parcial sale de entrenos, no de un test: nunca es confianza plena.
      velocidad: mejor400 !== null ? cfg.confianza.pocas
        : mejor1k !== null ? cfg.confianza.proxy : cfg.confianza.piso,
      // F-38 · la economía SÍ tiene brecha; lo que no tenemos es un buen
      // observador. Entra con confianza baja, no sin exigencia: el día que
      // llegue potencia o dinámica de zancada, solo cambia la medición.
      economia: 0.40,
      durabilidad: carreras.length >= 8 ? cfg.confianza.pleno : cfg.confianza.pocas,
      resistFatiga: derivas.length >= 3 ? cfg.confianza.pleno
        : derivas.length >= 1 ? cfg.confianza.pocas : cfg.confianza.piso,
    };

    const perfil = {
      at: Date.now(),
      versionConfig: "v3-defectos",
      ejes: {
        base: { valor: memoria.base.dosisRodante, unidad: UNIDAD.base },
        umbral: { valor: memoria.umbral.dosisRodante, unidad: UNIDAD.umbral },
        vo2: { valor: memoria.vo2.dosisRodante, unidad: UNIDAD.vo2 },
        velocidad: mejor400 !== null
          ? { valor: mejor400, unidad: "s en el mejor 400 m",
              nota: mejor1k !== null ? `mejor 1 km ${Math.floor(mejor1k / 60)}:${String(mejor1k % 60).padStart(2, "0")}` : null }
          : { valor: null, unidad: UNIDAD.velocidad, nota: "sin parcial utilizable" },
        economia: { valor: memoria.economia.dosisRodante, unidad: UNIDAD.economia },
        durabilidad: { valor: durabilidadMin, unidad: "min sostenidos" },
        resistFatiga: {
          valor: desacopleMedio, unidad: "% de desacople",
          categoria: desacopleMedio === null ? null
            : desacopleMedio < cfg.desacople.buena ? "buena"
            : desacopleMedio <= cfg.desacople.aceptable ? "aceptable" : "mala",
        },
      },
      confianza,
      derivas,
      diagnostico: {
        carreras: carreras.length,
        conZonas,
        largasAnalizadas: derivas.length,
        largasCandidatas: largas.length,
        largasSinStream: sinStream,
        rapidasAnalizadas: rapidas.length,
        descartes,
        clavesStream,
        cruzados: cruSnap?.size || 0,
      },
    };

    /* --- Persistir: la consola lo lee sin recalcular --- */
    const lote = db.batch();
    lote.set(db.doc(`users/${uid}/perfil/current`), perfil);
    // Y una copia fechada. Sin histórico, el «mejor registro propio» que usa el
    // cálculo de brechas sería siempre la medición de hoy y la brecha valdría
    // cero para siempre. El id por día evita acumular una copia por pulsación.
    lote.set(db.doc(`users/${uid}/perfil/${isoDia(Date.now())}`), perfil);
    for (const eje of EJES) {
      lote.set(db.doc(`users/${uid}/adaptationMemory/${eje}`),
        { ...memoria[eje], at: Date.now() }, { merge: true });
    }
    await lote.commit();

    return { ok: true, perfil, memoria };
  },
);

/** Lo ya calculado, sin volver a pedir streams a Strava. */
export const leerPerfilAtleta = onCall(async (req) => {
  await assertAdmin(req.auth?.uid);
  const uid = String(req.data?.uid || "");
  if (!uid) throw new HttpsError("invalid-argument", "Falta uid");

  const [p, m] = await Promise.all([
    db.doc(`users/${uid}/perfil/current`).get(),
    db.collection(`users/${uid}/adaptationMemory`).get(),
  ]);

  const memoria: Record<string, any> = {};
  m.forEach((d) => { memoria[d.id] = d.data(); });

  return {
    ok: true,
    perfil: p.exists ? p.data() : null,
    memoria: m.size ? memoria : null,
  };
});
