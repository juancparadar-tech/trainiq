/**
 * FASE 1 — PERFIL DE EVENTO, DESTINO MÓVIL Y BRECHAS
 * ---------------------------------------------------------------------------
 * Convierte el ranking firmado de cada evento en pesos, los desplaza según lo
 * que queda de ciclo, y los cruza con el perfil medido en fase 0 para producir
 * la tabla de brechas. Sigue sin prescribir nada: el ranking de adaptaciones y
 * la dosis son fase 2.
 *
 * UN HUECO DEL DISEÑO QUE APARECIÓ AL PROGRAMARLO
 *
 * El Target Profile define IMPORTANCIA por eje, no un NIVEL objetivo. Y una
 * brecha necesita un nivel: sin saber cuánto umbral «debería» tener este
 * atleta, no hay distancia que medir. Los documentos hablaban de «distancia al
 * target normalizada» dando por hecho que el target era un valor, y no lo es.
 *
 * Salida adoptada, marcada como F-30 para que el director científico la
 * valide: la referencia de cada eje es el MEJOR REGISTRO DEL PROPIO ATLETA en
 * los últimos seis meses. La brecha es cuánto ha caído respecto a sí mismo.
 *
 *   - No requiere tablas normativas por edad, sexo y nivel, que no tenemos.
 *   - Es el mismo mecanismo que ya cierra «mantener forma», así que el modelo
 *     no gana un concepto nuevo.
 *   - En un atleta sin historia todas las brechas salen ~0 y el orden lo
 *     decide el peso del evento. Es el comportamiento correcto: cuando no hay
 *     nada que corregir, se siguen las prioridades de la prueba.
 *
 * Su límite conocido: un atleta que nunca ha trabajado un eje no tiene mejor
 * registro, así que no puede tener brecha por ese lado. Eso lo cubre el
 * decaimiento, que en ese caso vale 1 y amplifica la brecha hasta el máximo.
 *
 * Ubicación: functions/src/perfilEvento.ts
 */

import { onCall, HttpsError } from "firebase-functions/v2/https";
import { FieldPath } from "firebase-admin/firestore";
import { db } from "./lib/firestore";
import { assertAdmin } from "./lib/adminGate";
import { EJES, Eje } from "./perfil";
import {
  Evento, PerfilAtleta, perfilDe, baseRequerida, MARGEN, DESACOPLE,
  VIDA_MEDIA_DIAS, VENTANA_DIAS,
} from "./motorConfig";
import { estimarTiempoObjetivo, EsfuerzoResumen, VENTANA_BUSQUEDA_DIAS_DEFAULT } from "./tiempoObjetivo";

const DIA = 86400000;

/* ------------------------------------------------------------------ *
 * Rankings firmados
 * ------------------------------------------------------------------ */

export type Momento = "lejos" | "medio" | "cerca" | "taper";

/**
 * Orden de los siete ejes por evento y momento, tal y como quedó firmado.
 * El primero es el más importante. Los pesos se derivan con la curva, nunca
 * se escriben a mano.
 */
const RANKINGS: Record<string, Record<Momento, Eje[]>> = {
  "21K": {
    lejos: ["base", "economia", "umbral", "durabilidad", "resistFatiga", "velocidad", "vo2"],
    medio: ["umbral", "base", "durabilidad", "economia", "resistFatiga", "velocidad", "vo2"],
    cerca: ["resistFatiga", "umbral", "durabilidad", "economia", "base", "velocidad", "vo2"],
    taper: ["umbral", "economia", "resistFatiga", "base", "velocidad", "vo2", "durabilidad"],
  },
  "10K": {
    lejos: ["base", "umbral", "economia", "vo2", "velocidad", "durabilidad", "resistFatiga"],
    medio: ["umbral", "vo2", "economia", "base", "velocidad", "durabilidad", "resistFatiga"],
    cerca: ["vo2", "umbral", "economia", "velocidad", "base", "durabilidad", "resistFatiga"],
    taper: ["vo2", "economia", "umbral", "velocidad", "base", "resistFatiga", "durabilidad"],
  },
  "42K": {
    // Los tres primeros momentos aún no están firmados para maratón: se hereda
    // el 21K, que es la aproximación menos mala, y se marca con confianza baja
    // para que la consola lo advierta en lugar de disimularlo.
    lejos: ["base", "economia", "umbral", "durabilidad", "resistFatiga", "velocidad", "vo2"],
    medio: ["umbral", "base", "durabilidad", "economia", "resistFatiga", "velocidad", "vo2"],
    cerca: ["resistFatiga", "umbral", "durabilidad", "economia", "base", "velocidad", "vo2"],
    taper: ["resistFatiga", "economia", "umbral", "base", "velocidad", "vo2", "durabilidad"],
  },
  "5K": {
    // Igual que el maratón: hereda del 10K hasta que tenga los suyos. El taper
    // sí es propio porque el del 10K encaja tal cual en una prueba más corta.
    lejos: ["base", "umbral", "economia", "vo2", "velocidad", "durabilidad", "resistFatiga"],
    medio: ["umbral", "vo2", "economia", "base", "velocidad", "durabilidad", "resistFatiga"],
    cerca: ["vo2", "umbral", "economia", "velocidad", "base", "durabilidad", "resistFatiga"],
    taper: ["vo2", "economia", "umbral", "velocidad", "base", "resistFatiga", "durabilidad"],
  },
  // Sin evento: el orden responde a qué se deteriora antes y cuesta más
  // recuperar. Es el mismo en todo momento porque no hay fecha que se acerque.
  MANTENER: {
    lejos: ["vo2", "velocidad", "umbral", "economia", "base", "resistFatiga", "durabilidad"],
    medio: ["vo2", "velocidad", "umbral", "economia", "base", "resistFatiga", "durabilidad"],
    cerca: ["vo2", "velocidad", "umbral", "economia", "base", "resistFatiga", "durabilidad"],
    taper: ["vo2", "velocidad", "umbral", "economia", "base", "resistFatiga", "durabilidad"],
  },
};

/** Eventos con los tres primeros momentos heredados, no firmados. */
const HEREDADOS = new Set(["42K", "5K"]);

const CURVA_ORDEN = 0.75;
const TAPER_DIAS = 12;          // dentro del rango firmado de 10 a 14
const FRONTERA_MEDIO = 0.35;    // % del ciclo
const FRONTERA_CERCA = 0.75;

/** Ranking → pesos. El 1.º vale 1,00 y el 7.º 0,18. */
function pesosDe(orden: Eje[]): Record<Eje, number> {
  const out = {} as Record<Eje, number>;
  orden.forEach((eje, i) => {
    out[eje] = Math.round(Math.pow(CURVA_ORDEN, i) * 100) / 100;
  });
  for (const e of EJES) if (out[e] === undefined) out[e] = 0;
  return out;
}

/**
 * Target Profile en un instante del ciclo.
 *
 * Los tres primeros momentos se interpolan de forma continua sobre el
 * porcentaje del ciclo —el peso se desplaza un poco cada semana en lugar de
 * saltar en la frontera del mesociclo—. El taper no se interpola: es una fase
 * distinta con su propio orden, y entra de golpe en días absolutos porque el
 * afinamiento no escala con la duración de la preparación.
 */
export function targetProfile(
  evento: string,
  diasRestantes: number | null,
  duracionCicloDias: number | null,
): { pesos: Record<Eje, number>; momento: string; progreso: number; heredado: boolean } {
  const tabla = RANKINGS[evento] || RANKINGS.MANTENER;
  const heredado = HEREDADOS.has(evento);

  // Sin fecha de carrera no hay trayectoria: manda el modo mantener.
  if (diasRestantes === null || !duracionCicloDias || duracionCicloDias <= 0) {
    return {
      pesos: pesosDe(RANKINGS.MANTENER.lejos),
      momento: "mantener", progreso: 0, heredado: false,
    };
  }

  if (diasRestantes <= TAPER_DIAS) {
    return { pesos: pesosDe(tabla.taper), momento: "taper", progreso: 1, heredado };
  }

  const transcurrido = duracionCicloDias - diasRestantes;
  const progreso = Math.max(0, Math.min(1, transcurrido / duracionCicloDias));

  const pLejos = pesosDe(tabla.lejos);
  const pMedio = pesosDe(tabla.medio);
  const pCerca = pesosDe(tabla.cerca);

  // Interpolación lineal entre las anclas contiguas.
  const mezcla = (a: Record<Eje, number>, b: Record<Eje, number>, t: number) => {
    const out = {} as Record<Eje, number>;
    for (const e of EJES) out[e] = Math.round((a[e] + (b[e] - a[e]) * t) * 100) / 100;
    return out;
  };

  let pesos: Record<Eje, number>, momento: string;
  if (progreso <= FRONTERA_MEDIO) {
    pesos = mezcla(pLejos, pMedio, progreso / FRONTERA_MEDIO);
    momento = "lejos → medio";
  } else if (progreso <= FRONTERA_CERCA) {
    pesos = mezcla(pMedio, pCerca,
      (progreso - FRONTERA_MEDIO) / (FRONTERA_CERCA - FRONTERA_MEDIO));
    momento = "medio → cerca";
  } else {
    pesos = pCerca;
    momento = "cerca";
  }

  return { pesos, momento, progreso: Math.round(progreso * 100) / 100, heredado };
}

/* ------------------------------------------------------------------ *
 * Brechas
 * ------------------------------------------------------------------ */

/**
 * Capacidad requerida por el objetivo, en la MISMA unidad en que se mide cada
 * eje. Es la mitad que faltaba: el perfil de evento da importancia, no nivel.
 *
 * Tres ejes salen solos del objetivo —durabilidad del tiempo de carrera,
 * velocidad del ritmo meta, resistencia a la fatiga del desacople admisible—.
 * Base sale del ancla de volumen escalada al perfil del atleta. Umbral, VO₂ y
 * economía se expresan como proporción del volumen base, porque el eje se mide
 * en minutos semanales y no en ritmo: son la parte de ingeniería y están
 * pendientes de firma.
 */
export function capacidadRequerida(
  eje: Eje,
  evento: Evento,
  perfil: PerfilAtleta,
  ritmoObjetivoSeg: number | null,
  tiempoObjetivoMin: number | null,
  desacopleBuena: number,
): number | null {
  const base = baseRequerida(evento, perfil);

  switch (eje) {
    case "base":
      return base;
    // Proporciones del volumen total. PENDIENTE DE FIRMA.
    case "umbral":
      return Math.round(base * 0.15);
    case "vo2":
      return Math.round(base * 0.04);
    case "economia":
      // P0-2 (firmado por el coach): la economia NO genera brecha propia. Con
      // confianza fija 0.40 < UMBRAL_OBSERVABILIDAD nunca podia ganar un hueco
      // de calidad, asi que la brecha "=1" era fantasma y el eje solo vivia por
      // mantenimiento (repetia Cuestas medias cada 8 dias). Ahora la economia
      // se cubre con los estimulos secundarios de strides/progresiones
      // (ver EJES_SECUNDARIOS en perfil.ts). Sin brecha calculable, no compite
      // por sesion dedicada; el mantenimiento embebido sigue como red de fondo.
      return null;
    case "durabilidad":
      // Va a correr ese tiempo: la tirada larga tiene que haber llegado ahí.
      return tiempoObjetivoMin;
    case "resistFatiga":
      // Por encima de este desacople el ritmo se cae en el último tercio.
      return desacopleBuena;
    case "velocidad":
      // Margen sobre el ritmo meta, en segundos por 400 m.
      if (!ritmoObjetivoSeg) return null;
      return Math.round((ritmoObjetivoSeg * 0.4) * (1 - MARGEN[evento].velocidad));
    default:
      return null;
  }
}

/**
 * Brecha normalizada entre 0 y 1.
 *
 * Los dos ejes donde MENOS es mejor —desacople y segundos en 400— invierten la
 * resta. Sin esa distinción, un atleta con 9 % de deriva contra un requisito
 * del 5 % daba negativo, se recortaba a cero y salía «cumplido» justo en su
 * peor eje.
 */
function brechaContra(eje: Eje, actual: number | null, requerida: number | null): number | null {
  if (actual === null || requerida === null || requerida === 0) return null;
  const menosEsMejor = eje === "resistFatiga" || eje === "velocidad";
  const bruta = menosEsMejor
    ? (actual - requerida) / requerida
    : (requerida - actual) / requerida;
  return Math.max(0, Math.min(1, Math.round(bruta * 100) / 100));
}

/**
 * Brecha de un eje frente al mejor registro propio.
 *
 * Para todos los ejes «más es mejor», salvo resistencia a la fatiga y el mejor
 * 400, donde menos es mejor. Ese detalle invierte el cociente y es fácil de
 * pasar por alto: sin él, un atleta que mejora su desacople saldría con brecha
 * creciente.
 */
function brechaEje(eje: Eje, actual: number | null, mejor: number | null): number | null {
  if (actual === null || mejor === null || mejor === 0) return null;
  const menosEsMejor = eje === "resistFatiga" || eje === "velocidad";
  const ratio = menosEsMejor ? mejor / actual : actual / mejor;
  return Math.max(0, Math.min(1, Math.round((1 - ratio) * 100) / 100));
}

/**
 * Evento del motor a partir del objetivo guardado.
 *
 * `planConfig` guarda `distanciaPreset` («5k», «10k», «21k», «42k», «custom»)
 * y, solo si es custom, `distanciaKm`. Leer `objetivo.distancia` —que no
 * existe— hacía que todos los atletas con carrera cayeran en MANTENER y
 * recibieran el ranking equivocado sin que nada avisara.
 */
export function eventoDeObjetivo(objetivo: any): string {
  if (!objetivo || objetivo.tipo !== "carrera") return "MANTENER";

  const preset = String(objetivo.distanciaPreset || "").toLowerCase();
  const directo: Record<string, string> = {
    "5k": "5K", "10k": "10K", "21k": "21K", "media": "21K",
    "42k": "42K", "maraton": "42K", "maratón": "42K",
  };
  if (directo[preset]) return directo[preset];

  // Custom: se asigna al evento más cercano por distancia, porque la fisiología
  // de un 12K se parece a la de un 10K aunque el número no coincida.
  const km = Number(objetivo.distanciaKm);
  if (!isFinite(km) || km <= 0) return "MANTENER";
  if (km < 7.5) return "5K";
  if (km < 15) return "10K";
  if (km < 32) return "21K";
  return "42K";
}

/**
 * Tabla de brechas del atleta: destino, estado y distancia por eje.
 * Lee lo que fase 0 ya midió; no descarga nada de Strava.
 */
export async function brechasDe(uid: string) {

  const desdeEsfuerzos = new Date(Date.now() - VENTANA_BUSQUEDA_DIAS_DEFAULT * DIA).toISOString().slice(0, 10);
  const [pSnap, mSnap, cfgSnap, planSnap, histSnap, stSnap, motorCfgSnap, actSnap, sesSnap] = await Promise.all([
    db.doc(`users/${uid}/perfil/current`).get(),
    db.collection(`users/${uid}/adaptationMemory`).get(),
    db.doc(`users/${uid}/planConfig/current`).get(),
    db.doc(`users/${uid}/plan/current`).get().catch(() => null),
    db.collection(`users/${uid}/perfil`).orderBy("at", "desc").limit(30).get()
      .catch(() => null),
    db.collection(`users/${uid}/state`)
      .where(FieldPath.documentId(), ">=", new Date(Date.now() - 21 * DIA).toISOString().slice(0, 10))
      .get().catch((e) => { console.error("state", e?.message); return null; }),
    db.doc("config/motorV3").get().catch(() => null),
    // Para estimar el tiempo objetivo por Riegel cuando no hay umbral (ver
    // tiempoObjetivo.ts): carreras libres y sesiones ejecutadas, misma
    // ventana que usa el estimador.
    db.collection(`users/${uid}/actividades`).where("fecha", ">=", desdeEsfuerzos).get().catch(() => null),
    db.collection(`users/${uid}/sessions`).where("fecha", ">=", desdeEsfuerzos).get().catch(() => null),
  ]);
  // Desacople sobrescribible desde config/motorV3; si no está, el defecto firmado.
  const motorCfg = (motorCfgSnap?.data() as any) || {};
  const desacopleBuena = motorCfg?.desacople?.buena ?? DESACOPLE.buena;

  if (!pSnap.exists) return { ok: false, motivo: "sin-perfil" };
  const perfil = pSnap.data() as any;
  const memoria: Record<string, any> = {};
  mSnap.forEach((d) => { memoria[d.id] = d.data(); });

  /* --- Destino --- */
  const cfg = (cfgSnap.data() as any) || {};
  const objetivo = cfg?.objetivo || {};
  const evento = eventoDeObjetivo(objetivo);
  const fechaCarrera: string | null = objetivo.fechaCarrera || null;

  const diasRestantes = fechaCarrera
    ? Math.max(0, Math.round((Date.parse(fechaCarrera + "T12:00:00Z") - Date.now()) / DIA))
    : null;
  // Inicio del ciclo: cuándo se fijó el objetivo, no cuándo se regeneró el plan.
  // `plan.inicioPlan` es la ventana del plan rodante y se reinicia cada vez que
  // el motor lo reescribe, así que daba ciclos de una semana y progresos del
  // 12 % a dos meses de la carrera.
  const plan = (planSnap?.data() as any) || {};
  const creadoEn = Number(cfg.creadoEn) || Number(objetivo.creadoEn) || null;
  const inicioMs = creadoEn
    || (plan.inicioPlan ? Date.parse(plan.inicioPlan + "T12:00:00Z") : null);
  const inicioISO = inicioMs ? new Date(inicioMs).toISOString().slice(0, 10) : null;

  const duracionCiclo = (inicioMs && fechaCarrera)
    ? Math.max(28, Math.round((Date.parse(fechaCarrera + "T12:00:00Z") - inicioMs) / DIA))
    : (diasRestantes !== null ? Math.max(diasRestantes, 112) : null);
  // Sin inicio real el progreso es una suposición: la consola debe decirlo.
  const cicloSupuesto = !(inicioMs && fechaCarrera);

  const target = targetProfile(evento, diasRestantes, duracionCiclo);

  /* --- Lo que el objetivo exige --- */
  // El tiempo meta es lo que convierte «media maratón» en exigencias concretas.
  // Sin él no hay capacidad requerida y el motor solo puede ordenar por peso.
  const metaSeg = Number(objetivo.tiempoMetaSeg)
    || Number(objetivo.tiempoObjetivoSeg) || 0;
  // `tiempoMetaSeg` no siempre viene en segundos: para una media, 105 son
  // minutos, y dividirlos entre 60 daba «0h02» como objetivo realista. Menos
  // de 1000 no puede ser segundos —serían 16 minutos de 21K—, así que la
  // magnitud es lo único fiable cuando el nombre del campo miente.
  const tiempoObjetivoMin: number | null =
    Number(objetivo.tiempoObjetivoMin)
    || (metaSeg ? (metaSeg < 1000 ? metaSeg : metaSeg / 60) : 0)
    || null;

  const KM: Record<string, number> = { "5K": 5, "10K": 10, "21K": 21.097, "32K": 32, "42K": 42.195 };
  const km = KM[evento] || Number(objetivo.distanciaKm) || null;

  // F-34 · si no hay tiempo meta, el motor propone uno desde el umbral actual.
  // Mucha gente no sabe qué pedirle a su primera media, y sin tiempo objetivo
  // tres de los siete ejes se quedan sin exigencia derivable.
  const umbralSeg = Number((planSnap?.data() as any)?.umbralSegPorKm) || null;
  // Cuánto más lento que el umbral se corre cada distancia.
  const FACTOR_RITMO: Record<string, number> = {
    "5K": 0.96, "10K": 1.00, "21K": 1.06, "32K": 1.10, "42K": 1.13,
  };
  // Sin tiempo meta: umbral medido primero; si no hay umbral, el mejor
  // esfuerzo a distancia estándar reciente (10K preferido) proyectado con
  // Riegel. Ver tiempoObjetivo.ts — nunca inventa un tiempo sin ninguna de
  // las dos fuentes.
  let tiempoPropuesto: number | null = null;
  let fuenteTiempoPropuesto: "umbral" | "riegel" | null = null;
  if (!tiempoObjetivoMin && km) {
    const esfuerzos: EsfuerzoResumen[] = [];
    actSnap?.forEach((d) => {
      const a = d.data() as any;
      if (a.fecha && a.distanciaM && a.movingTimeS) {
        esfuerzos.push({ fecha: a.fecha, distanciaM: a.distanciaM, movingTimeS: a.movingTimeS });
      }
    });
    sesSnap?.forEach((d) => {
      const s = d.data() as any;
      const e = s.ejecucion;
      if (e && e.fechaReal && e.distanciaM && e.movingTimeS) {
        esfuerzos.push({ fecha: e.fechaReal, distanciaM: e.distanciaM, movingTimeS: e.movingTimeS });
      }
    });
    const est = estimarTiempoObjetivo({
      distanciaObjetivoM: km * 1000,
      umbralSegPorKm: umbralSeg,
      factorRitmoUmbral: FACTOR_RITMO[evento] ?? 1.06,
      actividades: esfuerzos,
    });
    if (est) { tiempoPropuesto = est.tiempoMin; fuenteTiempoPropuesto = est.fuente; }
  }
  const tiempoUsado = tiempoObjetivoMin ?? tiempoPropuesto;

  const ritmoObjetivoSeg = (tiempoUsado && km)
    ? Math.round((tiempoUsado * 60) / km) : null;

  // El más reciente de la ventana, ordenado en memoria.
  const stDoc = stSnap && !stSnap.empty
    ? stSnap.docs.slice().sort((a, b) => (a.id < b.id ? 1 : -1))[0] : null;
  const ctlActual = stDoc ? (Number((stDoc.data() as any).ctl) || null) : null;
  const perfilAtleta: PerfilAtleta = perfilDe(
    ctlActual,
    Number(cfg?.aniosEntrenando) || null,
    Array.isArray(cfg?.disponibilidad?.diasEntreno) ? cfg.disponibilidad.diasEntreno.length : 4,
    Number(perfil.ejes?.base?.valor) || null,
  );

  /* --- Capacidad ACTUAL MODELADA --- */
  // El descuento se aplica a cada registro POR SEPARADO y gana el mejor
  // resultado. No es lo mismo que descontar el mejor histórico: así una marca
  // antigua compite con una reciente más modesta y pierde sola cuando el
  // tiempo ya se la ha comido.
  const actuales: Partial<Record<Eje, number>> = {};
  const mejores: Partial<Record<Eje, number>> = {};
  const evidencias: Partial<Record<Eje, number>> = {};

  histSnap?.forEach((d) => {
    const p = d.data() as any;
    if (!p?.ejes || !p.at) return;
    const dias = Math.max(0, (Date.now() - Number(p.at)) / DIA);

    for (const eje of EJES) {
      const v = p.ejes[eje]?.valor;
      if (typeof v !== "number") continue;
      if (dias > VENTANA_DIAS[eje]) continue;   // fuera de ventana, no cuenta

      evidencias[eje] = (evidencias[eje] || 0) + 1;
      const menosEsMejor = eje === "resistFatiga" || eje === "velocidad";

      // Descontar significa empeorar: en los ejes donde menos es mejor, el
      // valor descontado SUBE en vez de bajar.
      const factor = Math.pow(0.5, dias / VIDA_MEDIA_DIAS[eje]);
      const descontado = menosEsMejor ? v / Math.max(0.2, factor) : v * factor;

      const prevA = actuales[eje];
      if (prevA === undefined) actuales[eje] = descontado;
      else actuales[eje] = menosEsMejor
        ? Math.min(prevA, descontado) : Math.max(prevA, descontado);

      const prevM = mejores[eje];
      if (prevM === undefined) mejores[eje] = v;
      else mejores[eje] = menosEsMejor ? Math.min(prevM, v) : Math.max(prevM, v);
    }
  });

  /* --- Tabla --- */
  const filas = EJES.map((eje) => {
    const hoy = perfil.ejes?.[eje]?.valor ?? null;
    // La capacidad actual es el mejor registro descontado de la ventana. Si el
    // histórico aún no tiene nada, sirve la medición de hoy.
    const actual = actuales[eje] !== undefined
      ? Math.round((actuales[eje] as number) * 10) / 10 : hoy;
    const mejor = mejores[eje] ?? null;

    const requerida = capacidadRequerida(
      eje, evento as Evento, perfilAtleta, ritmoObjetivoSeg, tiempoUsado, desacopleBuena);
    const brecha = brechaContra(eje, actual, requerida);
    const mem = memoria[eje] || {};
    const decaimiento = typeof mem.decaimiento === "number" ? mem.decaimiento : 0;

    // El abandono amplifica la brecha en lugar de sumar un término: así los
    // pesos firmados no hay que repesarlos. Acotado en 1 por construcción.
    const base = brecha === null ? 0 : brecha;
    const brechaEfectiva = Math.round((base + (1 - base) * decaimiento) * 100) / 100;

    return {
      eje,
      peso: target.pesos[eje],
      actual,
      mejor,
      hoy,
      requerida,
      evidencias: evidencias[eje] || 0,
      unidad: perfil.ejes?.[eje]?.unidad || null,
      confianza: perfil.confianza?.[eje] ?? 0.5,
      brecha,
      decaimiento,
      brechaEfectiva,
      diasSinEstimulo: mem.diasDesdeUltimoEstimulo ?? null,
      abandonado: !!mem.abandonado,
      // Sin exigencia derivable no hay brecha: el peso del evento manda.
      sinReferencia: requerida === null,
    };
  }).sort((a, b) => b.peso - a.peso);

  return {
    ok: true,
    evento,
    fechaCarrera,
    diasRestantes,
    duracionCiclo,
    cicloSupuesto,
    inicioPlan: inicioISO,
    momento: target.momento,
    tiempoObjetivoMin: tiempoUsado,
    tiempoPropuesto,
    fuenteTiempoPropuesto,
    ritmoObjetivoSeg,
    perfilAtleta,
    sinTiempoObjetivo: !tiempoUsado,
    ctl: ctlActual,

    // Qué se leyó de verdad de cada fuente. No es depuración temporal: es lo
    // que permite distinguir «el dato no existe» de «lo estoy leyendo mal»
    // sin tener que desplegar otra vez para averiguarlo.
    _fuentes: {
      state: {
        encontrado: !!stDoc,
        docId: stDoc ? stDoc.id : null,
        campos: stDoc ? Object.keys(stDoc.data() as any).slice(0, 15) : [],
        ctl: ctlActual,
      },
      objetivo: {
        campos: Object.keys(objetivo || {}),
        tipo: objetivo?.tipo ?? null,
        distanciaPreset: objetivo?.distanciaPreset ?? null,
        creadoEn: creadoEn,
        fechaCarrera,
      },
      planConfig: { campos: Object.keys(cfg || {}) },
      disponibilidad: cfg?.disponibilidad ?? null,
      historicoPerfiles: histSnap?.size ?? 0,
      memoria: mSnap.size,
    },
    progreso: target.progreso,
    heredado: target.heredado,
    medidoAt: perfil.at || null,
    filas,
  };
}

/** Capa de autorización. Toda la lógica vive en `brechasDe`. */
export const brechasAtleta = onCall({ timeoutSeconds: 120 }, async (req) => {
  await assertAdmin(req.auth?.uid);
  const uid = String(req.data?.uid || "");
  if (!uid) throw new HttpsError("invalid-argument", "Falta uid");
  return brechasDe(uid);
});
