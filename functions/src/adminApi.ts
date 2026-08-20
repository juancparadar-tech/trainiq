/**
 * PANEL DE ADMINISTRACIÓN — lista de espera + monitorización de atletas
 * ---------------------------------------------------------------------------
 * Un solo callable (`adminPanel`) devuelve todo lo que pinta el dashboard, y
 * tres callables de acción (invitar, revocar, rechazar). Se hace en una sola
 * llamada a propósito: el panel se abre entero o no se abre, y así no hay
 * media pantalla cargada mientras el resto gira.
 *
 * Quién es admin: el documento `config/admin` con un array `emails`.
 *   config/admin  →  { emails: ["tu@correo.com"] }
 * Si el documento no existe, NADIE es admin (y el panel no se puede abrir).
 * Nunca se lee del cliente: el email sale del token de Auth.
 *
 * Coste: el panel lee, por atleta, el estado + el plan + las sesiones de los
 * últimos 30 días + el sueño de 14. Con 50 betas son ~400 lecturas por
 * apertura: suficientemente barato para pulsar refrescar sin pensarlo, pero
 * no es un endpoint para tener abierto en un monitor todo el día.
 *
 * Ubicación: functions/src/adminApi.ts
 */

import { onCall, HttpsError } from "firebase-functions/v2/https";
import { getAuth } from "firebase-admin/auth";
import { db } from "./lib/firestore";
import { assertAdmin } from "./lib/adminGate";
import { enviarPushAAtleta } from "./pushAvisos";

const DIA = 86400000;
const isoDia = (t: number) => new Date(t).toISOString().slice(0, 10);

interface FilaAtleta {
  uid: string;
  email: string | null;
  nombre: string | null;
  creado: number | null;
  ultimoAcceso: number | null;
  strava: boolean;
  intervals: boolean;
  // Estado del motor
  ctl: number | null;
  atl: number | null;
  tsb: number | null;
  acr: number | null;
  calculadoAt: number | null;
  // Plan
  tienePlan: boolean;
  objetivo: string | null;
  fechaCarrera: string | null;
  // Comportamiento
  km7: number;
  km30: number;
  prescritas30: number;
  ejecutadas30: number;
  adherencia: number | null;   // 0-1
  ultimaCarrera: string | null;
  sueñoMedio: number | null;   // horas, últimos 14 días
  alertas: string[];
}

/** Resumen de un atleta. Tolerante: un usuario a medio configurar no rompe nada. */
async function filaAtleta(uid: string): Promise<FilaAtleta> {
  const ahora = Date.now();
  const desde30 = isoDia(ahora - 30 * DIA);
  const desde7 = isoDia(ahora - 7 * DIA);

  const [usuario, estado, plan, cfg, conStrava, conIntervals, sesiones, actividades, sueño] =
    await Promise.all([
      getAuth().getUser(uid).catch(() => null),
      db.getAll(...Array.from({ length: 5 }, (_, i) =>
        db.doc(`users/${uid}/state/${isoDia(ahora - i * DIA)}`))).catch(() => null),
      db.doc(`users/${uid}/plan/current`).get().catch(() => null),
      db.doc(`users/${uid}/planConfig/current`).get().catch(() => null),
      db.doc(`users/${uid}/connections/strava`).get().catch(() => null),
      db.doc(`users/${uid}/connections/intervals`).get().catch(() => null),
      db.collection(`users/${uid}/sessions`).where("fecha", ">=", desde30).get().catch(() => null),
      db.collection(`users/${uid}/actividades`).where("fecha", ">=", desde30).get().catch(() => null),
      db.collection(`users/${uid}/wellness`).where("fecha", ">=", isoDia(ahora - 14 * DIA)).get().catch(() => null),
    ]);

  // computeStateCore NO escribe state/current: guarda un documento por dia
  // (state/2026-07-29). Por eso hay que leer el mas reciente, no un id fijo.
  // getAll devuelve los 5 en orden: el primero que exista es el mas reciente.
  const stDoc = Array.isArray(estado) ? (estado.find((d: any) => d && d.exists) || null) : null;
  const st = (stDoc ? (stDoc.data() as any) : {}) || {};
  const pl = (plan?.data() as any) || {};
  const cf = (cfg?.data() as any) || {};

  // Volumen y adherencia: cuentan las sesiones del plan Y las carreras libres.
  let km7 = 0, km30 = 0, prescritas30 = 0, ejecutadas30 = 0;
  let ultimaCarrera: string | null = null;
  const marcarCarrera = (f: unknown) => {
    const fecha = typeof f === "string" ? f : "";
    if (fecha && (!ultimaCarrera || fecha > String(ultimaCarrera))) ultimaCarrera = fecha;
  };
  const hoyISO = isoDia(ahora);

  sesiones?.forEach((d) => {
    const s = d.data() as any;
    const fam = s?.prescripcion?.familia;
    if (fam && fam !== "descanso" && s.fecha <= hoyISO) prescritas30++;
    if (s.estado === "ejecutada") {
      ejecutadas30++;
      const km = (s.ejecucion?.distanciaM || 0) / 1000;
      km30 += km;
      if (s.fecha >= desde7) km7 += km;
      marcarCarrera(s.fecha);
    }
  });
  actividades?.forEach((d) => {
    const a = d.data() as any;
    const km = (a.distanciaM || 0) / 1000;
    km30 += km;
    if (a.fecha >= desde7) km7 += km;
    marcarCarrera(a.fecha);
  });

  let horas = 0, nSueño = 0;
  sueño?.forEach((d) => {
    const w = d.data() as any;
    if (w.sleepSecs) { horas += w.sleepSecs / 3600; nSueño++; }
  });

  const ctl = typeof st.ctl === "number" ? st.ctl : null;
  const atl = typeof st.atl === "number" ? st.atl : null;
  const tsb = typeof st.tsb === "number" ? st.tsb : null;
  const acr = ctl && ctl > 0 && atl !== null ? atl / ctl : null;
  const adherencia = prescritas30 > 0 ? Math.min(1, ejecutadas30 / prescritas30) : null;

  // Alertas: solo lo que pediría una llamada al atleta.
  const alertas: string[] = [];
  if (!conStrava?.exists) alertas.push("sin-strava");
  if (acr !== null && acr > 1.3) alertas.push("carga-alta");
  if (acr !== null && acr < 0.8 && ctl !== null && ctl > 10) alertas.push("carga-baja");
  if (tsb !== null && tsb < -25) alertas.push("sobrecarga");
  if (adherencia !== null && adherencia < 0.5) alertas.push("adherencia-baja");
  const ultima: string = ultimaCarrera ? String(ultimaCarrera) : "";
  if (ultima && ultima < isoDia(ahora - 10 * DIA)) alertas.push("inactivo");
  if (!ultima) alertas.push("sin-carreras");
  if (st.at && st.at < ahora - 2 * DIA) alertas.push("sin-recalculo");

  return {
    uid,
    email: usuario?.email || null,
    nombre: usuario?.displayName || null,
    creado: usuario?.metadata?.creationTime ? Date.parse(usuario.metadata.creationTime) : null,
    ultimoAcceso: usuario?.metadata?.lastSignInTime ? Date.parse(usuario.metadata.lastSignInTime) : null,
    strava: !!conStrava?.exists,
    intervals: !!conIntervals?.exists,
    ctl, atl, tsb,
    acr: acr !== null ? Math.round(acr * 100) / 100 : null,
    calculadoAt: st.at || (stDoc ? Date.parse(stDoc.id + "T12:00:00Z") : null),
    tienePlan: !!plan?.exists,
    objetivo: cf?.objetivo?.tipo || cf?.objetivo?.distancia || null,
    fechaCarrera: cf?.objetivo?.fechaCarrera || pl?.fechaCarrera || null,
    km7: Math.round(km7 * 10) / 10,
    km30: Math.round(km30 * 10) / 10,
    prescritas30, ejecutadas30,
    adherencia: adherencia !== null ? Math.round(adherencia * 100) / 100 : null,
    ultimaCarrera: ultima || null,
    sueñoMedio: nSueño ? Math.round((horas / nSueño) * 10) / 10 : null,
    alertas,
  };
}

/** Todo el panel de una vez: métricas, atletas y lista de espera. */
export const adminPanel = onCall({ timeoutSeconds: 120, memory: "512MiB" }, async (req) => {
  await assertAdmin(req.auth?.uid);
  const ahora = Date.now();

  // Los invitados son la fuente de verdad de "quién es beta".
  const invitados = await db.collection("betaAccess").get();
  const emailsInvitados = new Set(invitados.docs.map((d) => d.id.toLowerCase()));

  // Los atletas con datos: parents de subcolecciones, existan o no como doc.
  const refs = await db.collection("users").listDocuments();
  const uids = refs.slice(0, 200).map((r) => r.id);

  // De 8 en 8: evita abrir 200 conexiones a Firestore a la vez.
  const atletas: FilaAtleta[] = [];
  for (let i = 0; i < uids.length; i += 8) {
    const tanda = await Promise.all(uids.slice(i, i + 8).map((u) => filaAtleta(u).catch(() => null)));
    tanda.forEach((f) => { if (f) atletas.push(f); });
  }
  atletas.sort((a, b) => (b.ultimoAcceso || 0) - (a.ultimoAcceso || 0));

  const solicitudes = (await db.collection("betaRequests").orderBy("at", "desc").limit(100).get())
    .docs.map((d) => {
      const s = d.data() as any;
      return {
        uid: d.id,
        email: s.email || null,
        nombre: s.nombre || null,
        motivo: s.motivo || null,
        at: s.at || null,
        estado: s.estado || "pendiente",
        yaInvitado: emailsInvitados.has(String(s.email || "").toLowerCase()),
      };
    });

  // Embudo de activacion. Cada etapa es un subconjunto de la anterior, asi que
  // la caida entre dos numeros consecutivos dice DONDE se atascan, no solo
  // cuantos llegaron al final.
  const eRegistrados = atletas.length;
  const eStrava = atletas.filter((a) => a.strava).length;
  const ePlan = atletas.filter((a) => a.strava && a.tienePlan).length;
  const ePrimera = atletas.filter((a) => a.strava && a.tienePlan && a.ejecutadas30 > 0).length;
  const eActivos = atletas.filter((a) => a.strava && a.tienePlan
    && a.ultimaCarrera && a.ultimaCarrera >= isoDia(ahora - 7 * DIA)).length;

  const conStrava = atletas.filter((a) => a.strava).length;
  const activos7 = atletas.filter((a) => a.ultimaCarrera && a.ultimaCarrera >= isoDia(ahora - 7 * DIA)).length;
  const conPlan = atletas.filter((a) => a.tienePlan).length;
  const adherencias = atletas.map((a) => a.adherencia).filter((v): v is number => v !== null);
  const conSueño = atletas.filter((a) => a.sueñoMedio !== null).length;

  let modoBeta = "cerrada";
  try { modoBeta = ((await db.doc("config/beta").get()).data() as any)?.modo || "cerrada"; } catch (e) { /* nada */ }

  // Invitaciones por enlace, con su estado calculado.
  let invitaciones: any[] = [];
  try {
    invitaciones = (await db.collection("betaInvites").orderBy("at", "desc").limit(50).get())
      .docs.map((d) => {
        const i = d.data() as any;
        const agotada = (i.usos || 0) >= (i.usosMax || 1);
        const caducada = i.caduca && i.caduca < ahora;
        return {
          token: d.id,
          nota: i.nota || null,
          usos: i.usos || 0,
          usosMax: i.usosMax || 1,
          caduca: i.caduca || null,
          canjes: i.canjes || [],
          creadoPor: i.creadoPor || null,
          at: i.at || null,
          estado: caducada ? "caducada" : agotada ? "agotada" : "activa",
        };
      });
  } catch (e) { /* aun no hay invitaciones */ }

  return {
    generadoAt: ahora,
    modoBeta,
    invitaciones,
    embudo: [
      { etapa: "Registrados", n: eRegistrados, pista: "entraron con Google" },
      { etapa: "Conecto Strava", n: eStrava, pista: "sin esto no hay datos" },
      { etapa: "Genero plan", n: ePlan, pista: "configuro su objetivo" },
      { etapa: "Primera sesion", n: ePrimera, pista: "ejecuto un entreno del plan" },
      { etapa: "Activo 7 dias", n: eActivos, pista: "sigue corriendo" },
    ],
    metricas: {
      invitados: emailsInvitados.size,
      registrados: atletas.length,
      conStrava, conIntervals: atletas.filter((a) => a.intervals).length,
      conPlan, activos7, conSueño,
      enEspera: solicitudes.filter((s) => s.estado === "pendiente" && !s.yaInvitado).length,
      km7Total: Math.round(atletas.reduce((a, x) => a + x.km7, 0)),
      km30Total: Math.round(atletas.reduce((a, x) => a + x.km30, 0)),
      adherenciaMedia: adherencias.length
        ? Math.round((adherencias.reduce((a, v) => a + v, 0) / adherencias.length) * 100) / 100 : null,
      conAlertas: atletas.filter((a) => a.alertas.length > 0).length,
    },
    atletas,
    solicitudes,
  };
});

/** Dar acceso. Marca la solicitud como aceptada si venía de la lista. */
export const adminInvitar = onCall(async (req) => {
  const admin = await assertAdmin(req.auth?.uid);
  const email = String(req.data?.email || "").trim().toLowerCase();
  if (!email.includes("@")) throw new HttpsError("invalid-argument", "Email no valido");

  await db.doc(`betaAccess/${email}`).set({
    email, invitadoPor: admin, nota: String(req.data?.nota || "").slice(0, 200) || null, at: Date.now(),
  }, { merge: true });

  const uid = String(req.data?.uid || "");
  if (uid) {
    await db.doc(`betaRequests/${uid}`)
      .set({ estado: "aceptada", aceptadaAt: Date.now(), aceptadaPor: admin }, { merge: true })
      .catch(() => null);
  }
  return { ok: true, email };
});

/** Quitar acceso. No borra los datos del atleta, solo la llave. */
export const adminRevocar = onCall(async (req) => {
  await assertAdmin(req.auth?.uid);
  const email = String(req.data?.email || "").trim().toLowerCase();
  if (!email) throw new HttpsError("invalid-argument", "Falta email");
  await db.doc(`betaAccess/${email}`).delete();
  return { ok: true };
});

/** Descartar una solicitud sin dar acceso. */
export const adminRechazar = onCall(async (req) => {
  const admin = await assertAdmin(req.auth?.uid);
  const uid = String(req.data?.uid || "");
  if (!uid) throw new HttpsError("invalid-argument", "Falta uid");
  await db.doc(`betaRequests/${uid}`)
    .set({ estado: "rechazada", at2: Date.now(), por: admin }, { merge: true });
  return { ok: true };
});

/** Abrir o cerrar la beta sin redeploy. */
export const adminModoBeta = onCall(async (req) => {
  await assertAdmin(req.auth?.uid);
  const modo = req.data?.modo === "abierta" ? "abierta" : "cerrada";
  await db.doc("config/beta").set({ modo, at: Date.now() }, { merge: true });
  return { ok: true, modo };
});

/**
 * Aviso push a TODOS los atletas con notificaciones activas — para anuncios
 * que necesitan llegar a todo el mundo (p. ej. "reinstala la app para ver
 * las mejoras"), no a uno en particular como `enviarPushAAtleta` normalmente
 * se usa desde el motor.
 *
 * Reusa `enviarPushAAtleta` una vez por atleta en vez de reimplementar el
 * envío: mismo respeto a `connections/push.activo` y a las preferencias por
 * tag. El tag es único por envío (timestamp), así un aviso general nunca
 * queda silenciado por una preferencia vieja de otra categoría.
 */
export const adminAvisoBroadcast = onCall(async (req) => {
  await assertAdmin(req.auth?.uid);
  const titulo = String(req.data?.titulo || "").trim();
  const cuerpo = String(req.data?.cuerpo || "").trim();
  const url = String(req.data?.url || "/").trim() || "/";
  if (!titulo) throw new HttpsError("invalid-argument", "Falta el título");
  if (!cuerpo) throw new HttpsError("invalid-argument", "Falta el cuerpo del mensaje");

  const tag = `aviso-${Date.now()}`;
  const refs = await db.collection("users").listDocuments();
  let enviados = 0, sinPush = 0;
  for (const ref of refs) {
    const ok = await enviarPushAAtleta(ref.id, titulo, cuerpo, tag, url);
    if (ok) enviados++; else sinPush++;
  }
  return { ok: true, enviados, sinPush, total: refs.length };
});
