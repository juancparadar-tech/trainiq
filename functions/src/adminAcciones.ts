/**
 * ACCIONES DE ADMIN SOBRE UN ATLETA — borrar, vaciar plan, configurar
 * ---------------------------------------------------------------------------
 * `adminAtletaDetalle` es de solo lectura (audita al motor). Este archivo es
 * lo contrario: las tres acciones de ESCRITURA que el coach necesita hacer
 * sobre la cuenta de otra persona sin pasar por un script suelto.
 *
 * Cada una reutiliza el mismo núcleo que ya usa el camino del propio atleta
 * (`eliminarCuentaDe`, `limpiarEventosRelojDe`, `guardarObjetivoDe`, todos en
 * index.ts) — nunca una segunda implementación con otro criterio.
 *
 * Ubicación: functions/src/adminAcciones.ts
 */

import { onCall, HttpsError } from "firebase-functions/v2/https";
import { getAuth } from "firebase-admin/auth";
import { db } from "./lib/firestore";
import { assertAdmin } from "./lib/adminGate";
import { eliminarCuentaDe, limpiarEventosRelojDe, guardarObjetivoDe } from "./index";
import { escribirPlanV3 } from "./motorV3";

const secrets = ["STRAVA_CLIENT_ID", "STRAVA_CLIENT_SECRET", "TOKEN_ENC_KEY"];

/**
 * Borra la cuenta de un atleta por completo (Strava, Firestore, Auth) — es
 * exactamente `eliminarCuenta`, pero disparada por el coach sobre otro uid.
 * Irreversible, así que exige escribir el email del atleta como confirmación:
 * no basta con conocer el uid (que aparece en cualquier URL/log), hay que
 * saber a quién se está borrando.
 */
export const adminEliminarAtleta = onCall({ secrets }, async (req) => {
  await assertAdmin(req.auth?.uid);
  const uid = String(req.data?.uid || "");
  const emailConfirm = String(req.data?.emailConfirm || "").trim().toLowerCase();
  if (!uid) throw new HttpsError("invalid-argument", "Falta uid");
  if (!emailConfirm) throw new HttpsError("invalid-argument", "Falta el email de confirmación");

  const usuario = await getAuth().getUser(uid).catch(() => null);
  const emailReal = (usuario?.email || "").trim().toLowerCase();
  if (!emailReal || emailReal !== emailConfirm) {
    throw new HttpsError("failed-precondition", "El email no coincide con el de esta cuenta");
  }

  await eliminarCuentaDe(uid);
  return { ok: true };
});

/**
 * Vacía el plan de un atleta sin borrar su cuenta ni su historial ejecutado:
 * `planConfig/current`, `plan/current` y las sesiones futuras que aún no
 * corrió. Es lo que antes había que hacer a mano contra Firestore — el caso
 * que lo motivó fue justo un atleta que pasó a coach externo y se quedó con
 * sesiones huérfanas del motor.
 *
 * También limpia el reloj: si tiene Intervals.icu conectado, borra ahí los
 * eventos de Threshold en los próximos 45 días. Sin esto, el atleta se queda
 * con entrenos fantasma en Garmin que ya no existen en la app.
 */
export const adminEliminarPlan = onCall({ secrets }, async (req) => {
  await assertAdmin(req.auth?.uid);
  const uid = String(req.data?.uid || "");
  if (!uid) throw new HttpsError("invalid-argument", "Falta uid");

  const hoy = new Date(); hoy.setHours(0, 0, 0, 0);
  const hoyStr = hoy.toISOString().slice(0, 10);
  const finRango = new Date(hoy); finRango.setDate(finRango.getDate() + 45);
  const newest = finRango.toISOString().slice(0, 10);

  // Sesiones futuras no ejecutadas ni saltadas: lo ejecutado es historial
  // real del atleta y no se toca, aunque ya no tenga plan hacia adelante.
  const snap = await db.collection(`users/${uid}/sessions`).where("fecha", ">=", hoyStr).get();
  const batch = db.batch();
  let borradas = 0;
  snap.docs.forEach((d) => {
    const s = d.data() as any;
    if (s.estado === "ejecutada" || s.estado === "saltada") return;
    batch.delete(d.ref);
    borradas++;
  });
  if (borradas > 0) await batch.commit();

  await db.doc(`users/${uid}/planConfig/current`).delete().catch(() => {});
  await db.doc(`users/${uid}/plan/current`).delete().catch(() => {});

  const relojLimpiado = await limpiarEventosRelojDe(uid, hoyStr, newest);

  return { ok: true, borradas, relojLimpiado };
});

/**
 * Configura el objetivo + disponibilidad de un atleta por él, con los mismos
 * campos y la misma validación que el atleta usaría en #step-config — para
 * los casos donde el coach necesita destrabar el plan de alguien (un atleta
 * en modo "coach externo" que pasa a usar el motor, por ejemplo) sin
 * esperar a que esa persona entre a la app.
 *
 * Genera el plan de inmediato: el atleta no ve "guardado, espera al próximo
 * ciclo" sino su semana lista la próxima vez que abra la app. Si la
 * generación falla (p. ej. sin Strava conectado todavía), la configuración
 * queda guardada igual — el motor la usará en cuanto pueda calcular.
 */
export const adminConfigurarPlan = onCall({ secrets }, async (req) => {
  await assertAdmin(req.auth?.uid);
  const uid = String(req.data?.uid || "");
  if (!uid) throw new HttpsError("invalid-argument", "Falta uid");

  await guardarObjetivoDe(uid, req.data?.objetivo, req.data?.disponibilidad);

  try {
    await escribirPlanV3(uid);
    return { ok: true, planGenerado: true };
  } catch (e: any) {
    return { ok: true, planGenerado: false, motivo: e?.message || "No se pudo generar el plan todavía" };
  }
});
