import { db } from "./lib/firestore";
import { brechasDe } from "./perfilEvento";
import { elegirSesion, Contexto, Eleccion } from "./catalogo";
import { Eje } from "./perfil";
import { construirSesionNatacion, EleccionNatacion } from "./natacion";

export interface SesionExtraInput {
  uid: string;
  fechaObjetivo: string;
  minutosDisponibles: number;
  /** 'running' (por defecto) o 'natacion'. Natación no pasa por el catálogo
   *  de running: es su propio Prescription Engine (ver natacion.ts). */
  deporte?: "running" | "natacion";
  /** Umbral de natación (s/100m), ya leído de Intervals.icu por el llamador.
   *  Si falta y deporte='natacion', se devuelve motivo, no se inventa. */
  umbralNatacionSeg100m?: number | null;
}

export interface SesionExtraResultado {
  ok: boolean;
  motivo?: string;
  deporte?: "running" | "natacion";
  eje?: Eje | "natacion";
  porque?: string;
  eleccion?: Eleccion | EleccionNatacion;
  advertencia?: string | null;
  /** Carga estimada que añade esta sesión (min ponderados por intensidad). */
  cargaExtra?: number;
  /** % que esa carga añade sobre tu semana actual. */
  impactoCargaPct?: number;
}

const COSTE_EJE: Record<Eje, number> = {
  base: 2, economia: 3, velocidad: 4, umbral: 6,
  resistFatiga: 6, durabilidad: 7, vo2: 8,
};

const FAMILIAS_DURAS = new Set(["umbral","vo2","intervalos","tempo","series","carrera","test"]);

// Carga relativa por minuto según el eje (proxy tipo TRIMP-por-zona, sin FC en
// tiempo real). Convierte "45 min de umbral" en carga comparable a "60 de base".
// [PROVISIONAL] afinable por el fisiólogo.
const INTENSIDAD_EJE: Record<Eje, number> = {
  base: 1.0, economia: 1.1, durabilidad: 1.2,
  velocidad: 1.5, umbral: 1.6, resistFatiga: 1.6, vo2: 2.0,
};

function isoMasDias(iso: string, n: number): string {
  return new Date(new Date(iso + "T12:00:00Z").getTime() + n * 86400000)
    .toISOString().slice(0, 10);
}

async function sesionDe(uid: string, fecha: string): Promise<any | null> {
  const d = await db.doc(`users/${uid}/sessions/${fecha}`).get();
  return d.exists ? d.data() : null;
}

function ejeDeSesion(s: any): string | null {
  return s?.eje || s?.prescripcion?.eje || s?.prescripcion?.familia || s?.familia || null;
}

export async function sesionExtra(input: SesionExtraInput): Promise<SesionExtraResultado> {
  const { uid, fechaObjetivo, minutosDisponibles, deporte } = input;
  if (minutosDisponibles < 15) {
    return { ok: false, motivo: "Con menos de 15 minutos no alcanza para una sesión con sentido." };
  }

  const br: any = await brechasDe(uid);
  if (!br.ok) return { ok: false, motivo: `No pude leer tu perfil (${br.motivo}).` };

  // ---- Natación: Prescription Engine aparte, no pasa por el catálogo de running ----
  if (deporte === "natacion") {
    const umbral = input.umbralNatacionSeg100m;
    if (!umbral) {
      return {
        ok: false, deporte: "natacion",
        motivo: "No tienes un umbral de natación configurado en Intervals.icu " +
          "(Settings → Swim). Configúralo ahí para que el motor pueda prescribir ritmos.",
      };
    }
    const readiness: number = br.readiness ?? br.tsb ?? 0;
    const eleccion = construirSesionNatacion(minutosDisponibles, readiness, umbral);
    return {
      ok: true, deporte: "natacion", eje: "natacion",
      porque: eleccion.intencion, eleccion,
    };
  }

  const filas: any[] = br.filas || [];
  if (!filas.length) return { ok: false, motivo: "No hay brechas calculables todavía." };

  const readiness: number = br.readiness ?? br.tsb ?? 0;
  const progreso: number = br.progreso ?? 0.5;
  const enTaper: boolean = br.momento === "taper";

  const ejesCubiertos = new Set<string>();
  const diaAntes = await sesionDe(uid, isoMasDias(fechaObjetivo, -1));
  const diaDespues = await sesionDe(uid, isoMasDias(fechaObjetivo, 1));
  const sesionMismoDia = await sesionDe(uid, fechaObjetivo);
  for (let off = -3; off <= 3; off++) {
    const s = off === -1 ? diaAntes : off === 1 ? diaDespues : off === 0 ? sesionMismoDia
      : await sesionDe(uid, isoMasDias(fechaObjetivo, off));
    const e = ejeDeSesion(s);
    if (e) ejesCubiertos.add(e);
  }

  const antesDuro = FAMILIAS_DURAS.has((ejeDeSesion(diaAntes) || "").toLowerCase());
  const despuesDuro = FAMILIAS_DURAS.has((ejeDeSesion(diaDespues) || "").toLowerCase());
  const debeSerSuave = antesDuro || despuesDuro;

  const cargado = readiness < -10;
  const ranking = filas
    .filter((f) => f.eje && !f.sinReferencia)
    .map((f) => {
      const coste = COSTE_EJE[f.eje as Eje] ?? 5;
      let score = (f.brechaEfectiva ?? f.brecha ?? 0) * (f.peso ?? 1);
      if (cargado) score -= (coste / 10) * 0.5;
      if (ejesCubiertos.has(f.eje)) score -= 0.25;
      if (debeSerSuave && coste >= 6) score -= 0.6;
      const dias = f.diasSinEstimulo;
      if (typeof dias === "number" && dias > 10) score += 0.15;
      return { eje: f.eje as Eje, score, brecha: f.brecha, coste, confianza: f.confianza };
    })
    .sort((a, b) => b.score - a.score);

  if (!ranking.length) return { ok: false, motivo: "No encontré un eje con brecha suficiente para complementar." };

  const elegido = ranking[0];
  const dosis = Math.max(15, Math.min(minutosDisponibles, 60));

  const ctx: Contexto = {
    progreso,
    enTaper,
    readiness,
    ritmoObjetivoSeg: br.ritmoObjetivoSeg ?? null,
    recientes: [],
    estructurasRecientes: [],
    evento: br.evento,
    maxMinSesion: minutosDisponibles,
    perfil: br.perfilAtleta,
  };

  const eleccion = elegirSesion(elegido.eje, dosis, ctx, "entrenar");
  if (!eleccion) {
    return { ok: false, motivo: `No hay una sesión de ${elegido.eje} que quepa en ${minutosDisponibles} minutos.` };
  }

  // --- Evaluación de carga extra: cuánto suma esta sesión a tu semana ---
  const cargaExtra = Math.round(eleccion.minTotales * (INTENSIDAD_EJE[elegido.eje] ?? 1.3));
  // Carga ya planificada en la ventana de 7 días alrededor de la fecha objetivo.
  let cargaSemana = 0;
  for (let off = -3; off <= 3; off++) {
    const sd = off === -1 ? diaAntes : off === 1 ? diaDespues : off === 0 ? sesionMismoDia
      : await sesionDe(uid, isoMasDias(fechaObjetivo, off));
    if (!sd) continue;
    const dur = sd.prescripcion?.duracionMin || sd.duracionMin || 0;
    const ejeS = (ejeDeSesion(sd) || "base").toLowerCase();
    const fam = FAMILIAS_DURAS.has(ejeS) ? 1.6 : 1.0;   // aprox por familia
    cargaSemana += dur * fam;
  }
  const impactoCargaPct = cargaSemana > 0 ? Math.round((cargaExtra / cargaSemana) * 100) : null;

  const razones: string[] = [];
  if (ejesCubiertos.has(elegido.eje)) {
    razones.push(`refuerza tu ${elegido.eje}, que ya trabajas esta semana`);
  } else {
    razones.push(`tu plan no toca ${elegido.eje} esta semana`);
  }
  if (cargado) razones.push("vienes con fatiga, así que elegí algo que suma sin cargarte de más");
  if (debeSerSuave) razones.push("tienes una sesión exigente al lado, mantengo esta contenida");
  const porque = `Elegí ${elegido.eje}: ${razones.join("; ")}.`;

  const advertencia = sesionMismoDia && sesionMismoDia.estado !== "descanso"
    ? `Ya tienes una sesión ese día. Esta sería adicional.`
    : null;

  // Aviso de carga: si añade más de ~25% a tu semana, dilo.
  let adv = advertencia;
  if (impactoCargaPct !== null && impactoCargaPct > 25) {
    const avisoCarga = `Añade ~${impactoCargaPct}% a tu carga de esta semana; valóralo si ya vienes exigido.`;
    adv = adv ? `${adv} ${avisoCarga}` : avisoCarga;
  }
  return {
    ok: true, eje: elegido.eje, porque, eleccion, advertencia: adv,
    cargaExtra, impactoCargaPct: impactoCargaPct ?? undefined,
  };
}
