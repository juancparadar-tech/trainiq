/**
 * Threshold — Sesiones Libres (carreras huerfanas)
 * ============================================================================
 * Una actividad de Strava que ninguna sesion del plan reclama se registra como
 * SESION LIBRE real en users/{uid}/sessions/: estado "ejecutada" + ejecucion,
 * clasificada con clasificar() (mismo clasificador que todo lo demas), cuenta
 * para ETP y zonas, marcada origen "libre" para excluirla de la ADHERENCIA.
 *
 * NO DUPLICA CARGA: el PMC viene de Intervals.icu, no de sessions/.
 * STREAM: solo si fcMedia >= UMBRAL_FC_STREAM * fcMax (sin FC alta, clasificar
 * no pasa de rodaje de todos modos).
 */

import { Sesion, PrescripcionSesion, EjecucionSesion } from "./sesiones";
import { ActividadStrava, aEjecucion, analizarSesion } from "./motorSesiones";
import { HrVelStream } from "./strava/client";
import { getFirestore } from "firebase-admin/firestore";

const db = getFirestore();

// [HIPOTESIS] gatillo de descarga de stream: FC media >= 85% de FCmax.
export const UMBRAL_FC_STREAM = 0.85;
export const MIN_LARGO = 90;   // min: rodaje libre >= esto = "largo"

export function tipoAFamilia(tipo: string | undefined, movingTimeS: number): string {
  switch (tipo) {
    case "carrera": return "intervalos";
    case "tempo":   return "tempo";
    case "test":    return "tempo";
    case "rodaje":
    case "otro":
    default:
      return movingTimeS >= MIN_LARGO * 60 ? "largo" : "facil";
  }
}

export interface DepsLibres {
  traerStream: (activityId: string) => Promise<HrVelStream | null>;
}

const DOW = ["SU", "MO", "TU", "WE", "TH", "FR", "SA"];
function diaISO(fecha: string): string {
  const d = new Date(fecha + "T12:00:00Z").getUTCDay();
  return DOW[d] || "MO";
}
function zonaDeFamilia(f: string): string {
  if (f === "intervalos") return "Z4-Z5";
  if (f === "tempo") return "Z3-Z4";
  return "Z2";
}
function tituloDeFamilia(f: string): string {
  if (f === "intervalos") return "Carrera libre (dura)";
  if (f === "tempo") return "Carrera libre (tempo)";
  if (f === "largo") return "Carrera libre (larga)";
  return "Carrera libre";
}

export async function construirSesionLibre(
  a: ActividadStrava,
  etpActual: number | null,
  fcMax: number | null,
  deps: DepsLibres,
): Promise<Sesion | null> {
  if (!a || !a.id) return null;
  if (!a.sport || !a.sport.toLowerCase().includes("run")) return null;
  if ((a.movingTimeS || 0) < 600) return null;

  const fcRatio = (a.fcMedia && fcMax && fcMax > 0) ? a.fcMedia / fcMax : 0;
  let stream: HrVelStream | null = null;
  if (fcRatio >= UMBRAL_FC_STREAM) {
    try { stream = await deps.traerStream(a.id); } catch { stream = null; }
  }

  const ejecucion: EjecucionSesion = aEjecucion(a, stream !== null);
  const durRealMin = Math.round((a.movingTimeS || 0) / 60);

  const prescripcion: PrescripcionSesion = {
    familia: "facil",
    titulo: "Carrera libre",
    duracionMin: durRealMin,
    zona: "-",
    estructura: { calentamiento: null, ejecucion: null, enfriamiento: null },
    bloques: null,
    tssEstimado: 0,
    etpUsadoSegKm: null,
    readinessUsado: null,
    evidenceConfidence: null,
    guiaRitmo: null,
  };

  const sesion: Sesion = {
    fecha: a.fecha,
    dia: diaISO(a.fecha),
    semanaIdx: -1,
    cicloIdx: -1,
    esDescarga: false,
    esInicioMesociclo: false,
    estado: "ejecutada",
    prescripcion,
    ejecucion,
    analisis: null,
    generadaEn: Date.now(),
    regeneradaEn: null,
    origen: "libre",
    noAdherencia: true,
  };

  const res = analizarSesion(sesion, ejecucion, stream, etpActual, fcMax, null);
  sesion.analisis = res.analisis;

  const familia = tipoAFamilia(res.clasificacion ? res.clasificacion.tipo : undefined, a.movingTimeS || 0);
  sesion.prescripcion.familia = familia;
  sesion.prescripcion.zona = zonaDeFamilia(familia);
  sesion.prescripcion.titulo = tituloDeFamilia(familia);

  return sesion;
}

export async function guardarSesionesLibres(
  uid: string,
  huerfanas: ActividadStrava[],
  etpActual: number | null,
  fcMax: number | null,
  deps: DepsLibres,
): Promise<{ creadas: number }> {
  if (!huerfanas || !huerfanas.length) return { creadas: 0 };

  const desde = huerfanas.reduce((min, a) => (a.fecha < min ? a.fecha : min), huerfanas[0].fecha);
  const snap = await db.collection("users/" + uid + "/sessions").where("fecha", ">=", desde).get();
  const usadas = new Set<string>();
  const ocupadasPorPlan = new Set<string>();
  snap.forEach((d) => {
    const s = d.data() as Sesion;
    if (s.ejecucion && s.ejecucion.stravaId) usadas.add(String(s.ejecucion.stravaId));
    if (s.estado === "ejecutada" && s.origen !== "libre") ocupadasPorPlan.add(d.id);
  });

  let creadas = 0;
  const lote = db.batch();
  for (const a of huerfanas) {
    if (usadas.has(String(a.id))) continue;
    if (ocupadasPorPlan.has(a.fecha)) continue;
    const sesion = await construirSesionLibre(a, etpActual, fcMax, deps);
    if (!sesion) continue;
    lote.set(db.doc("users/" + uid + "/sessions/" + sesion.fecha), sesion, { merge: true });
    creadas++;
  }
  if (creadas > 0) await lote.commit();
  return { creadas };
}
