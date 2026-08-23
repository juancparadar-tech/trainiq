/**
 * Threshold — "Hoy" del atleta, no el del servidor
 * ============================================================================
 * Cloud Functions corre en UTC. Bogotá es UTC-5 todo el año (sin horario de
 * verano), así que entre las 19:00 y las 23:59 hora de Bogotá, `new
 * Date().toISOString()` ya está en el día siguiente en UTC -- el motor
 * confundía la noche de HOY con la madrugada de MAÑANA durante esas 5 horas
 * diarias. Detectado primero en el aviso nocturno (el estado del atardecer se
 * guardaba con la fecha de mañana) y corregido ahí con `hoyLocal()`
 * (index.ts) -- esta es la misma función, movida a un sitio compartido para
 * que el motor de planificación (motorV3.ts, el que de verdad decide qué
 * entrena el atleta) y el resto del backend usen la MISMA fuente de verdad,
 * en vez de cada archivo con su propio `new Date().toISOString().slice(0,10)`
 * en crudo.
 *
 * TZ_APP es la zona de referencia de la beta. Cuando haya atletas en varios
 * husos, esto debe leer la zona que el front guarda en connections/push (ver
 * el uso de `zona` en avisoNocturno.ts).
 */
export const TZ_APP = "America/Bogota";

/** Fecha (YYYY-MM-DD) de HOY en la zona del atleta, no la del servidor. */
export function hoyLocal(tz: string = TZ_APP): string {
  // en-CA da directamente YYYY-MM-DD.
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit",
  }).format(new Date());
}

/** Lunes (YYYY-MM-DD) de la semana que contiene la fecha local de HOY. */
export function lunesLocal(tz: string = TZ_APP): string {
  const hoy = hoyLocal(tz);
  const d = new Date(hoy + "T12:00:00Z"); // mediodía UTC: nunca cruza de día al restar
  const dow = (d.getUTCDay() + 6) % 7; // 0=lunes .. 6=domingo
  d.setUTCDate(d.getUTCDate() - dow);
  return d.toISOString().slice(0, 10);
}
