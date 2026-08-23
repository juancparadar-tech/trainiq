/**
 * Cliente de Strava — OAuth (intercambio + refresco) y lectura de datos.
 * Lee la altitud media de CADA actividad (requisito: ajustar por dónde ocurrió).
 * Secretos leídos de entorno, nunca hardcodeados.
 */
export interface StravaTokens {
  access_token: string;
  refresh_token: string;
  expires_at: number; // epoch seconds
}

const TOKEN_URL = "https://www.strava.com/oauth/token";
const API = "https://www.strava.com/api/v3";

function clientCreds(): { id: string; secret: string } {
  const id = process.env.STRAVA_CLIENT_ID;
  const secret = process.env.STRAVA_CLIENT_SECRET;
  if (!id || !secret) throw new Error("Credenciales de Strava no configuradas");
  return { id, secret };
}

/** Intercambia el 'code' de OAuth por tokens (primer login del usuario). */
export async function exchangeCode(code: string): Promise<StravaTokens> {
  const { id, secret } = clientCreds();
  const res = await fetch(TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ client_id: id, client_secret: secret, code, grant_type: "authorization_code" }),
  });
  if (!res.ok) throw new Error(`Strava code exchange falló: ${res.status}`);
  const j = (await res.json()) as StravaTokens;
  return { access_token: j.access_token, refresh_token: j.refresh_token, expires_at: j.expires_at };
}

/** Refresca el access_token si está por expirar. Devuelve tokens vigentes. */
export async function ensureFresh(tokens: StravaTokens): Promise<StravaTokens> {
  const now = Math.floor(Date.now() / 1000);
  if (tokens.expires_at - now > 300) return tokens; // aún válido >5min
  const { id, secret } = clientCreds();
  const res = await fetch(TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      client_id: id, client_secret: secret,
      refresh_token: tokens.refresh_token, grant_type: "refresh_token",
    }),
  });
  if (!res.ok) throw new Error(`Strava refresh falló: ${res.status}`);
  const j = (await res.json()) as StravaTokens;
  return { access_token: j.access_token, refresh_token: j.refresh_token, expires_at: j.expires_at };
}

async function api(path: string, token: string): Promise<unknown> {
  const res = await fetch(`${API}${path}`, { headers: { Authorization: `Bearer ${token}` } });
  if (!res.ok) throw new Error(`Strava API ${path} -> ${res.status}`);
  return res.json();
}

/**
 * Lista actividades MÁS RECIENTES primero.
 * Strava devuelve /athlete/activities ordenado de más reciente a más antigua por defecto.
 * Traemos hasta `perPage` (máx 100 por página de Strava) — las más recientes, que es lo que importa
 * para un estado "de hoy". El parámetro `after` quedó como filtro opcional de piso temporal.
 */
export async function listActivities(token: string, after: number, perPage = 100): Promise<unknown[]> {
  // page=1 sin `after` devuelve las perPage más recientes (orden descendente de Strava).
  const arr = (await api(`/athlete/activities?per_page=${perPage}&page=1`, token)) as unknown[];
  // Filtro de piso temporal: descartar lo más viejo que `after` (epoch seg), por si acaso.
  return arr.filter((a) => {
    const s = (a as any).start_date ?? (a as any).start_date_local ?? "";
    const t = s ? Math.floor(Date.parse(s) / 1000) : 0;
    return t === 0 || t >= after;
  });
}

/** Altitud media de una actividad (lee el stream de altitud — dónde ocurrió). */
export async function activityMeanAltitude(token: string, activityId: string | number): Promise<number | null> {
  try {
    const data = (await api(
      `/activities/${activityId}/streams?keys=altitude&key_by_type=true&resolution=low`, token,
    )) as { altitude?: { data: number[] } };
    const arr = data.altitude?.data;
    if (!arr || arr.length === 0) return null;
    return Math.round((arr.reduce((a, b) => a + b, 0) / arr.length) * 10) / 10;
  } catch {
    return null; // sin GPS (cinta, natación en piscina) -> sin ajuste
  }
}

/** Stream de FC (bpm) momento a momento de una actividad. Para el comparador. */
export async function activityHrStream(token: string, activityId: string | number): Promise<number[] | null> {
  try {
    const data = (await api(
      `/activities/${activityId}/streams?keys=heartrate&key_by_type=true&resolution=medium`, token,
    )) as { heartrate?: { data: number[] } };
    const arr = data.heartrate?.data;
    if (!arr || arr.length === 0) return null;
    return arr;
  } catch {
    return null; // sin pulsómetro -> comparador cae a distancia/duración
  }
}

/**
 * Parciales por km TAL CUAL los calculó Strava, directo de la actividad --
 * no reconstruidos.
 *
 * BUG CORREGIDO (ago 2026, verificado dato por dato -- ni con resolution=high
 * los parciales reconstruidos desde el stream `distance` coincidían con
 * Strava/Intervals.icu para la misma carrera; el km 1 seguía en 7:21 contra
 * 6:35-6:37 en ambas). Causa real: el reloj (Garmin y la mayoría de relojes
 * de running) trae "vuelta automática cada 1km" por defecto -- ES EL RELOJ,
 * no Strava ni la app, quien decide en vivo cuándo se completó cada km, con
 * su propia fusión de GPS+sensores en tiempo real. Esa marca queda grabada
 * en el archivo (FIT) como una vuelta real, y tanto Strava como Intervals.icu
 * LEEN esa marca directamente -- no la recalculan del stream continuo después.
 * Reconstruir el cruce del km desde el stream de distancia (por preciso que
 * sea el muestreo) es un cálculo DISTINTO al que hizo el reloj en vivo, y
 * nunca va a coincidir exactamente.
 *
 * `splits_metric` viene en el detalle de la actividad (no en streams): son
 * los parciales por km que Strava ya calculó -- la MISMA fuente que pinta en
 * su propia pantalla "Parciales". Evita reconstruir nada.
 */
export interface SplitMetrico {
  km: number;            // número de split (1, 2, 3...)
  segS: number;           // tiempo en movimiento del tramo
  distM: number;          // distancia real del tramo (el último puede ser < 1000m)
}

export async function activitySplits(
  token: string,
  activityId: string | number,
): Promise<SplitMetrico[] | null> {
  try {
    const data = (await api(`/activities/${activityId}`, token)) as {
      splits_metric?: { distance: number; moving_time: number; split: number }[];
    };
    const splits = data.splits_metric;
    if (!splits || splits.length === 0) return null;
    return splits
      .sort((a, b) => a.split - b.split)
      .map((s) => ({ km: s.split, segS: s.moving_time, distM: s.distance }));
  } catch {
    return null; // sin splits (actividad manual, sin GPS) -> el llamador cae al reconstruido
  }
}

/**
 * Streams combinados FC + velocidad + tiempo de UNA actividad, en UNA sola llamada.
 * Base para: (1) estimar el ritmo umbral por banda de FC, (2) la gráfica de series de tiempo.
 *
 * - `heartrate`: bpm momento a momento.
 * - `velocity_smooth`: velocidad en m/s (Strava ya la suaviza un poco). Se deja CRUDA aquí;
 *    la conversión a ritmo (seg/km) se hace en el punto de uso para no perder el dato original.
 * - `time`: segundos transcurridos desde el inicio, para alinear el eje X de la gráfica.
 * - `distance`: metros acumulados desde el inicio, la misma serie que Strava usa para SUS
 *    propios parciales por km. Se pide explícitamente (ver bug corregido más abajo) en vez
 *    de reconstruir la distancia integrando `velocity_smooth`.
 *
 * Los arrays vienen alineados por índice (mismo largo) cuando Strava los entrega juntos.
 * Devuelve null si no hay FC o no hay velocidad (sin uno de los dos, no sirve para umbral ni gráfica).
 */
export interface HrVelStream {
  hr: number[];       // bpm
  velMs: number[];    // m/s (crudo de Strava)
  timeS: number[];    // segundos desde el inicio
  /** Altitud en metros, alineada al mismo índice. Ausente si Strava no la trae
   *  (cinta, actividad manual) — el perfil de desnivel simplemente no se dibuja. */
  altM?: number[];
  /**
   * BUG CORREGIDO (ago 2026, reportado por el atleta con capturas de Strava
   * al lado de la app: los parciales por km no coincidían -- el km 1 salía
   * 7:23 en la app contra 6:35 en Strava, 48s de diferencia, y varios otros
   * kms igual de lejos). La app reconstruía la distancia acumulada
   * INTEGRANDO `velocity_smooth` (v[i] * dt), que ya viene suavizada por
   * Strava y con el resolution=medium puede tener huecos -- cualquier parada
   * (semáforo, cruce) o tramo con velocidad ruidosa desalinea esa distancia
   * reconstruida de la real, y los parciales por km (que dependen de DÓNDE
   * cae cada marca de km) salían corridos. `distance` es la serie que Strava
   * ya trae lista -- la misma que usa para sus propios parciales -- y evita
   * reconstruir nada. Ausente en streams viejos guardados antes de este fix
   * (memoria de 60 días: se limpian solos).
   */
  distM?: number[];
  n: number;          // longitud común
}

export async function activityHrVelStream(
  token: string,
  activityId: string | number,
): Promise<HrVelStream | null> {
  try {
    // altitude y distance van en la misma llamada: Strava acepta varias keys
    // a la vez, así que ni el perfil de desnivel ni la distancia real cuestan
    // una petición extra.
    //
    // BUG CORREGIDO (ago 2026, con capturas de Intervals.icu al lado de la
    // app -- la MISMA carrera, mismos datos crudos, parciales lisos allá y
    // picos de hasta 90s/km acá en la app): "resolution=medium" limita el
    // stream a 1000 puntos. En una carrera de 90 minutos eso es un punto
    // cada ~5.4s -- de ahí para arriba, cualquier tramo con el punto más
    // cercano cayendo justo antes/después de la marca de km real introduce
    // un error de varios segundos en la interpolación, que a más distancia
    // total (carreras largas) se vuelve más grueso. Intervals.icu, con el
    // mismo GPS de origen pero sin ese límite de 1000 puntos, no tiene ese
    // problema. "resolution=high" (tope 10.000 puntos) deja el muestreo lo
    // bastante fino como para que la interpolación entre dos puntos nunca
    // introduzca un error perceptible en el km, sin importar la duración.
    const data = (await api(
      `/activities/${activityId}/streams?keys=heartrate,velocity_smooth,time,altitude,distance&key_by_type=true&resolution=high`,
      token,
    )) as {
      heartrate?: { data: number[] };
      velocity_smooth?: { data: number[] };
      time?: { data: number[] };
      altitude?: { data: number[] };
      distance?: { data: number[] };
    };

    const hr = data.heartrate?.data;
    const velMs = data.velocity_smooth?.data;
    const timeS = data.time?.data;
    const altitude = data.altitude?.data;
    const distance = data.distance?.data;

    // Necesitamos FC y velocidad sí o sí. El tiempo es deseable pero no crítico.
    if (!hr || hr.length === 0) return null;
    if (!velMs || velMs.length === 0) return null;

    // Alinear al menor largo común, por si algún stream viene con un punto de más/menos.
    const n = Math.min(hr.length, velMs.length, timeS?.length ?? Number.MAX_SAFE_INTEGER);
    const time = timeS ? timeS.slice(0, n) : Array.from({ length: n }, (_, i) => i);

    return {
      hr: hr.slice(0, n),
      velMs: velMs.slice(0, n),
      timeS: time,
      ...(altitude && altitude.length >= n ? { altM: altitude.slice(0, n) } : {}),
      ...(distance && distance.length >= n ? { distM: distance.slice(0, n) } : {}),
      n,
    };
  } catch {
    return null; // sin streams (cinta sin datos, actividad manual) -> el llamador decide el fallback
  }
}