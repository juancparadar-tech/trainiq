/**
 * FASE 2 — PRIORITY ENGINE Y SOLUCIONADOR, EN SOMBRA
 * ---------------------------------------------------------------------------
 * Ordena los siete ejes, decide la dosis de los dos primeros y elige las
 * sesiones. Escribe su decisión en un registro y NO toca el plan del atleta:
 * la conmutación es fase 3 y solo llega cuando la comparación lo justifique.
 *
 * Todo el razonamiento se guarda —qué ganó, qué perdió y por qué, qué techo
 * bloqueó qué— porque sin eso el modo sombra no sirve para nada: el entrenador
 * tiene que poder discutir con el motor, no solo ver su resultado.
 *
 * Ubicación: functions/src/motorV3.ts
 */

import { onCall, HttpsError } from "firebase-functions/v2/https";
import { FieldPath } from "firebase-admin/firestore";
import { db } from "./lib/firestore";
import { assertAdmin } from "./lib/adminGate";
import { RITMO_ZONA } from "./lib/ritmoZona";
import { hoyLocal, lunesLocal } from "./lib/fechaLocal";
import { assertBeta } from "./betaGate";
import { Eje } from "./perfil";
import { CarreraPrep } from "./objetivo";
import { sesgoInfraestimacionDe } from "./incertidumbre";
import { estrategiaPrescripcion, anchoPaceSegKm } from "./prescripcion";
import { brechasDe } from "./perfilEvento";
import { explicarEnfoque } from "./miEnfoque";
import { calcularLTHR, zonasDesdeLTHR } from "./lthr";
import { zonasDesdeFCmax } from "./planner";
import { elegirSesion, explicar, firmaEstructura, Contexto, duracion, Paso } from "./catalogo";
import { distribuir, SesionColocable, Dia } from "./scheduler";
import {
  requisitoDe,
  UMBRAL_OBSERVABILIDAD,
  K_PROGRESION, PESOS_PRIORIDAD, PISO_CONFIANZA, ACR_MAX, SEMILLA,
  FRECUENCIA_MAX_DIAS, ALCANZABILIDAD, RECALIBRAR, ALTA_BRECHA,
  VIDA_MEDIA_DIAS, TAPER, ESTABILIDAD, factorTaper, factorEnVentana,
} from "./motorConfig";

const DIA = 86400000;

/* ------------------------------------------------------------------ *
 * Ranking
 * ------------------------------------------------------------------ */

export interface FilaRanking {
  eje: Eje;
  prioridad: number;
  brecha: number;
  brechaEfectiva: number;
  peso: number;
  entrenabilidad: number;
  ventana: number;
  confianza: number;
  porque: string;
}

/**
 * Ventana temporal: cuánto margen queda para que el eje adapte.
 *
 * Usa el exponente de progresión firmado. Un eje con k alto —durabilidad,
 * resistencia a la fatiga— tolera ir por detrás hasta tarde; uno con k bajo
 * —velocidad— tiene que estar hecho pronto o ya no llega.
 */
export function ventanaDe(eje: Eje, diasRestantes: number | null, cicloDias: number | null): number {
  if (diasRestantes === null || !cicloDias) return 1;
  const restanteRel = Math.max(0, Math.min(1, diasRestantes / cicloDias));
  // Con k > 1 el eje conserva valor hasta el final; con k < 1 lo pierde antes.
  return Math.round(Math.pow(restanteRel, 1 / K_PROGRESION[eje]) * 100) / 100;
}

/**
 * Ordena los ejes. Suma ponderada de lo que aporta valor, multiplicada por lo
 * que limita la viabilidad — nunca un producto puro, para que un eje mal
 * medido quede amortiguado y no anulado.
 */
export function rankear(
  filas: {
    eje: Eje; brechaEfectiva: number; brecha: number; peso: number;
    confianza: number; entrenabilidad?: number; diasSinEstimulo: number | null;
  }[],
  diasRestantes: number | null,
  cicloDias: number | null,
): FilaRanking[] {
  const out = filas.map((f) => {
    const entrenabilidad = f.entrenabilidad ?? 0.7;
    const ventana = ventanaDe(f.eje, diasRestantes, cicloDias);

    const valor = PESOS_PRIORIDAD.brecha * f.brechaEfectiva
      + PESOS_PRIORIDAD.evento * f.peso
      + PESOS_PRIORIDAD.entrenabilidad * entrenabilidad;

    const prioridad = valor * ventana * Math.max(f.confianza, PISO_CONFIANZA);

    // Por qué está donde está: la razón dominante, no todas.
    let porque: string;
    if (f.diasSinEstimulo !== null && f.diasSinEstimulo > FRECUENCIA_MAX_DIAS[f.eje] * 2) {
      porque = `abandonado hace ${f.diasSinEstimulo} días`;
    } else if (f.brecha >= 0.4) {
      porque = "es la brecha más grande";
    } else if (f.peso >= 0.75) {
      porque = "pesa mucho para esta prueba";
    } else if (ventana < 0.3) {
      porque = "ya no queda tiempo para que adapte";
    } else if (f.confianza <= PISO_CONFIANZA) {
      porque = "apenas se mide, así que compite amortiguado";
    } else {
      porque = "está cubierto";
    }

    return {
      eje: f.eje,
      prioridad: Math.round(prioridad * 1000) / 1000,
      brecha: f.brecha,
      brechaEfectiva: f.brechaEfectiva,
      peso: f.peso,
      entrenabilidad,
      ventana,
      confianza: f.confianza,
      porque,
    };
  });

  return out.sort((a, b) => b.prioridad - a.prioridad);
}

/* ------------------------------------------------------------------ *
 * Solucionador de restricciones
 * ------------------------------------------------------------------ */

export interface Techo {
  nombre: string;
  valor: number;
  bloquea: boolean;
}

/**
 * Dosis permitida: el mínimo de varios techos independientes.
 *
 * El `max` con la semilla no es cosmético. Si la crónica de un eje es cero
 * —el atleta nunca hizo VO₂—, cualquier múltiplo de cero sigue siendo cero y
 * el eje no podría arrancar nunca.
 */
export function dosisPermitida(
  eje: Eje,
  cronica: number,
  ctx: { readiness: number; capacidadDemostrada: number | null; diasDisponibles: number; enTaper: boolean; diaTaper?: number; esFondo?: boolean },
): { dosis: number; techos: Techo[]; limitante: string } {
  const techos: Techo[] = [];

  const rampa = Math.max(SEMILLA[eje], cronica * ACR_MAX[eje]);
  techos.push({ nombre: "rampa", valor: rampa, bloquea: false });

  // Readiness: por debajo de −10 se recorta, por debajo de −25 se recorta mucho.
  const factorRead = ctx.readiness >= -10 ? 1
    : ctx.readiness >= -25 ? 0.75 : 0.45;
  techos.push({ nombre: "readiness", valor: rampa * factorRead, bloquea: factorRead < 1 });

  if (ctx.capacidadDemostrada !== null) {
    techos.push({
      nombre: "capacidad demostrada",
      valor: ctx.capacidadDemostrada * 1.2,
      bloquea: false,
    });
  }

  // Con pocos días a la semana no cabe cualquier dosis, por mucho que el
  // atleta esté fresco. No se aplica al fondo: ese techo recortaba la tirada
  // larga a 29′, por debajo del mínimo de cualquier plantilla de durabilidad,
  // y el hueco acababa en manos de la base — un rodaje en vez de la tirada,
  // todas las semanas. Precisamente con pocos días el fondo es lo que no se
  // puede tocar.
  const porDias = (ctx.esFondo || ctx.diasDisponibles >= 5) ? Infinity
    : ctx.diasDisponibles === 4 ? rampa * 0.85 : rampa * 0.65;
  if (isFinite(porDias)) {
    techos.push({ nombre: "días disponibles", valor: porDias, bloquea: porDias < rampa });
  }

  if (ctx.enTaper) {
    // factorTaper() -- ÚNICA fuente de la curva de taper (motorConfig.ts),
    // que ahora también usa escribirPlanV3 para las semanas futuras.
    const pct = factorTaper(ctx.diaTaper ?? TAPER.dias);
    techos.push({ nombre: "taper", valor: rampa * pct, bloquea: true });
  }

  const min = techos.reduce((a, t) => (t.valor < a.valor ? t : a), techos[0]);
  return {
    dosis: Math.round(min.valor),
    techos,
    limitante: min.nombre,
  };
}

/* ------------------------------------------------------------------ *
 * Decisión semanal
 * ------------------------------------------------------------------ */

/**
 * Qué prescribiría el motor v3 esta semana. NO escribe en el plan.
 *
 * Se guarda en `users/{uid}/sombra/{semana}` para poder comparar más tarde
 * contra lo que hizo el motor actual y contra el criterio del entrenador.
 */
export async function calcularSombra(uid: string): Promise<any> {

  // Las brechas ya las calcula fase 1: aquí no se recalcula nada.
  const b: any = await brechasDe(uid);
  if (!b?.ok) return { ok: false, motivo: b?.motivo || "sin-brechas" };

  const [memSnap, estSnap, cfgSnap, sesSnap] = await Promise.all([
    db.collection(`users/${uid}/adaptationMemory`).get(),
    db.collection(`users/${uid}/state`)
      .where(FieldPath.documentId(), ">=", new Date(Date.now() - 21 * DIA).toISOString().slice(0, 10))
      .get().catch(() => null),
    db.doc(`users/${uid}/planConfig/current`).get(),
    db.collection(`users/${uid}/sessions`)
      .where("fecha", ">=", new Date(Date.now() - 21 * DIA).toISOString().slice(0, 10))
      .get().catch(() => null),
  ]);

  const memoria: Record<string, any> = {};
  memSnap.forEach((d) => { memoria[d.id] = d.data(); });

  const estado = (!estSnap || estSnap.empty) ? {}
    : (estSnap.docs.slice().sort((a, b) => (a.id < b.id ? 1 : -1))[0].data() as any);
  const readiness = typeof estado.tsb === "number" ? estado.tsb : 0;
  const diasDisponibles = Array.isArray((cfgSnap.data() as any)?.disponibilidad?.diasEntreno)
    ? (cfgSnap.data() as any).disponibilidad.diasEntreno.length : 4;

  // Lo hecho en las últimas tres semanas, para la variedad.
  const recientes: string[] = [];
  const estructuras: string[] = [];
  sesSnap?.docs
    .sort((x, y) => (x.id < y.id ? 1 : -1))
    .forEach((d) => {
      const s = d.data() as any;
      if (s.plantillaId) recientes.push(s.plantillaId);
      if (s.firmaEstructura) estructuras.push(s.firmaEstructura);
    });

  const enTaper = b.momento === "taper";
  // Descarga de mesociclo (cada 4 semanas), anclada a la fecha de carrera --
  // ver numeroSemanaCiclo(). Sin esto, la semana que el atleta vive HOY nunca
  // pasaba por ninguna reducción de mesociclo: solo las semanas FUTURAS
  // proyectadas por proyectarDe()/escribirPlanV3 aplicaban la baja de dosis, y
  // para cuando esa semana futura se volvía "hoy", el motor ya había vuelto a
  // correr (calcularSombra corre en cada sync de Strava) y la recalculaba por
  // esta función, que no sabía nada de descarga. No se aplica si ya hay
  // taper: dosisPermitida() ya reduce por taper con su propia curva, y las
  // dos reducciones no deben sumarse.
  const esDescargaHoy = !enTaper &&
    numeroSemanaCiclo(b.diasRestantes, b.duracionCiclo, 0) % 4 === 0;
  const minSesionTope = Number((cfgSnap.data() as any)?.disponibilidad?.minPorSesion) || 90;

  // Disponibilidad real del atleta. Vive en planConfig.disponibilidad, no en
  // la raíz: leerlo del sitio equivocado hacía caer siempre en el valor por
  // defecto y el scheduler repartía sobre días que el atleta no entrena.
  const cfgD = (cfgSnap.data() as any) || {};
  const dispCfg = cfgD.disponibilidad || {};

  /** Los días llegan como nombre ('lun', 'lunes', 'mon'…) o como índice. */
  const aIndice = (v: any): number | null => {
    if (typeof v === "number" && v >= 0 && v <= 6) return v;
    const t = String(v).trim().toLowerCase();
    if (/^[0-6]$/.test(t)) return Number(t);
    const dos: Record<string, number> = {
      mo: 0, lu: 0, tu: 1, ma: 1, we: 2, mi: 2, th: 3, ju: 3,
      fr: 4, vi: 4, sa: 5, su: 6, do: 6,
    };
    const tres: Record<string, number> = {
      lun: 0, mon: 0, mar: 1, tue: 1, mie: 2, "mié": 2, wed: 2,
      jue: 3, thu: 3, vie: 4, fri: 4, sab: 5, "sáb": 5, sat: 5, dom: 6, sun: 6,
    };
    // Tres letras primero: "sab" y "sat" son sábado, pero "sa" también, y
    // "su"/"sun" es domingo. El orden evita que "sa" se coma "sat".
    if (tres[t.slice(0, 3)] !== undefined) return tres[t.slice(0, 3)];
    if (dos[t.slice(0, 2)] !== undefined) return dos[t.slice(0, 2)];
    return null;
  };

  /**
   * Días de entreno. Se aceptan todas las formas en que puede venir el campo
   * —lista, mapa, o nada— y, si ninguna funciona, se DEDUCEN del plan actual:
   * las sesiones que el atleta ya tiene programadas caen justo en los días que
   * eligió, así que son la fuente más fiable que existe.
   */
  const disp = new Set<number>();
  let origenDias = "configuración";

  const crudo = dispCfg.diasEntreno ?? dispCfg.dias ?? cfgD.diasEntreno ?? null;
  if (Array.isArray(crudo)) {
    crudo.forEach((v: any) => { const i = aIndice(v); if (i !== null) disp.add(i); });
  } else if (crudo && typeof crudo === "object") {
    // Mapa { lun: true, mar: false, … }
    Object.keys(crudo).forEach((k) => {
      if (!crudo[k]) return;
      const i = aIndice(k);
      if (i !== null) disp.add(i);
    });
  }

  if (disp.size === 0) {
    // Deducidos del plan: qué días de la semana tienen sesión prescrita.
    const cuenta = new Array(7).fill(0);
    let masLarga = { dia: -1, min: 0 };
    sesSnap?.forEach((d) => {
      const s = d.data() as any;
      if (!s.fecha || s?.prescripcion?.familia === "descanso") return;
      // getUTCDay: 0 = domingo. Se convierte a 0 = lunes.
      const js = new Date(s.fecha + "T12:00:00Z").getUTCDay();
      const idx = (js + 6) % 7;
      cuenta[idx]++;
      const min = Number(s?.prescripcion?.duracionMin) || 0;
      if (min > masLarga.min) masLarga = { dia: idx, min };
    });
    if (cuenta.some((c) => c > 0)) {
      cuenta.forEach((c, i) => { if (c > 0) disp.add(i); });
      origenDias = "deducidos del plan";
      if (masLarga.dia >= 0) dispCfg.diaLargo = dispCfg.diaLargo ?? masLarga.dia;
    }
  }

  if (disp.size === 0) origenDias = "por defecto";

  const minSesion = Number(dispCfg.minPorSesion) || 0;
  const porDefecto = disp.size === 0;

  // El día largo no lo limita la agenda sino el motor: es el único en el que
  // el atleta ya ha aceptado que la sesión dure lo que tenga que durar. Sin
  // esto, un tope de 45' entre semana también recortaba la tirada larga y el
  // scheduler dejaba fuera cualquier sesión que pasara de ese límite.
  const SIN_LIMITE = 600;
  let diaLargo = aIndice(dispCfg.diaLargo);
  if (diaLargo === null) {
    // Sin día largo declarado, el fin de semana disponible más tardío.
    for (const i of [6, 5, 0, 1, 2, 3, 4]) {
      if (porDefecto ? i <= 5 : disp.has(i)) { diaLargo = i; break; }
    }
  }

  const diasSemana: Dia[] = Array.from({ length: 7 }, (_, i) => ({
    indice: i,
    disponible: porDefecto ? i <= 5 : disp.has(i),
    minutosDisponibles: i === diaLargo
      ? SIN_LIMITE
      : (minSesion || (i >= 5 ? 150 : 90)),
  }));



  /* --- 1. Ranking --- */
  const ranking = rankear(
    b.filas.map((f: any) => ({
      eje: f.eje,
      brecha: f.brecha ?? 0,
      brechaEfectiva: f.brechaEfectiva ?? 0,
      peso: f.peso,
      confianza: f.confianza,
      entrenabilidad: memoria[f.eje]?.entrenabilidad,
      diasSinEstimulo: f.diasSinEstimulo,
    })),
    b.diasRestantes,
    b.duracionCiclo,
  );

  /* --- 2. ¿Hay que medir antes de cargar? --- */
  // Con poca confianza y brecha grande, un entrenador no carga: mide. Se
  // permite una sola sesión de evidencia por semana; un plan entero de tests
  // no es un plan.
  const aCiegas = ranking.filter((r) =>
    r.confianza <= RECALIBRAR.confianzaMax && r.brechaEfectiva >= RECALIBRAR.brechaMin);
  const recalibrar = aCiegas.length && !enTaper ? aCiegas[0].eje : null;

  /* --- 3. Los dos ejes de la semana --- */
  const primario = ranking[0];
  const secundario = ranking[1];

  // El tope real de un día normal: el menor de los disponibles que no sea el
  // largo. Usar el valor genérico hacía que se construyeran sesiones de 51'
  // para días de 45' y luego no cupieran en ninguno.
  const normales = diasSemana.filter((d) => d.disponible && d.minutosDisponibles < 300);
  const topeNormal = normales.length
    ? Math.min(...normales.map((d) => d.minutosDisponibles))
    : minSesionTope;
  const topeLargo = Math.max(minSesionTope, 240);

  const decidir = (
    fila: FilaRanking, esPrimario: boolean, divisor = 1, hueco = "calidad",
    modo: "entrenar" | "observar" = "entrenar",
  ) => {
    const mem = memoria[fila.eje] || {};
    const cronica = Number(mem.dosisRodante) || 0;
    const permitido = dosisPermitida(fila.eje, cronica, {
      readiness,
      capacidadDemostrada: null,
      diasDisponibles,
      esFondo: hueco === "fondo",
      enTaper,
      diaTaper: b.diasRestantes ?? undefined,
    });

    // El fondo usa toda la dosis del eje; los rodajes se reparten el volumen
    // de base entre ellos; una calidad secundaria se queda en el 30 %.
    const bruto = hueco === "fondo" ? permitido.dosis
      : hueco === "facil" ? permitido.dosis / divisor
      : esPrimario ? permitido.dosis : permitido.dosis * 0.3;
    // Misma reducción que aplican las semanas futuras (ver el loop de
    // proy.semanas en escribirPlanV3): el fondo baja más fuerte (recuperación
    // de verdad), calidad y fácil bajan menos (conservan la intensidad).
    const factorDescarga = esDescargaHoy ? (hueco === "fondo" ? 0.55 : 0.70) : 1;
    const dosis = Math.max(1, Math.round(bruto * factorDescarga));

    const ctx: Contexto = {
      progreso: b.progreso ?? 0,
      enTaper,
      readiness,
      recientes,
      estructurasRecientes: estructuras,
      evento: b.evento,
      perfil: b.perfilAtleta,
      // El eje principal puede caer en el día largo; el secundario tiene que
      // caber en un día normal. Prescribir por encima de eso produce planes
      // que el atleta no puede cumplir.
      maxMinSesion: hueco === "fondo" ? topeLargo : topeNormal,
    };

    const eleccion = elegirSesion(fila.eje, dosis, ctx, modo);
    if (!eleccion) {
      return {
        eje: fila.eje, dosis, sesion: null,
        motivo: `no hay ninguna sesión que exprese ${dosis}′ de este eje`,
        techos: permitido.techos, limitante: permitido.limitante,
      };
    }

    return {
      eje: fila.eje,
      dosis,
      rpe: eleccion.plantilla.coste,
      sesion: {
        id: eleccion.plantilla.id,
        nombre: eleccion.plantilla.nombre,
        pasos: eleccion.pasos,
        minTotales: eleccion.minTotales,
        firma: firmaEstructura(eleccion.pasos),
      },
      motivo: eleccion.motivo,
      descartadas: eleccion.descartadas,
      techos: permitido.techos,
      limitante: permitido.limitante,
      explicacion: explicar(fila.eje, eleccion, {
        diasSinEstimulo: mem.diasDesdeUltimoEstimulo ?? null,
        brecha: fila.brechaEfectiva,
        diasRestantes: b.diasRestantes,
        enTaper,
        readiness,
      }),
    };
  };

  /**
   * La semana se construye por HUECOS, uno por día disponible — no por ejes.
   *
   * El error de raíz era generar una sesión por eje: con el límite firmado de
   * dos ejes, un atleta con cuatro días recibía dos entrenos. Pero los ejes no
   * son sesiones: son la intención que se reparte entre los huecos. Dos ejes
   * pueden ocupar cuatro sesiones —base en dos rodajes, umbral en una calidad
   * y durabilidad en el fondo— sin romper nada de lo firmado.
   */
  const nDias = disp.size > 0 ? disp.size : 6;

  type Hueco = "calidad" | "facil" | "fondo";
  const PLANTILLA: Record<number, Hueco[]> = {
    // Toda semana tiene las tres cosas en cuanto hay tres días: una sesión de
    // calidad, un rodaje que recupera y el fondo. Con dos días se sacrifica el
    // fácil, no la calidad ni el fondo.
    1: ["fondo"],
    2: ["calidad", "fondo"],
    3: ["calidad", "facil", "fondo"],
    4: ["calidad", "facil", "calidad", "fondo"],
    5: ["calidad", "facil", "calidad", "facil", "fondo"],
    6: ["calidad", "facil", "calidad", "facil", "facil", "fondo"],
    7: ["calidad", "facil", "calidad", "facil", "calidad", "facil", "fondo"],
  };
  const huecos: Hueco[] = PLANTILLA[Math.max(1, Math.min(7, nDias))];

  // Qué eje sirve para qué tipo de hueco.
  //
  // La resistencia a la fatiga sale de los ejes de calidad: sus plantillas son
  // tiradas largas con bloques, así que ganar un hueco de entre semana la
  // convertía en una segunda tirada larga y la semana se quedaba sin calidad
  // de verdad. Su sitio es el fondo.
  const EJES_CALIDAD: Eje[] = ["umbral", "vo2", "velocidad", "economia"];
  const EJES_FONDO: Eje[] = ["durabilidad", "resistFatiga", "base"];

  const porPrioridad = ranking.map((r) => r.eje);
  const mejorDe = (lista: Eje[], excluir: Set<Eje>): FilaRanking | null => {
    for (const eje of porPrioridad) {
      if (!lista.includes(eje) || excluir.has(eje)) continue;
      return ranking.find((r) => r.eje === eje)!;
    }
    return null;
  };

  // Prioridad de observación: no «qué necesita mejorar» sino «qué no sabemos
  // dónde está». Una sola por semana; un plan entero de tests no es un plan.
  //
  // Se excluye la economía aunque su confianza sea la más baja de todas: no es
  // observable con los datos que tenemos —haría falta cadencia, potencia o
  // dinámica de zancada—, así que prescribir una sesión para medirla no mide
  // nada. Y como su confianza nunca sube, ganaba el hueco TODAS las semanas y
  // la app etiquetaba unas cuestas normales como test de calibración.
  const NO_OBSERVABLES = new Set<Eje>(["economia"]);
  const aObservar = ranking
    .filter((r) => !NO_OBSERVABLES.has(r.eje))
    .filter((r) => r.confianza < UMBRAL_OBSERVABILIDAD && r.peso >= 0.3)
    .map((r) => ({ r, valor: (1 - r.confianza) * r.peso * r.ventana }))
    .sort((a, b) => b.valor - a.valor)[0]?.r || null;
  let observacionHecha = enTaper;   // en taper no se mide, se compite

  const decisiones: any[] = [];
  const yaCalidad = new Set<Eje>();
  // Cuántas sesiones de base van a repartirse el volumen del eje.
  const nFaciles = huecos.filter((h) => h === "facil").length;

  for (const tipo of huecos) {
    // Candidatos para este hueco, en orden de prioridad. Se prueban uno a uno
    // hasta que alguno produzca sesión: que la resistencia a la fatiga no
    // tenga plantilla al 11 % del ciclo no puede dejar el domingo vacío.
    const lista = tipo === "calidad" ? EJES_CALIDAD
      : tipo === "fondo" ? EJES_FONDO
      : (["base", "economia"] as Eje[]);

    // El fondo no negocia: durabilidad y resistencia a la fatiga se prueban
    // siempre y en ese orden. La base solo entra si ninguna de las dos produce
    // sesión, y entonces es un fallo que conviene ver en el registro.
    const candidatos = (tipo === "fondo"
      ? (["durabilidad", "resistFatiga", "base"] as Eje[])
          .map((e) => ranking.find((r) => r.eje === e))
          .filter((r): r is FilaRanking => !!r)
      : porPrioridad
      .filter((e) => lista.includes(e))
      .filter((e) => !(tipo === "calidad" && yaCalidad.has(e)))
      .map((e) => ranking.find((r) => r.eje === e)!)
      // El filtro de observabilidad solo vale para los huecos de CALIDAD: ahí
      // un eje mal medido no debe dirigir el entrenamiento. En el fondo es al
      // revés — durabilidad y resistencia a la fatiga suelen tener confianza
      // baja porque se miden con tiradas largas que el atleta aún no ha hecho,
      // y filtrarlas dejaba el domingo en manos de la base: un rodaje en vez
      // de la tirada larga, todas las semanas y sin crecer.
      .filter((r) => tipo !== "calidad" || r.confianza >= UMBRAL_OBSERVABILIDAD));

    // Respaldo: la base siempre puede llenar un día.
    const base = ranking.find((r) => r.eje === "base");
    if (base && tipo !== "fondo" && !candidatos.some((c) => c.eje === "base")) candidatos.push(base);

    const divisor = tipo === "facil" ? Math.max(1, nFaciles) : 1;
    let colocado: any = null;
    const intentos: any[] = [];

    // El primer hueco de calidad se dedica a medir cuando hay un eje a ciegas
    // que pesa para la prueba.
    if (tipo === "calidad" && !observacionHecha && aObservar) {
      const d = decidir(aObservar, true, 1, tipo, "observar");
      if (d.sesion) {
        observacionHecha = true;
        yaCalidad.add(aObservar.eje);
        decisiones.push({
          ...d, hueco: tipo, observacion: true,
          motivo: `no sabemos dónde está su ${aObservar.eje} (confianza ${aObservar.confianza.toFixed(2)}): esta sesión lo mide`,
        });
        continue;
      }
    }

    for (const fila of candidatos) {
      const d = decidir(fila, tipo !== "facil", divisor, tipo);
      if (d.sesion) { colocado = d; if (tipo === "calidad") yaCalidad.add(fila.eje); break; }
      intentos.push({ ...d, hueco: tipo, descartado: true });
    }

    if (colocado) decisiones.push({ ...colocado, hueco: tipo });
    // Solo se muestra el primer intento fallido: la lista completa sería ruido.
    else if (intentos.length) decisiones.push(intentos[0]);

    /**
     * El fondo SIEMPRE existe.
     *
     * Es la sesión que construye la base de cualquier corredor, y no depende
     * de qué eje gane el ranking esa semana: puede ser plana, con bloques a
     * umbral, progresiva o en pirámide, pero tiene que estar. Si el hueco de
     * fondo acabó con una sesión que no es una tirada larga —porque la base
     * ganó y su plantilla es un rodaje—, se sustituye por la tirada con la
     * misma dosis.
     */
    if (tipo === "fondo") {
      const ult = decisiones[decisiones.length - 1];
      const esLarga = ult?.sesion && FAMILIA_POR_SESION[ult.sesion.id] === "largo";
      if (!esLarga) {
        const dur = ranking.find((r) => r.eje === "durabilidad");
        const dosisFondo = Math.max(60, ult?.dosis || 60);
        const forzada = elegirSesion("durabilidad", dosisFondo, {
          progreso: b.progreso ?? 0, enTaper, readiness,
          recientes, estructurasRecientes: estructuras, evento: b.evento,
          maxMinSesion: topeLargo,
        });
        if (forzada) {
          if (ult) decisiones.pop();
          decisiones.push({
            eje: "durabilidad" as Eje,
            dosis: dosisFondo,
            hueco: "fondo",
            rpe: forzada.plantilla.coste,
            sesion: {
              id: forzada.plantilla.id, nombre: forzada.plantilla.nombre,
              pasos: forzada.pasos, minTotales: forzada.minTotales,
              firma: firmaEstructura(forzada.pasos),
            },
            motivo: "el fondo de la semana no se salta: construye la base de todo lo demás",
            techos: ult?.techos || [],
            limitante: ult?.limitante || "rampa",
            explicacion: explicar("durabilidad", forzada, {
              diasSinEstimulo: memoria.durabilidad?.diasDesdeUltimoEstimulo ?? null,
              brecha: dur?.brechaEfectiva ?? 0,
              diasRestantes: b.diasRestantes,
              enTaper, readiness,
            }),
          });
        }
      }
    }
  }

  // Los intentos fallidos van al final: primero lo que sí se prescribe.
  decisiones.sort((a, b) => (a.descartado ? 1 : 0) - (b.descartado ? 1 : 0));

  /* --- 4. Mantenimiento de los ejes que se quedan fuera --- */
  // Con dos ejes activos los otros cinco no reciben nada, y con vidas medias
  // de dos a tres semanas eso los destruye. El mantenimiento se embebe en
  // sesiones que ya existen, así que no gasta presupuesto de tiempo.
  const activos = new Set(decisiones.filter((d) => d.sesion).map((d) => d.eje));
  const mantener = ranking
    .filter((r) => !activos.has(r.eje))
    .map((r) => {
      const mem = memoria[r.eje] || {};
      const dias = mem.diasDesdeUltimoEstimulo;
      const toca = dias === null || dias === undefined || dias >= FRECUENCIA_MAX_DIAS[r.eje];
      return toca ? {
        eje: r.eje,
        dias: dias ?? null,
        dosis: Math.round((Number(mem.dosisRodante) || SEMILLA[r.eje]) * 0.25 * 10) / 10,
        porque: dias === null
          ? "nunca se ha trabajado"
          : `${dias} días sin estímulo, el máximo son ${FRECUENCIA_MAX_DIAS[r.eje]}`,
      } : null;
    })
    .filter(Boolean);

  /* --- 5. Alcanzabilidad --- */
  const margenes = b.filas
    .filter((f: any) => f.brecha !== null && f.brecha > 0 && b.diasRestantes)
    .map((f: any) => {
      const semanas = (b.diasRestantes || 0) / 7;
      // Ganancia posible: lo que deja subir el techo de rampa, semana a semana.
      const posible = Math.pow(ACR_MAX[f.eje as Eje], semanas) - 1;
      const necesaria = f.brecha / Math.max(0.05, 1 - f.brecha);
      return { eje: f.eje, margen: Math.round((posible / necesaria) * 100) / 100 };
    });

  const peor = margenes.length
    ? margenes.reduce((a: any, m: any) => (m.margen < a.margen ? m : a))
    : null;
  const veredicto = !peor ? "sin datos"
    : peor.margen >= ALCANZABILIDAD.alcanzable ? "alcanzable"
    : peor.margen >= ALCANZABILIDAD.marginal ? "marginal" : "no alcanzable";

  /* --- 6. Repartir la semana --- */
  // Las plantillas específicas del evento van al final: R-8 dice que con dos
  // sesiones clave, la segunda es la específica.
  const ESPECIFICAS = new Set(["ritmo-objetivo", "larga-con-ritmo", "larga-final-fuerte"]);

  const colocables: SesionColocable[] = [];
  decisiones.forEach((d, i) => {
    if (!d.sesion) return;
    colocables.push({
      id: d.sesion.id,
      eje: d.eje,
      nombre: d.sesion.nombre,
      pasos: d.sesion.pasos,
      minTotales: d.sesion.minTotales,
      // El RPE de la sesión es el coste de recuperación de su plantilla.
      rpe: (d as any).rpe ?? 6,
      clave: d.hueco === "calidad" && i === 0,
      fondo: d.hueco === "fondo",
      especifica: ESPECIFICAS.has(d.sesion.id),
    });
  });

  // El mantenimiento no ocupa día propio: se monta dentro de una sesión que
  // ya existe, así que no gasta presupuesto de tiempo.
  mantener.forEach((m: any) => {
    colocables.push({
      id: "mant-" + m.eje, eje: m.eje, nombre: "Mantener " + m.eje,
      pasos: [], minTotales: Math.max(1, Math.round(m.dosis)),
      rpe: 2, clave: false, especifica: false, embebida: true,
    });
  });

  const semanaPlan = distribuir(colocables, diasSemana);

  /* --- Tiempo objetivo alcanzable --- */
  // Se busca el mejor tiempo cuyas exigencias caben en el margen que queda.
  // Bisección sobre el ritmo: 40 pasos bastan para afinar al segundo y evita
  // recalcular las brechas, que es lo caro.
  let tiempoSugerido: number | null = null;
  if (b.tiempoObjetivoMin && b.diasRestantes) {
    const semanas = b.diasRestantes / 7;
    // Cuánto puede crecer cada eje en el tiempo que queda, según su techo.
    const posible: Record<string, number> = {};
    for (const f of b.filas) {
      posible[f.eje] = Math.pow(ACR_MAX[f.eje as Eje], semanas) - 1;
    }
    // El eje que menos margen tiene marca el límite; su brecha admisible es la
    // que se puede cerrar. La exigencia crece de forma casi lineal con el
    // ritmo, así que se escala el tiempo por ese factor.
    const criticos = b.filas
      .filter((f: any) => f.brecha !== null && f.brecha > 0)
      .map((f: any) => ({
        eje: f.eje,
        // Ratio entre lo que se puede ganar y lo que haría falta.
        cobertura: posible[f.eje] / (f.brecha / Math.max(0.05, 1 - f.brecha)),
      }));

    if (criticos.length) {
      const peorC = criticos.reduce((a: any, c: any) => (c.cobertura < a.cobertura ? c : a));
      if (peorC.cobertura < ALCANZABILIDAD.alcanzable) {
        // Se relaja el tiempo en proporción a lo que falta de cobertura, con
        // un tope del 25 %: más que eso no es ajustar el objetivo, es otro.
        const factor = Math.min(1.25,
          1 + (ALCANZABILIDAD.alcanzable - peorC.cobertura) * 0.12);
        tiempoSugerido = Math.round(b.tiempoObjetivoMin * factor);
      }
    }
  }

  /* --- 7. Guardar la decisión --- */
  // hoyLocal(), no new Date().toISOString(): entre las 19:00 y las 23:59
  // hora de Bogotá, el server (UTC) ya está en el día siguiente -- ver
  // lib/fechaLocal.ts. Sin esto, la "sombra" de hoy se guardaba con la
  // fecha de mañana durante esas 5 horas, y todo lo que depende de ella
  // (diasRestantes, mesocicloSemana, la propia sesión del día) quedaba
  // corrido un día antes de tiempo.
  const semana = hoyLocal();
  const doc = {
    at: Date.now(),
    evento: b.evento,
    fechaCarrera: b.fechaCarrera ?? null,
    momento: b.momento,
    tiempoObjetivoMin: b.tiempoObjetivoMin ?? null,
    perfilAtleta: b.perfilAtleta ?? null,
    progreso: b.progreso,
    diasRestantes: b.diasRestantes,
    readiness,
    ranking,
    decisiones,
    mantener,
    recalibrar,
    alcanzabilidad: { veredicto, peor, margenes, tiempoSugerido, tiempoActual: b.tiempoObjetivoMin ?? null },
    semana: {
      colocaciones: semanaPlan.colocaciones.map((c) => ({
        dia: c.dia, sesion: c.sesion.nombre, eje: c.sesion.eje,
        min: c.sesion.minTotales, rpe: c.sesion.rpe, embebida: !!c.sesion.embebida,
      })),
      sinSitio: semanaPlan.sinSitio.map((x) => ({ sesion: x.sesion.nombre, porque: x.porque })),
      concesiones: semanaPlan.concesiones,
      dias: diasSemana.map((d) => ({
        i: d.indice, disp: d.disponible, min: d.minutosDisponibles,
      })),
      fuenteDias: origenDias,
      diasUsados: [...disp].sort(),
      disponibilidadCruda: dispCfg,
      diaLargo,
      minPorSesion: minSesion || null,
    },
    // Necesario para anclar la semana de "hoy" al mismo mesociclo invariante
    // que usan las semanas futuras (ver numeroSemanaCiclo, en escribirPlanV3).
    duracionCiclo: b.duracionCiclo ?? null,
    versionConfig: "v3-firmada",
    versionMotor: "v3.6-observacion",
  };
  await db.doc(`users/${uid}/sombra/${semana}`).set(doc);

  return { ok: true, ...doc };
}

/** Capa de autorización. Toda la lógica vive en `calcularSombra`. */
export const decisionSombra = onCall({ timeoutSeconds: 180 }, async (req) => {
  await assertAdmin(req.auth?.uid);
  const uid = String(req.data?.uid || "");
  if (!uid) throw new HttpsError("invalid-argument", "Falta uid");
  return calcularSombra(uid);
});


/**
 * Cobertura del objetivo: cuánto de lo que la meta exige alcanza a cubrir la
 * disponibilidad real del atleta.
 *
 * No es una predicción de resultado —para eso harían falta cientos de atletas
 * con marca conocida— sino la distancia entre lo que su agenda permite y lo
 * que la prueba pide. La ponderación usa los pesos del evento ya firmados, así
 * que en una media la durabilidad pesa más que la velocidad.
 */
function coberturaDe(
  evento: string, perfil: any, dias: number, kmSemana: number,
  largaKm: number, pesos: Record<string, number>,
): any {
  const req = requisitoDe(evento, perfil);
  if (!req) return null;

  const largaIdeal = req.largaPorNivel[perfil as keyof typeof req.largaPorNivel] ?? req.largaPorNivel.intermedio;
  const pct = (real: number, ideal: number) =>
    Math.max(0, Math.min(1, ideal > 0 ? real / ideal : 0));

  // Cada sistema se cubre con lo que de verdad lo entrena: el aeróbico con
  // volumen, la durabilidad con la tirada larga, y la frecuencia condiciona
  // todo lo demás porque sin días no hay dónde meter el estímulo.
  const fFrec = pct(dias, req.sesionesIdeal);
  const fVol = pct(kmSemana, req.kmIdeal);
  const porEje: Record<string, number> = {
    base: fVol,
    durabilidad: pct(largaKm, largaIdeal),
    resistFatiga: pct(largaKm, largaIdeal) * 0.7 + fFrec * 0.3,
    umbral: fFrec,
    vo2: fFrec,
    velocidad: fFrec,
    economia: fFrec,
  };

  let suma = 0, peso = 0;
  for (const eje of Object.keys(porEje)) {
    const w = pesos[eje] ?? 0;
    suma += porEje[eje] * w;
    peso += w;
  }
  const global = peso > 0 ? suma / peso : 0;

  return {
    global: Math.round(global * 100),
    porEje: Object.fromEntries(Object.entries(porEje).map(([k, v]) => [k, Math.round(v * 100)])),
    requisito: { sesiones: req.sesionesIdeal, km: req.kmIdeal, larga: largaIdeal,
                 sesionesMin: req.sesionesMin, kmMin: req.kmMin },
    actual: { sesiones: dias, km: Math.round(kmSemana), larga: Math.round(largaKm) },
    // Por debajo del mínimo viable el objetivo no es solo subóptimo: está en
    // riesgo, y eso hay que decirlo con otras palabras.
    bajoMinimo: dias < req.sesionesMin || kmSemana < req.kmMin,
  };
}

/**
 * Número de semana del MESOCICLO, contando hacia atrás desde la fecha de
 * carrera -- invariante sin importar cuándo se ejecute este cálculo.
 *
 * BUG CORREGIDO (ago 2026, a petición del atleta -- "el plan se ha vuelto
 * plano"): antes esto era el índice del loop (`w + 1`), LOCAL a cada corrida
 * de `proyectarDe`/`escribirPlanV3` -- y ambas corren muy seguido (cada sync
 * de Strava, además de 2 veces al día). Con eso, "hoy" era siempre "semana 1"
 * en TODA corrida. La descarga (`% 4 === 0`) y la rampa de volumen
 * (`semCarga`) dependen de este número: la descarga proyectada para "dentro
 * de 3 semanas" nunca llegaba a ser "esta semana", porque para cuando esa
 * fecha por fin era hoy, el motor ya había vuelto a correr con esa misma
 * fecha convertida otra vez en "semana 1" -- sin descarga. El mismo mecanismo
 * aplanaba la rampa de volumen: nunca avanzaba de verdad, porque cada corrida
 * la reiniciaba cerca del principio.
 *
 * `diasRest` (fechaCarrera − fecha absoluta) y `duracionCiclo` (fechaCarrera
 * − inicio del objetivo, fijo mientras no se reconfigure) no dependen de
 * CUÁNDO se calculan: son fijos por fecha de calendario. Contar hacia atrás
 * desde la carrera hace que la MISMA semana caiga siempre en el mismo número
 * de mesociclo, sin importar cuántas veces se recalcule el plan entre medio.
 *
 * OJO: esto NO es lo mismo que `semana`/`w+1` en `proyectarDe` (el
 * desplazamiento de calendario desde hoy, que sigue siendo local a la
 * corrida a propósito -- decide en qué fecha cae cada sesión). Este número
 * decide SOLO si esa semana es de carga o de descarga.
 */
export function numeroSemanaCiclo(
  diasRest: number | null, duracionCiclo: number | null, fallbackW: number,
): number {
  if (diasRest === null || !duracionCiclo) return fallbackW + 1;
  const transcurrido = duracionCiclo - diasRest;
  return Math.max(1, Math.floor(transcurrido / 7) + 1);
}

/**
 * El extremo RÁPIDO de la banda que paceDe() (dentro de escribirPlanV3)
 * asignaría a un paso "principal" de esta zona -- mismo cálculo, para el
 * caso normal de una sola zona (zonaMin===zonaMax). Con confianza baja,
 * anchoPaceSegKm() ensancha la banda hacia el lado rápido (ver el fix de
 * estrategiaPrescripcion, esta misma sesión); en Z4 el techo IR_MAX_UMBRAL
 * sigue sin moverse. kmDeSesion() lo usa para medir el PEOR caso (más
 * rápido, más distancia), no el ritmo central -- BUG CORREGIDO (ago 2026):
 * medir con el ritmo central subestimaba la distancia real y dejaba pasar
 * tiradas más largas que la carrera pese al recorte.
 */
export function paceRapidoSegKm(zona: 1 | 2 | 3 | 4 | 5, umbralSegPorKm: number, confETP: number): number {
  const IR_MAX_UMBRAL = 1.02;
  const g = zona === 4 ? Math.max(0.97, 1 / IR_MAX_UMBRAL) : 0.97;
  let pMax = umbralSegPorKm * RITMO_ZONA[zona] * g;
  if (zona !== 4) pMax -= anchoPaceSegKm(confETP);
  return Math.max(1, pMax);
}

/**
 * Distancia real estimada de una sesión ya construida, sumando cada tramo al
 * extremo RÁPIDO de su banda de ritmo (con reps/recuperación) -- el peor
 * caso, no el central. Es la ÚNICA forma confiable de saber cuánto puede
 * llegar a correr el atleta: preguntárselo a la plantilla de antemano (su
 * dosisMin/dosisMax, su calentamiento fijo, su mezcla de zonas) es adivinar,
 * y cada plantilla adivina distinto -- ver el comentario en el punto donde
 * se usa (escribirPlanV3).
 */
export function kmDeSesion(pasos: Paso[], umbralSegPorKm: number, confETP = 0): number {
  let km = 0;
  for (const p of pasos) {
    const reps = p.reps || 1;
    const paceZona = paceRapidoSegKm(p.zona, umbralSegPorKm, confETP);
    km += (p.min * reps * 60) / paceZona;
    if (p.recuperacionMin && reps > 1) {
      const paceRec = paceRapidoSegKm(1, umbralSegPorKm, confETP);
      km += (p.recuperacionMin * (reps - 1) * 60) / paceRec;
    }
  }
  return km;
}

/**
 * Proyección de todas las semanas hasta la carrera.
 *
 * No es una simulación fisiológica: es la trayectoria que el motor seguiría si
 * el atleta cumple. Cada semana avanza el progreso del ciclo —lo que desplaza
 * el Target Profile y por tanto el ranking—, hace crecer la crónica de los
 * ejes trabajados según su techo de rampa, y deja decaer los que no se tocan.
 *
 * Sirve para ver la forma del plan: cuándo cambia el eje primario, cuándo
 * entra el taper, cómo sube el volumen. Los detalles de cada sesión futura son
 * orientativos, porque el estado real del atleta los reescribirá.
 */
export async function proyectarDe(uid: string): Promise<any> {

  const b: any = await brechasDe(uid);
  if (!b?.ok) return { ok: false, motivo: b?.motivo || "sin-brechas" };
  if (!b.diasRestantes) return { ok: false, motivo: "sin-fecha-de-carrera" };

  const [memSnap, cfgSnap] = await Promise.all([
    db.collection(`users/${uid}/adaptationMemory`).get(),
    db.doc(`users/${uid}/planConfig/current`).get(),
  ]);

  const cronica: Record<string, number> = {};
  const decaim: Record<string, number> = {};
  memSnap.forEach((d) => {
    const v = d.data() as any;
    cronica[d.id] = Number(v.dosisRodante) || 0;
    decaim[d.id] = Number(v.decaimiento) || 0;
  });

  const nSemanas = Math.min(30, Math.ceil(b.diasRestantes / 7));
  const metaMinProy = Number(b.tiempoObjetivoMin) || 120;
  const dispCfg = (cfgSnap.data() as any)?.disponibilidad || {};
  const nDias = Array.isArray(dispCfg.diasEntreno) ? dispCfg.diasEntreno.length : 4;
  const semanas: any[] = [];

  // Brecha proyectada por eje. Se lleva aparte porque la de origen no se puede
  // recalcular sin volver a leer Firestore, y porque los ejes donde MENOS es
  // mejor —desacople, segundos en 400— no se cierran subiendo volumen.
  const brechaProy: Record<string, number> = {};
  for (const f of b.filas) brechaProy[f.eje] = f.brecha ?? 0;

  // Bloque en curso, para respetar el compromiso mínimo entre semanas.
  let bloqueActivo: Eje | null = null;
  let semanasEnBloque = 0;

  for (let w = 0; w < nSemanas; w++) {
    const diasRest = b.diasRestantes - w * 7;
    const enTaper = diasRest <= TAPER.dias;
    const progreso = b.duracionCiclo
      ? Math.min(1, (b.duracionCiclo - diasRest) / b.duracionCiclo) : 0;

    // Las brechas se recalculan contra la capacidad proyectada, no la de hoy.
    const filas = b.filas.map((f: any) => {
      const base = brechaProy[f.eje] ?? 0;
      const dec = Math.min(1, (decaim[f.eje] ?? 0) + w * 0.02);
      return {
        eje: f.eje, peso: f.peso, confianza: f.confianza,
        brecha: base, brechaEfectiva: Math.min(1, base + (1 - base) * dec),
        diasSinEstimulo: f.diasSinEstimulo,
      };
    });

    const rank = rankear(filas, diasRest, b.duracionCiclo);

    // F-14 · compromiso mínimo. Sin esto el eje primario se alternaba cada
    // semana —resistencia a la fatiga, durabilidad, resistencia otra vez— y un
    // bloque de una semana no adapta nada. El compromiso baja a una semana en
    // el último cuarto del ciclo, cuando la especificidad manda.
    const minSemanas = progreso > 0.75
      ? ESTABILIDAD.ultimoCuartoSemanas : ESTABILIDAD.compromisoSemanas;

    let primario = rank[0];
    if (bloqueActivo && semanasEnBloque < minSemanas) {
      const sigue = rank.find((r) => r.eje === bloqueActivo);
      if (sigue) primario = sigue;
    }
    if (primario.eje !== bloqueActivo) { bloqueActivo = primario.eje; semanasEnBloque = 1; }
    else semanasEnBloque++;

    const secundario = rank.find((r) => r.eje !== primario.eje) || null;

    // El eje trabajado crece hasta su techo; los demás pierden algo.
    //
    // Y su brecha se cierra: sin esto, un eje con brecha alta la conservaba
    // intacta semana tras semana y ganaba la prioridad los tres meses enteros,
    // que es justo lo que un plan no debe hacer. La velocidad de cierre sale
    // del exponente de progresión ya firmado: lo que adapta rápido, cierra
    // rápido.
    const cierre = (eje: Eje, factor: number) => {
      const vel = 0.18 / Math.max(0.35, K_PROGRESION[eje]);
      brechaProy[eje] = Math.max(0, Math.round(
        (brechaProy[eje] ?? 0) * (1 - vel * factor) * 100) / 100);
    };

    if (primario) {
      cronica[primario.eje] = Math.max(SEMILLA[primario.eje as Eje],
        (cronica[primario.eje] ?? 0) * ACR_MAX[primario.eje as Eje]);
      decaim[primario.eje] = 0;
      cierre(primario.eje as Eje, 1);
    }
    if (secundario) cierre(secundario.eje as Eje, 0.4);

    // La base es el sustrato: crece siempre que se entrene, sea o no el eje
    // primario, porque los rodajes de relleno también suman volumen.
    if (primario?.eje !== "base") {
      cronica.base = Math.min(
        (cronica.base ?? 0) * 1.04,
        Math.max(cronica.base ?? 0, (b.filas.find((f: any) => f.eje === "base")?.requerida) ?? Infinity));
    }

    for (const eje of Object.keys(decaim)) {
      if (eje !== primario?.eje) decaim[eje] = Math.min(1, (decaim[eje] ?? 0) + 0.05);
    }

    semanas.push({
      semana: w + 1,
      // Posición en el MESOCICLO (carga/descarga), invariante -- ver
      // numeroSemanaCiclo(). `semana` (arriba) sigue siendo el desplazamiento
      // de calendario desde hoy: decide la FECHA. Este campo decide si esa
      // fecha cae en semana de carga o de descarga.
      mesocicloSemana: numeroSemanaCiclo(diasRest, b.duracionCiclo, w),
      desde: new Date(Date.now() + w * 7 * DIA).toISOString().slice(0, 10),
      diasRestantes: diasRest,
      progreso: Math.round(progreso * 100),
      momento: enTaper ? "taper"
        : progreso <= 0.35 ? "lejos" : progreso <= 0.75 ? "medio" : "cerca",
      primario: primario ? { eje: primario.eje, brecha: primario.brechaEfectiva } : null,
      secundario: secundario ? { eje: secundario.eje, brecha: secundario.brechaEfectiva } : null,
      sesiones: nDias,
      volumen: Math.round(cronica.base ?? 0),
      enTaper,
    });
  }

  // Pico del plan: es lo que de verdad define si la preparación alcanza.
  const picoVol = Math.max(...semanas.map((s: any) => s.volumen || 0));
  const kmSemana = picoVol / 6.5;                // min/km aproximado a ritmo suave
  const largaKm = (metaMinProy * 0.85) / 6.5;
  const pesos = Object.fromEntries(b.filas.map((f: any) => [f.eje, f.peso]));

  const cobertura = coberturaDe(b.evento, b.perfilAtleta, nDias, kmSemana, largaKm, pesos);
  // Un día más, sin cambiar nada más: el beneficio marginal medido, no estimado.
  const conUnDiaMas = coberturaDe(b.evento, b.perfilAtleta, nDias + 1,
    kmSemana * (nDias + 1) / Math.max(1, nDias), largaKm, pesos);

  await db.doc(`users/${uid}/sombra/proyeccion`).set({ at: Date.now(), semanas, cobertura });
  return { ok: true, semanas, evento: b.evento, fechaCarrera: b.fechaCarrera,
           cobertura, conUnDiaMas };
}

/** Capa de autorización. La lógica vive en `proyectarDe`. */
export const proyectarPlan = onCall({ timeoutSeconds: 300 }, async (req) => {
  await assertAdmin(req.auth?.uid);
  const uid = String(req.data?.uid || "");
  if (!uid) throw new HttpsError("invalid-argument", "Falta uid");
  return proyectarDe(uid);
});

/** Brecha del eje suponiendo que su crónica ha crecido hasta `nueva`. */
function brechaProyectada(f: any, nueva: number): number {
  if (!f.requerida) return f.brecha ?? 0;
  const menosEsMejor = f.eje === "resistFatiga" || f.eje === "velocidad";
  if (menosEsMejor) return f.brecha ?? 0;   // no se proyecta lo que no es volumen
  const bruta = (f.requerida - Math.max(nueva, f.actual ?? 0)) / f.requerida;
  return Math.max(0, Math.min(1, Math.round(bruta * 100) / 100));
}

/**
 * FASE 3 · CONMUTACIÓN — el motor v3 pasa a prescribir de verdad.
 *
 * Escribe las sesiones de la semana en `users/{uid}/sessions`, con el mismo
 * formato que ya lee la app, y marca cada una con `motor: "v3"` para poder
 * distinguirlas y revertir sin ambigüedad.
 *
 * Reversible por atleta: `desactivarV3` borra las sesiones futuras que escribió
 * el v3 y deja que el motor antiguo vuelva a generarlas en el próximo
 * recálculo. No se toca nada del pasado ni ninguna sesión ya ejecutada.
 */
export async function escribirPlanV3(uid: string): Promise<any> {
  const dec: any = await calcularSombra(uid);
  if (!dec?.ok) return { ok: false, motivo: dec?.motivo || "sin-decision" };

  // hoyISO/lunes en hora de Bogotá, no la del server (UTC) -- ver
  // lib/fechaLocal.ts. Con new Date().toISOString() crudo, entre las 19:00 y
  // las 23:59 hora de Bogotá el motor ya escribía todo un día adelantado: la
  // sesión de HOY se descartaba por "pasada" (`fecha < hoyISO` más abajo) y
  // el lunes de referencia de la semana se corría al siguiente antes de
  // tiempo.
  const hoyISO = hoyLocal();
  const isoMenosDias = (iso: string, n: number): string =>
    new Date(new Date(iso + "T12:00:00Z").getTime() - n * 86400000).toISOString().slice(0, 10);
  const lunes = new Date(lunesLocal() + "T12:00:00Z");

  // Un WriteBatch no se puede reutilizar tras confirmarlo y tiene un tope de
  // 500 operaciones. Se acumulan las escrituras y se confirman en tandas: así
  // el plan completo llega entero en vez de cortarse a las pocas semanas.
  const pendientes: { ref: any; data: any }[] = [];
  const lote = { set: (ref: any, data: any, _o?: any) => { pendientes.push({ ref, data }); } };
  const escritas: string[] = [];

  // Los topes de la agenda viven en la decisión: aquí solo se reutilizan para
  // que las semanas futuras se construyan con el mismo margen de tiempo.
  const minsDia = (dec.semana.dias || []).filter((d: any) => d.disp && d.min < 300);
  const topeNormal = minsDia.length ? Math.min(...minsDia.map((d: any) => d.min)) : 90;
  const topeLargo = 240;

  // Ritmo de cada zona respecto al umbral. Única fuente: lib/ritmoZona.ts
  // (ver ese archivo para la historia de por qué esto vivía duplicado y
  // desincronizado en cuatro sitios). ZONAS_RITMO en public/index.html sigue
  // siendo una copia manual -- si se ajusta lib/ritmoZona.ts, hay que
  // ajustar esa tabla también.
  const planCur = (await db.doc(`users/${uid}/plan/current`).get()).data() || {};
  const umbralSeg = Number(planCur.umbralSegPorKm) || 0;
  // BUG CORREGIDO (ago 2026): leía planCur.diagnosticoETP?.evidenceConfidence,
  // un campo que NADA escribe -- computeStateCore/generatePlan persisten
  // `evidenceConfidence` directo en la raíz de plan/current (ver index.ts).
  // confETP siempre daba 0, así que "confETP > 0.85" (ritmo del día de
  // carrera) nunca era cierto aunque la confianza real fuera alta.
  const confETP = Number(planCur.evidenceConfidence) || 0;
  const sesgoInfraestimacion = sesgoInfraestimacionDe(planCur.incertidumbre?.banderas);
  // Carreras de preparación (opcional -- ver objetivo.ts::CarreraPrep). Viven
  // en planConfig, no en plan/current: son configuración del atleta, no
  // estado calculado.
  const cfgObjSnap = (await db.doc(`users/${uid}/planConfig/current`).get()).data() as any;
  const carrerasPrep: CarreraPrep[] = Array.isArray(cfgObjSnap?.objetivo?.carrerasPrep)
    ? cfgObjSnap.objetivo.carrerasPrep : [];
  /** ¿Hay una carrera de preparación cuya fecha cae dentro de esta semana
   *  (lunes a domingo)? Devuelve la primera que encuentre -- dos en la misma
   *  semana ya es una decisión del atleta que el motor no puede arbitrar. */
  const carreraPrepEnSemana = (lunSemanaIso: string): CarreraPrep | null => {
    if (!carrerasPrep.length) return null;
    const lunMs = new Date(lunSemanaIso + "T00:00:00Z").getTime();
    const domMs = lunMs + 6 * DIA;
    return carrerasPrep.find((cp) => {
      const ms = new Date(cp.fecha + "T12:00:00Z").getTime();
      return ms >= lunMs && ms <= domMs;
    }) || null;
  };
  // ── FASE 2: zonas de FC del atleta (LTHR firme o FCmax provisional) ──
  // Se calcula una vez por regeneracion. La guia de FC acompaña al ritmo en
  // cada paso; su ROL depende del tipo de sesion (ver ROL_FC).
  const fcMaxAtleta = Number(planCur.fcmax) || 0;
  let zonasFCplan: any = null;
  let fcEsProvisional = true;
  let lthrValor: number | null = null;
  {
    const streamsFC: any[] = [];
    try {
      const ss = await db.collection(`users/${uid}/streams`).get();
      ss.forEach((d) => streamsFC.push(d.data()));
    } catch (e) { /* sin streams: cae a FCmax */ }
    const lthrRes = fcMaxAtleta ? calcularLTHR(streamsFC, fcMaxAtleta) : null;
    if (lthrRes) {
      zonasFCplan = zonasDesdeLTHR(lthrRes.lthr);
      fcEsProvisional = lthrRes.esProvisional;
      lthrValor = lthrRes.lthr;
    } else if (fcMaxAtleta > 120) {
      zonasFCplan = zonasDesdeFCmax(fcMaxAtleta);
      fcEsProvisional = true;
    }
  }
  // ROL de la FC por familia (firmado por el coach, doc Modelo de Zonas §6):
  //   techo  = no pasar de aqui (faciles/base)
  //   deriva = vigilar que la FC no se despegue del ritmo (largos)
  //   control= lectura de como responde el cuerpo (umbral/tempo/vo2/test)
  //   manda  = la FC gobierna, el ritmo miente (cuestas/terreno adverso)
  const ROL_FC: Record<string, string> = {
    facil: "techo", largo: "deriva", tempo: "control",
    intervalos: "control", cuestas: "manda", test: "control",
    fuerza: "control", descanso: "techo",
  };
  const guiaFCdePaso = (zona: number, familia: string) => {
    if (!zonasFCplan) return null;
    const z = zonasFCplan[`Z${zona}`];
    if (!z) return null;
    return {
      fcMinPpm: z[0], fcMaxPpm: z[1],
      rol: ROL_FC[familia] || "control",
      provisional: fcEsProvisional,
    };
  };

  // Sesiones ya existentes de hoy en adelante: para no pisar lo que el atleta
  // YA ejecutó al regenerar el plan. Una regeneración (consola o "Actualizar
  // plan") reescribía la sesión de hoy con estado "pendiente" aunque el atleta
  // ya la hubiera corrido, dejándola invisible en el historial.
  const existentes = new Map<string, any>();
  {
    const exSnap = await db.collection(`users/${uid}/sessions`)
      // Ventana ampliada 4 dias hacia atras: si solo cargara desde hoyISO,
      // una sesion ejecutada del dia limite (por timing/zona horaria) quedaba
      // fuera del Map y la guarda no la protegia -> se pisaba su estado.
      .where("fecha", ">=", isoMenosDias(hoyISO, 4)).get();
    exSnap.forEach((d) => existentes.set(d.id, d.data()));
  }

  /**
   * Vuelca las sesiones de una semana con el desplazamiento dado.
   *
   * `nSem` es el número de semana MOSTRADO (semanaIdx/semanaPlan) -- sigue
   * siendo relativo a hoy, a propósito: el atleta ve "Semana 1, 2, 3…" desde
   * su semana actual, no un número de mesociclo que salta según cuándo se
   * fijó el objetivo. `nMeso` es el número INVARIANTE (numeroSemanaCiclo) que
   * decide si esta semana es de carga o de descarga -- ver el comentario
   * junto a numeroSemanaCiclo() para el porqué de la separación.
   */
  const volcar = (semana: any, decisiones: any[], offsetSemanas: number, nSem: number, nMeso: number) => {
    // Las embebidas van dentro de otra sesión y no tienen decisión propia:
    // dejarlas en la lista desalineaba el emparejamiento por índice y hacía
    // desaparecer un día entero de la semana.
    const propias = semana.colocaciones.filter((c: any) => !c.embebida);
    // OPCIÓN A (fix duplicados por mover): una sesión movida a mano YA es parte
    // del plan de su semana, solo cambió de día. Si el motor la reescribe en su
    // día natural, crea un duplicado que la limpieza no borra (ambos protegidos:
    // el movido por movidoManual, el natural por estar recién escrito). Solución:
    // contar las movidas de esta semana por eje y saltar una colocación por cada
    // una — el atleta ya tiene esa sesión donde la puso.
    //
    // BUG (encontrado con datos reales): la condición excluía las movidas ya
    // "ejecutada"/"saltada" de esta cuenta -- justo el caso más común, porque
    // el atleta suele mover la sesión ANTES de correrla. En cuanto la corría,
    // dejaba de contar como "ya colocada" y el motor volvía a poner una fresca
    // en el día natural: el duplicado que esta opción decía evitar. Movida es
    // movida, se haya corrido, saltado o siga pendiente -- su eje ya está
    // servido esta semana en los tres casos.
    const lunSemana = new Date(lunes);
    lunSemana.setUTCDate(lunes.getUTCDate() + offsetSemanas * 7);
    const ejesMovidosPendientes = new Map<string, number>();
    for (let dd = 0; dd < 7; dd++) {
      const fSem = new Date(lunSemana);
      fSem.setUTCDate(lunSemana.getUTCDate() + dd);
      const fISO = fSem.toISOString().slice(0, 10);
      const ex = existentes.get(fISO);
      if (ex && ex.movidoManual === true) {
        const ejeMov = String(ex.eje || ex.prescripcion?.eje || "");
        if (ejeMov) ejesMovidosPendientes.set(ejeMov, (ejesMovidosPendientes.get(ejeMov) || 0) + 1);
      }
    }
    propias.forEach((c: any, idx: number) => {
      const f = new Date(lunes);
      f.setUTCDate(lunes.getUTCDate() + c.dia + offsetSemanas * 7);
      const fecha = f.toISOString().slice(0, 10);
      // No se reescribe el pasado: lo que ya ocurrió, ocurrió.
      if (fecha < hoyISO) return;
      // El plan termina en la carrera: nada se prescribe después.
      if (dec.fechaCarrera && fecha > dec.fechaCarrera) return;
      // No se pisa lo que el atleta YA hizo: si la sesión existente está
      // ejecutada o saltada, o ya tiene una ejecución emparejada, se respeta.
      const prevS = existentes.get(fecha);
      if (prevS && (prevS.estado === "ejecutada" || prevS.estado === "saltada" || prevS.ejecucion)) return;

      // Emparejar por POSICIÓN y no por eje. Buscar por eje perdía sesiones en
      // cuanto dos huecos compartían adaptación —a partir de la semana 3 el
      // primario y el fondo son ambos durabilidad.
      const d = decisiones[idx];
      if (!d || !d.sesion) return;
      // OPCIÓN A: si esta colocación es de un eje que el atleta YA movió en esta
      // semana, no la reescribimos en su día natural (sería el duplicado). Se
      // "consume" una movida de ese eje.
      const ejeColoc = String(d.eje || "");
      const pend = ejesMovidosPendientes.get(ejeColoc) || 0;
      if (pend > 0) {
        ejesMovidosPendientes.set(ejeColoc, pend - 1);
        return;   // el atleta ya tiene esta sesión, movida a su día
      }

      lote.set(db.doc(`users/${uid}/sessions/${fecha}`), {
        fecha,
        motor: "v3",
        // La app agrupa el plan por `semanaIdx`; sin él todas las sesiones
        // caían en un solo bloque de «Semana 1» con quince entrenos.
        semanaIdx: nSem - 1,
        semanaPlan: nSem,
        // Cada cuarta semana descarga: la app la marca con su etiqueta y sin
        // esto todo el plan salía como «Carga». `nMeso` (no `nSem`): la
        // decisión de carga/descarga es invariante, el número mostrado no.
        esDescarga: nMeso % 4 === 0,
        esInicioMesociclo: nMeso % 4 === 1,
        eje: d.eje,
        prescripcion: (() => {
          // Familia calculada antes del objeto para poder usarla en la guia de FC.
          // La observacion NO hace "test" a una sesion: unas cuestas de economia
          // que de paso aportan evidencia siguen siendo cuestas. La familia sale
          // del mapeo por plantilla/eje, nunca de tener valor de observacion.
          const famSesion = FAMILIA_POR_SESION[d.sesion.id] || FAMILIA[d.eje as Eje] || "facil";
          // Escalera de 4 niveles firmada por el coach (prescripcion.ts) --
          // BUG CORREGIDO (ago 2026): existía completa y firmada pero el
          // motor v3 (el que de verdad corre) nunca la llamaba. "El motor
          // cambia su estrategia, no su fisiología": con confianza baja Y
          // sesgo detectado, el ritmo deja de ser el jefe -- ver el uso de
          // estrategiaHoy.nivel más abajo, en los pasos de zona 4 (umbral).
          const estrategiaHoy = estrategiaPrescripcion(confETP, sesgoInfraestimacion);
          return {
          familia: famSesion,
          // `titulo` y `zona` son los campos que ya lee la hoja de detalle: sin
          // ellos el título salía vacío y la zona como «undefined».
          titulo: d.sesion.nombre,
          nombre: d.sesion.nombre,
          zona: zonaResumen(d.sesion.pasos),
          duracionMin: d.sesion.minTotales,
          // La app dibuja la gráfica y calcula los km desde `bloques`, con
          // esta forma exacta: cada bloque tiene sus repeticiones y dentro los
          // pasos con duración y rango de ritmo. La forma plana que escribí
          // antes no la entendía y por eso desapareció el perfil del entreno.
          bloques: d.sesion.pasos.map((p: any) => {
            // Calentamiento: nace en Z1 y sube a Z2, en vez de una banda
            // plana en Z2 desde el minuto 0 -- entrar ya "caliente" sin
            // transición. El propio protocolo del test (testPrescrito.ts)
            // ya pedía "progresivo"; esto lo hace real en el catálogo
            // general, con el mismo campo de rango que ya usa el resto.
            const esCalentamiento = p.tipo === "calentamiento";
            // Cuestas: el pace no lleva el ritmo ajustado a la pendiente --
            // un rango de seg/km en subida (o trotando cuesta abajo en la
            // recuperación) no representa un esfuerzo real. El Adaptive
            // Controller pasa estos pasos a gobernarse por tiempo + FC, el
            // mismo mecanismo (`controlador:"hr"`) que ya leen la app
            // (pasosNumeradosHTML) y el export al reloj (intervals/format.ts).
            const esCuesta = famSesion === "cuestas" && (p.tipo === "principal" || p.recuperacionMin);
            const paceDe = (zonaMin: number, zonaMax: number, banda: boolean, sesgo?: "lento" | "rapido") => {
              if (esCuesta || !umbralSeg) return { min: null, max: null };
              let f = banda ? 1.03 : 1;
              let g = banda ? 0.97 : 1;
              // Sesgo DENTRO de la misma zona (coach, ago 2026): "el
              // direccionamiento fisiológico es que se trabaje en zona 2, lo
              // que se podría ajustar son los ritmos". En vez de la banda
              // completa (±3%), toma su mitad lenta o su mitad rápida -- así
              // dos pasos con la MISMA zona pueden llevar ritmos distintos
              // sin que ninguno cruce a otra zona. Ver Paso.sesgo en
              // catalogo.ts (hoy solo lo usa "Carrera negativa").
              if (banda && sesgo === "lento") g = 1;
              if (banda && sesgo === "rapido") f = 1;
              // Techo fisiológico del trabajo de umbral (coach + fisiólogo):
              // MLSS vive en IR 95-102% de la velocidad umbral. RITMO_ZONA[4]
              // es exactamente 1.00 (100% IR) y la banda genérica de ±3% ya
              // sirve bien para Z1-Z3 y Z5, pero en Z4 su extremo rápido
              // (g=0.97) llevaba el ritmo a 1/0.97 ≈ 103.1% IR -- por encima
              // del propio techo que definimos. Se topa SOLO el extremo
              // rápido de Z4 (el lento, ~97.1% IR, ya cae dentro del rango);
              // el resto de zonas sigue con su banda de siempre.
              const IR_MAX_UMBRAL = 1.02;
              if (zonaMax === 4) g = Math.max(g, 1 / IR_MAX_UMBRAL);
              let pMin = umbralSeg * RITMO_ZONA[zonaMin as 1|2|3|4|5] * f;
              let pMax = umbralSeg * RITMO_ZONA[zonaMax as 1|2|3|4|5] * g;
              // Ensanchar según Prediction Quality (coach, prescripcion.ts::
              // anchoPaceSegKm -- 2 + 18·(1−C)^1.4 s/km). BUG CORREGIDO (ago
              // 2026): la banda era fija ±3% sin importar si la confianza era
              // 21% o 90%; esto la hacía respirar con la evidencia real.
              if (banda) {
                const extra = anchoPaceSegKm(confETP);
                pMin += extra;
                // Z4: el techo fisiológico (IR_MAX_UMBRAL, arriba) no lo mueve
                // la confianza -- ensanchar por menor confianza debe ser MÁS
                // conservador (más lento), nunca autorizar ir más rápido de
                // lo que el propio techo de MLSS permite. Es justo el
                // problema que causó la sesión "Umbral partido" demasiado
                // dura que arrancó esta revisión: no repetirlo por la puerta
                // de atrás.
                if (zonaMax !== 4) pMax -= extra;
              }
              return { min: Math.round(pMin), max: Math.round(pMax) };
            };
            const pacePrincipal = paceDe(esCalentamiento ? 1 : p.zona, p.zona, !esCalentamiento, p.sesgo);
            // Nivel 3-4 de la escalera del coach (estrategiaHoy, arriba): con
            // confianza baja el ritmo deja de ser el jefe en el trabajo de
            // umbral -- reutiliza el MISMO mecanismo que ya gobierna cuestas
            // por FC (controlador:"hr"), no uno nuevo. Solo en zona 4: en
            // Z1-Z3 y Z5 el ritmo nunca fue la guía principal (Tabla 3 del
            // coach: ahí ya manda FC/RPE), así que degradar no cambia nada.
            const bajaConfianzaUmbral = p.zona === 4 && estrategiaHoy.nivel >= 3;
            return {
              reps: p.reps || 1,
              pasos: [
                {
                  tipo: p.tipo,
                  durMin: p.min,
                  paceMinSegKm: pacePrincipal.min,
                  paceMaxSegKm: pacePrincipal.max,
                  zona: p.zona,
                  nota: p.nota || (esCalentamiento ? "progresivo: empieza suave (Z1) y sube a Z2" :
                    (bajaConfianzaUmbral && p.tipo === "principal" && estrategiaHoy.nivel === 4)
                      ? estrategiaHoy.nota : null),
                  guiaFC: guiaFCdePaso(p.zona, famSesion),
                  ...((esCuesta || bajaConfianzaUmbral) && p.tipo === "principal"
                    ? { controlador: "hr" as const, zonaHR: ("Z" + p.zona) as any } : {}),
                },
                // La recuperación es un paso propio: sin ella la gráfica dibuja
                // las series pegadas y el total no cuadra con la duración.
                ...(p.recuperacionMin ? [(() => {
                  const paceRec = paceDe(1, 2, false);
                  return {
                    tipo: "recuperacion",
                    durMin: p.recuperacionMin,
                    paceMinSegKm: paceRec.min,
                    paceMaxSegKm: paceRec.max,
                    zona: 1,
                    guiaFC: guiaFCdePaso(1, famSesion),
                    ...(esCuesta ? { controlador: "hr" as const, zonaHR: "Z1" as const } : {}),
                  };
                })()] : []),
              ],
            };
          }),
          // La estructura por pasos alimenta el protocolo escrito.
          estructura: {
            pasos: d.sesion.pasos.map((p: any) => ({
              tipo: p.tipo, min: p.min, zona: p.zona,
              reps: p.reps || 1, recuperacionMin: p.recuperacionMin || 0,
              nota: p.nota || null,
            })),
            // Calentamiento, ejecución y enfriamiento en las claves que la
            // hoja de detalle ya lee: sin ellas salían tres guiones.
            calentamiento: textoPaso(d.sesion.pasos, "calentamiento"),
            ejecucion: textoPaso(d.sesion.pasos, "principal"),
            enfriamiento: textoPaso(d.sesion.pasos, "enfriamiento"),
          },
          pasos: d.sesion.pasos,
          }; })(),
        explicacion: d.explicacion || null,
        // FIX: nunca pisar el estado de una sesion ya existente al regenerar.
        // Si el doc ya tiene estado (ejecutada/saltada/pendiente), se respeta.
        // Solo se fija "pendiente" en sesiones genuinamente nuevas.
        ...(existentes.get(fecha)?.estado ? {} : { estado: "pendiente" }),
        at: Date.now(),
      }, { merge: true });
      escritas.push(fecha);
    });
  };

  // Escribe una sesión con shape completo (shakeout y carrera). Mismo formato
  // que `volcar` para que la app la lea sin código especial.
  const escribirFija = (fecha: string, nSem: number, familia: string,
                        titulo: string, durMin: number, zona: 1|2|3|4|5,
                        esCarrera: boolean, nota: string, paceObjetivoSegKm?: number) => {
    if (fecha < hoyISO) return;
    // El día de la carrera el ritmo NO sale de la zona de umbral actual: sale
    // de la meta real (duración/distancia del evento), para que el ritmo que
    // ve el atleta y la distancia que la app estima a partir de él (duración
    // ÷ ritmo, en kmEstimados del front) coincidan con el evento de verdad.
    const pMin = paceObjetivoSegKm ? Math.round(paceObjetivoSegKm * 1.01)
      : umbralSeg ? Math.round(umbralSeg * RITMO_ZONA[zona] * 1.03) : null;
    const pMax = paceObjetivoSegKm ? Math.round(paceObjetivoSegKm * 0.99)
      : umbralSeg ? Math.round(umbralSeg * RITMO_ZONA[zona] * 0.97) : null;
    const paso = { tipo: "principal", durMin, paceMinSegKm: pMin, paceMaxSegKm: pMax, zona, nota, guiaFC: guiaFCdePaso(zona, familia) };
    lote.set(db.doc(`users/${uid}/sessions/${fecha}`), {
      fecha, motor: "v3", semanaIdx: nSem - 1, semanaPlan: nSem,
      esDescarga: false, esInicioMesociclo: false, esCarrera,
      eje: esCarrera ? "carrera" : "base",
      prescripcion: {
        familia, titulo, nombre: titulo, zona: "Z" + zona, duracionMin: durMin,
        bloques: [{ reps: 1, pasos: [paso] }],
        estructura: {
          pasos: [{ tipo: "principal", min: durMin, zona, reps: 1, recuperacionMin: 0, nota }],
          calentamiento: "", ejecucion: nota, enfriamiento: "",
        },
        pasos: [paso],
      },
      explicacion: null,
      ...(existentes.get(fecha)?.estado ? {} : { estado: "pendiente" }),
      at: Date.now(),
    }, { merge: true });
    escritas.push(fecha);
  };

  // Semana en curso: la decisión real, con el estado de hoy. La dosis ya
  // viene reducida desde calcularSombra si esta semana es de descarga (ver
  // esDescargaHoy ahí); aquí solo hace falta el número de mesociclo, para que
  // la etiqueta (esDescarga/esInicioMesociclo) que ve el atleta coincida con
  // la dosis que de verdad recibió.
  const nMesoHoy = numeroSemanaCiclo(dec.diasRestantes ?? null, dec.duracionCiclo ?? null, 0);
  volcar(dec.semana, dec.decisiones, 0, 1, nMesoHoy);

  /**
   * Semanas siguientes hasta la carrera.
   *
   * El motor antiguo escribía un plan rodante de cuatro semanas y lo reescribía
   * sobre la marcha; por eso la pantalla de plan nunca mostraba más. Aquí se
   * vuelca el ciclo entero: la estructura de cada semana es la de la decisión
   * actual y el eje lo marca la proyección, que ya respeta el compromiso
   * mínimo y el taper. Cada recálculo semanal las reescribe con el estado real.
   */
  const proy: any = await proyectarDe(uid);
  if (proy?.ok) {
    // Volumen de la primera semana: la referencia sobre la que crece el resto.
    const volBase = Number(proy.semanas?.[0]?.volumen) || 0;
    // Duración de la prueba: es el destino de la tirada larga.
    const metaMin = Number(dec.tiempoObjetivoMin) || 0;
    // Tirada más larga que el atleta ya sostiene: el suelo de la progresión.
    const largaActualMin = Number(
      (dec?.filas || []).find((f: any) => f.eje === "durabilidad")?.actual) || 0;
    const nSemanas = proy.semanas.length;
    const KM_EVENTO: Record<string, number> = { "5K":5, "10K":10, "21K":21.097, "32K":32, "42K":42.195 };
    const kmEvento = KM_EVENTO[String(dec.evento)] || 0;
    // Estado del escalón mínimo de la tirada larga: la semana anterior EN
    // ASCENSO (null tras una descarga o al empezar, para no arrastrar un
    // valor rebajado). Ver el bug corregido más abajo, junto a `paso`.
    let dosisFondoAscensoAnterior: number | null = null;
    for (const s of proy.semanas) {
      if (s.semana < 2) continue;
      // SEMANA DE CARRERA: caso especial. Se reduce a shakeout + carrera. El
      // taper de verdad: soltar las piernas la víspera y competir, nada más.
      // Al hacer `continue` no se escriben los días posteriores a la carrera.
      if (dec.fechaCarrera && (s.diasRestantes ?? 999) <= 7) {
        const fCarrera = dec.fechaCarrera;
        const fShake = new Date(new Date(fCarrera + "T00:00:00Z").getTime() - DIA)
          .toISOString().slice(0, 10);
        const kmEv = KM_EVENTO[String(dec.evento)] || 21;
        // Prioridad: la META REAL del atleta para ESTA carrera (dec.tiempoObjetivoMin
        // — firmada si la puso él, o proyectada por Riegel/umbral en perfilEvento.ts).
        // Antes esto se ignoraba por completo: el día de la carrera salía a la
        // duración/ritmo de una zona de umbral genérica, sin relación con el
        // objetivo que el atleta configuró — "tiempo no objetivo".
        let durCarrera = Math.round(kmEv * 6);
        if (confETP > 0.85 && umbralSeg > 0) {
          durCarrera = Math.round(umbralSeg * RITMO_ZONA[3] * kmEv / 60);
        }
        if (metaMin > 0) durCarrera = metaMin;
        // Ritmo objetivo: SIEMPRE derivado de duración/distancia reales del
        // evento, nunca de la zona de umbral. Así kmEstimados() en el front
        // (duración ÷ ritmo) da la distancia real de la carrera, no una que
        // se le parece por casualidad.
        const paceCarreraSegKm = Math.round((durCarrera * 60) / kmEv);
        escribirFija(fShake, s.semana, "facil",
          "Shakeout · suelta las piernas", 28, 1, false,
          "muy suave, solo activar; llega fresco a mañana");
        escribirFija(fCarrera, s.semana, "carrera",
          `Carrera · ${dec.evento || "21K"}`, durCarrera, 3, true,
          "el día es hoy. confía en el trabajo hecho", paceCarreraSegKm);
        continue;
      }
      // CARRERA DE PREPARACIÓN (opcional -- ver objetivo.ts::CarreraPrep):
      // no interrumpe la semana como la carrera meta -- solo sustituye la
      // tirada larga por la carrera real, más abajo (tras `volcar`, para
      // poder sobrescribir el día que el motor le asignó al fondo).
      const lunSemanaS = new Date(lunes);
      lunSemanaS.setUTCDate(lunes.getUTCDate() + (s.semana - 1) * 7);
      const prepEstaSemana = carreraPrepEnSemana(lunSemanaS.toISOString().slice(0, 10));

      const dEje = dec.decisiones.filter((x: any) => x.sesion);
      if (!dEje.length) break;

      // Cada semana futura elige SU sesión, no copia la de esta semana. Copiar
      // producía tres meses del mismo entreno con la misma explicación, que es
      // exactamente lo que un plan generado no debe parecer.
      const ctxSem: Contexto = {
        progreso: (s.progreso ?? 0) / 100,
        enTaper: !!s.enTaper,
        readiness: 0,
        recientes: [],
        estructurasRecientes: [],
        evento: dec.evento,
        perfil: dec.perfilAtleta,
        maxMinSesion: topeNormal,
      };

      const decSem = dEje.map((d: any, i: number) => {
        // El eje se asigna según el TIPO de hueco, no según la posición: el
        // fondo tiene que seguir siendo una tirada larga aunque el secundario
        // de esa semana sea otra cosa, y los huecos fáciles son siempre base.
        const esFondo = d.hueco === "fondo";
        const esCalidad = d.hueco === "calidad";
        const yaHuboCalidad = dEje.slice(0, i).some((x: any) => x.hueco === "calidad");

        // La dosis crece con la semana. Dos correcciones sobre el volumen de
        // la proyección, que subía un 37 % en nueve semanas y en la práctica
        // dejaba el plan plano:
        //
        //  1. La progresión se calcula con el techo de rampa del propio eje,
        //     no con el volumen global de base.
        //  2. Cada cuarta semana descarga de verdad. Antes llevaba la etiqueta
        //     pero la dosis seguía subiendo, así que la semana de descanso
        //     tenía más carga que la anterior.
        // `s.mesocicloSemana` (invariante, anclado a la fecha de carrera), NO
        // `s.semana` (desplazamiento de calendario desde hoy, local a esta
        // corrida) -- ver numeroSemanaCiclo(). Con `s.semana` la descarga
        // proyectada para "dentro de 3 semanas" nunca llegaba a ocurrir: la
        // siguiente corrida (cada sync de Strava) la recalculaba con esa
        // misma fecha convertida otra vez en "semana 1".
        // Una carrera de preparación a "esfuerzo" real (no "controlada")
        // también cuenta como descarga: el atleta va a competir de verdad
        // esa semana, necesita la misma recuperación alrededor que un
        // mesociclo de descarga -- ver objetivo.ts::CarreraPrep.
        const esDescarga = s.mesocicloSemana % 4 === 0 ||
          (!!prepEstaSemana && prepEstaSemana.enfoque === "esfuerzo");
        // El taper manda sobre el calendario de mesociclos: si faltan menos de
        // los días de afinamiento, no hay semana de carga que valga.
        const enTaperReal = !!s.enTaper || (s.diasRestantes ?? 999) <= TAPER.dias;
        const semCarga = s.mesocicloSemana - Math.floor((s.mesocicloSemana - 1) / 4);   // sin contar descargas

        // BUG CORREGIDO (ago 2026, con datos reales -- confirmado con lectura
        // directa de Firestore, no solo capturas): el filtro de resistFatiga
        // (más abajo) comparaba contra `largaActualMin`, la capacidad
        // DEMOSTRADA de HOY -- un valor fijo para todo el plan. Pero lo que
        // decide si resistFatiga puede servir la tirada larga es lo que la
        // RAMPA pide ESA semana, que crece muy por encima de la capacidad de
        // hoy mucho antes de que el atleta la alcance. Con el gate viejo,
        // semanas de ramp alto (100-120') seguían viendo largaActualMin
        // (78-88') por debajo del umbral, así que resistFatiga nunca se
        // desactivaba y seguía secuestrando la tirada larga. Se calcula la
        // dosis objetivo de ESTA semana (idéntico al bloque de más abajo,
        // que no depende de `eje`) ANTES de elegir el eje, para poder usarla
        // como filtro real.
        let dosisSemFondoPreliminar: number | null = null;
        if (esFondo && metaMin) {
          let techo = metaMin * (kmEvento > 30 ? 0.85 : 1.0);
          // BUG CORREGIDO (ago 2026, con datos reales -- el atleta reportó una
          // tirada larga de 23.1km, 15 días antes de SU PROPIA carrera de
          // 21.1K): el techo de arriba solo topa por TIEMPO (minutos del
          // tiempo meta), nunca por DISTANCIA. Una tirada larga progresiva
          // (parte suave, cierra cerca del ritmo de carrera) puede cubrir más
          // km que la carrera misma con ese mismo presupuesto de minutos, si
          // buena parte del tramo corre más rápido que el ritmo objetivo
          // promedio. No hay ningún entrenador que mande a un atleta a correr
          // MÁS lejos que su carrera, dos semanas antes de correrla.
          //
          // Techo de distancia: nunca más que la carrera (con el mismo
          // recorte para eventos largos que ya tenía el techo de tiempo).
          // Se convierte a minutos con el ritmo Z3 (tempo) -- el más rápido
          // que una tirada larga progresiva toca normalmente -- para que el
          // techo sea conservador sin conocer aún qué plantilla exacta va a
          // elegir elegirSesion() más abajo. Aproximación razonable, no una
          // cifra firmada por el fisiólogo.
          if (umbralSeg > 0 && kmEvento > 0) {
            const techoKm = kmEvento * (kmEvento > 30 ? 0.85 : 1.0);
            const techoMinPorKm = techoKm * (umbralSeg * RITMO_ZONA[3]) / 60;
            // BUG CORREGIDO (ago 2026, con datos reales -- seguía saliendo
            // 22.2km para una carrera de 21.1K tras el primer fix): `dosisSem`
            // es el DOSIS que entra a elegirSesion(), no el total de la
            // sesión -- las plantillas de fondo le suman aparte 16-20' fijos
            // de calentamiento+enfriamiento (ver catalogo.ts, cal()+enf() en
            // cada plantilla "larga*"). El techo de arriba no restaba ese
            // sobrecosto, así que el total real terminaba pasándose por
            // exactamente esos minutos. Se resta el peor caso observado en
            // el catálogo (20') para que el techo sea conservador para
            // cualquier plantilla de fondo, no solo la que se eligió esa vez.
            const OVERHEAD_CAL_ENF_MIN = 20;
            techo = Math.min(techo, Math.max(0, techoMinPorKm - OVERHEAD_CAL_ENF_MIN));
          }
          // El punto de partida es lo que el atleta YA hace, no la semilla de
          // la plantilla: arrancar de 45′ hacía que las primeras semanas
          // cayeran todas en el mínimo de 60′ y salieran idénticas.
          const partida = Math.max(d.dosis, largaActualMin || 0);
          // REDISEÑO (ago 2026, benchmark real contra Runna -- tercer y
          // último intento tras dos rediseños fallidos, ambos con una
          // meseta intermedia que producía semanas IDÉNTICAS: primero el
          // pico se sostenía hasta el filo del taper; después, un "piso
          // pre-taper" del 75% que se sostenía igual varias semanas más).
          // Runna nunca sostiene un valor fijo más de una semana: ni en la
          // subida ni en la bajada. Una sola curva continua, ANCLADA EN
          // DÍAS a la fecha de carrera (mismo principio que numeroSemanaCiclo
          // y factorTaper -- invariante entre corridas):
          //   - Ascenso: desde hoy hasta `diasPico` días antes de la carrera,
          //     interpolación lineal partida -> techo.
          //   - Descenso: desde `diasPico` hasta la carrera, una curva
          //     continua (factorEnVentana, la MISMA forma firmada de
          //     factorTaper, remuestreada sobre esta ventana más ancha) --
          //     sin meseta entre "bajar un poco" y "el taper de verdad".
          const taperSemanas = Math.ceil(TAPER.dias / 7);
          const anteladoPicoSemanas = 2;
          const diasPico = (taperSemanas + anteladoPicoSemanas) * 7;
          const diasRestantesHoy = dec.diasRestantes ?? null;
          const diasRestantesSemana = s.diasRestantes ?? diasRestantesHoy ?? 0;
          if (diasRestantesHoy !== null && diasRestantesHoy > diasPico && diasRestantesSemana > diasPico) {
            const diasTotalAscenso = Math.max(1, diasRestantesHoy - diasPico);
            const diasTranscurridos = Math.max(0, diasRestantesHoy - diasRestantesSemana);
            const t = Math.min(1, diasTranscurridos / diasTotalAscenso);
            dosisSemFondoPreliminar = Math.round(partida + (techo - partida) * t);
            dosisSemFondoPreliminar = Math.max(d.dosis, Math.min(techo, dosisSemFondoPreliminar));
            // Escalón mínimo: sin esto, dos semanas consecutivas caían en el
            // mismo mínimo de plantilla y la tirada no crecía. Escalón
            // variable por posición en el mesociclo: la primera semana tras
            // una descarga sube poco —el cuerpo viene de descansar—, la
            // segunda es la de mayor carga y la tercera consolida. Un 9%
            // fijo producía una rampa plana que no se parece a ningún plan
            // real. SOLO en ascenso: aplicarlo también en el descenso anulaba
            // la bajada con su propio Math.max().
            const pos = ((s.mesocicloSemana - 1) % 4) + 1;
            const paso = pos === 1 ? 0.04 : pos === 2 ? 0.13 : pos === 3 ? 0.08 : 0;
            // BUG CORREGIDO (ago 2026, con datos reales -- semanas 6, 7 y 9
            // del atleta 2 quedaron las tres en exactamente 111', un empate
            // perfecto que no es casualidad): el escalón componía sobre
            // `d.dosis` (un valor FIJO, la dosis de HOY) multiplicado por
            // `paso * (semCarga - 1)` -- semCarga solo crece, nunca se
            // reinicia, así que a partir de cierta semana ese piso YA
            // SUPERABA el techo por sí solo, y `Math.min(techo, ...)`
            // clampeaba TODAS las semanas siguientes al mismo valor exacto
            // hasta que el descenso (más abajo, tras `diasPico`) por fin
            // tomaba el control. El escalón se apoya ahora en la dosis
            // REAL de la semana de ascenso anterior (no en un piso que
            // compone sin límite desde el día 1), así que crece semana a
            // semana sin adelantarse él solo al techo.
            if (semCarga > 1 && dosisFondoAscensoAnterior !== null) {
              dosisSemFondoPreliminar = Math.max(
                dosisSemFondoPreliminar, Math.round(dosisFondoAscensoAnterior * (1 + paso)));
            }
            dosisSemFondoPreliminar = Math.min(techo, dosisSemFondoPreliminar);
            dosisFondoAscensoAnterior = dosisSemFondoPreliminar;
          } else {
            const factor = factorEnVentana(diasRestantesSemana, diasPico);
            dosisSemFondoPreliminar = Math.max(1, Math.round(techo * factor));
          }
        }

        // Ahora sí, con la dosis objetivo de la semana ya calculada (si
        // aplica), se elige el eje.
        let eje: Eje = d.eje;
        if (esFondo) {
          // Si alguno de los dos ejes de la semana es de fondo, ese; si no,
          // durabilidad por defecto. Nunca la base: el domingo es la tirada
          // larga aunque el ranking de esa semana mire a otro lado.
          //
          // BUG CORREGIDO (ago 2026, con datos reales -- confirmado con
          // lectura directa de Firestore, no solo capturas): "resistFatiga"
          // ganaba la tirada larga semana tras semana y SIEMPRE clampeaba a
          // ~118-122 min, sin importar en qué punto de la rampa estuviera el
          // atleta -- sus 3 plantillas (larga-con-ritmo, larga-final-fuerte,
          // larga-ritmo-carrera) son piezas cortas y específicas (simulacros
          // de ritmo de carrera), con techos de 30-60' de dosis + su propio
          // calentamiento fijo, nunca pensadas para cargar el volumen
          // semanal completo del fondo. Comparar contra `largaActualMin` (la
          // capacidad de HOY, fija) no servía: la rampa pide más que eso
          // mucho antes de que el atleta la alcance. Se compara contra la
          // dosis objetivo real de ESTA semana (`dosisSemFondoPreliminar`,
          // calculada arriba) -- en cuanto la rampa ya pide más de lo que
          // esas plantillas pueden honestamente dar, resistFatiga deja de
          // ser candidato para ESTE hueco (su brecha se sigue pudiendo
          // cerrar por otro lado, vía el ranking normal, solo no secuestra
          // la tirada larga).
          const UMBRAL_RESISTFATIGA_FONDO_MIN = 90;
          // BUG CORREGIDO (ago 2026, con datos reales -- semanas 6-7 seguían
          // en 122' con resistFatiga incluso con el gate de arriba ya
          // desplegado): `dosisSemFondoPreliminar` es la DOSIS que entra a
          // elegirSesion(), no la duración TOTAL de la sesión -- la plantilla
          // de durabilidad más simple del catálogo ("larga": cal(10)+enf(8))
          // le suma 18' fijos encima. `largaActualMin`, en cambio, SÍ es una
          // duración total medida (la tirada larga real más reciente del
          // atleta). Comparar una dosis cruda contra un umbral pensado para
          // duración total subestimaba sistemáticamente la demanda real de la
          // semana -- una semana que en la práctica pide ~104-120' de tirada
          // larga total seguía leyendo "86' de dosis" y colándose por debajo
          // del umbral de 90. Se suma el mismo overhead antes de comparar,
          // para que las dos ramas del `??` midan la misma magnitud.
          const OVERHEAD_DURABILIDAD_MIN = 18;
          const totalEstimadoSemana = dosisSemFondoPreliminar !== null
            ? dosisSemFondoPreliminar + OVERHEAD_DURABILIDAD_MIN
            : largaActualMin;
          const resistFatigaSirve = totalEstimadoSemana < UMBRAL_RESISTFATIGA_FONDO_MIN;
          const cand = [s.primario?.eje, s.secundario?.eje]
            .find((e) => e === "durabilidad" || (e === "resistFatiga" && resistFatigaSirve));
          // BUG CORREGIDO (ago 2026, con datos reales -- el gate de arriba
          // seguía sin efecto en semanas donde `d.eje` (el eje ya asignado al
          // hueco antes de esta función, heredado de `fila.eje` en decidir())
          // era resistFatiga: si ninguno de los dos candidatos pasaba el
          // filtro, el fallback devolvía `d.eje` TAL CUAL -- es decir,
          // resistFatiga sin haber pasado por `resistFatigaSirve`. Esa fuga
          // era la causa real del ping-pong durabilidad/resistFatiga y de la
          // meseta cerca del pico (semanas 6-7 en 122', 111' tres semanas
          // seguidas): el eje "ganador" nominal en el ranking semanal se
          // colaba igual aunque no calificara. El único fallback seguro para
          // el hueco de fondo es SIEMPRE durabilidad -- nunca resistFatiga
          // sin pasar el gate, y nunca un eje de calidad (umbral/vo2/...):
          // ninguno de esos sirve para cargar el volumen semanal completo.
          eje = (cand as Eje) || "durabilidad";
        } else if (esCalidad) {
          // Un hueco de calidad solo acepta ejes de calidad. Desde la mitad del
          // ciclo el primario y el secundario son los dos de fondo, y sin este
          // filtro la semana entera salían dos tiradas largas y ningún trabajo
          // de calidad.
          const CALIDAD: Eje[] = ["umbral", "vo2", "velocidad", "economia"];
          const cand = (!yaHuboCalidad ? s.primario?.eje : s.secundario?.eje) as Eje | undefined;
          // Si ni el primario ni el secundario son de calidad —pasa desde la
          // mitad del ciclo, cuando los dos son de fondo— el hueco se queda
          // con umbral. Sin esto la semana salía con dos rodajes y ninguna
          // sesión de calidad.
          eje = (cand && CALIDAD.includes(cand)) ? cand
            : (CALIDAD.includes(d.eje) && d.eje !== "base") ? d.eje : "umbral";
        }

        let dosisSem: number;
        if (dosisSemFondoPreliminar !== null) {
          dosisSem = dosisSemFondoPreliminar;
        } else {
          const acr = ACR_MAX[eje] ?? 1.15;
          // La rampa se aplica sobre las semanas de carga y se amortigua un
          // poco: un 15 % semanal compuesto nueve semanas triplicaría la carga.
          dosisSem = Math.round(d.dosis * Math.pow(1 + (acr - 1) * 0.55, semCarga - 1));
        }
        // La descarga baja la semana entera, no solo la tirada: si la calidad
        // sube mientras el fondo baja, el total se queda igual y la semana de
        // descanso deja de serlo.
        // Reducción de volumen: el taper (afinamiento final) manda sobre la
        // descarga (cada 4 semanas). Se aplica a TODOS los ejes, no solo al
        // fondo: si la calidad se queda plena mientras el fondo baja, la semana
        // de descanso deja de serlo y el atleta no llega fresco a la carrera.

        // Descarga real: la dosis parte de la de referencia del eje y baja
        // fuerte, saltando la interpolación hacia el techo (que la revertía).
        // El fondo baja al 60% (recuperación de verdad); calidad y fácil al
        // 70% (menos volumen, misma intensidad: la calidad conserva su chispa).
        // Descarga y taper reducen igual: el fondo deja de ser durabilidad
        // (que no baja de 60′ y rebota la dosis reducida a su piso) y pasa a un
        // rodaje aeróbico de BASE, que acepta dosis cortas. Rodar suave y menos.
        // La calidad y el fácil bajan al 70% manteniendo la intensidad: la
        // semana conserva su chispa. El taper recorta el fondo más que la
        // descarga de mesociclo (está más cerca de la carrera).
        if (esFondo) {
          if (esDescarga || enTaperReal) eje = "base";
          // El descenso hacia la carrera (ascenso->pico->curva continua,
          // arriba) YA INCLUYE el taper -- reaplicar factorTaper() aquí
          // duplicaría el recorte. Solo la descarga de MESOCICLO (mod-4,
          // fuera del taper) sigue aplicándose aparte: es un recorte
          // periódico independiente de qué tan cerca esté la carrera.
          if (esDescarga && !enTaperReal) dosisSem = Math.round(dosisSem * 0.55);
        } else if (esDescarga || enTaperReal) {
          dosisSem = Math.round(dosisSem * (enTaperReal ? factorTaper(s.diasRestantes ?? 999) : 0.70));
        }
        // La última semana no es una semana de entrenamiento: es la carrera.
        // La tirada se reduce a la mitad y nunca pasa de una hora.
        if (esFondo && (s.diasRestantes ?? 999) <= 7) {
          dosisSem = Math.min(dosisSem, 55);
        }
        const topeDia = esFondo ? topeLargo : topeNormal;
        // En descarga y en taper el tope lo marca la DOSIS, no la agenda: un
        // tope de día holgado dejaba la sesión intacta y la semana de descanso
        // acababa con la misma carga que la anterior.
        let topeSem = (esDescarga || enTaperReal)
          ? Math.min(topeDia, dosisSem + 18)
          : topeDia;
        // BUG CORREGIDO (ago 2026, con datos reales -- seguía saliendo 22km
        // para una carrera de 21.1K, con una plantilla DISTINTA a la que
        // motivó los dos fixes anteriores): el techo de distancia de arriba
        // solo ajustaba `dosisSem`, el "dosis" que entra a elegirSesion(). Pero
        // cada plantilla interpreta "dosis" a su manera y tiene su PROPIO
        // dosisMin/dosisMax -- "larga-ritmo-carrera" (eje resistFatiga, no
        // durabilidad) tiene dosisMax=60 y 62' de calentamiento+enfriamiento+
        // tramos fijos alrededor, así que CUALQUIER dosis >= 60 producía
        // siempre la misma sesión de 122' (62+60), sin importar cuánto
        // hubiera recortado dosisSem antes. El techo de dosisSem nunca viaja
        // más allá de la plantilla que lo recibe.
        //
        // El único freno que SÍ es duro para cualquier plantilla es
        // maxMinSesion -- encajar() lo trunca de verdad (ver catalogo.ts). Se
        // aplica aquí, independiente de si esFondo usó "durabilidad" o
        // "resistFatiga" -- las dos son ejes de fondo/tirada larga y las dos
        // deben respetar la misma distancia máxima. También independiente de
        // metaMin: si no hay tiempo meta (metaMin=0), el bloque de arriba ni
        // se ejecuta, y sin este freno la tirada larga quedaba sin techo de
        // distancia en absoluto.
        if (esFondo && umbralSeg > 0 && kmEvento > 0) {
          const techoKmDuro = kmEvento * (kmEvento > 30 ? 0.85 : 1.0);
          const techoTotalMin = techoKmDuro * (umbralSeg * RITMO_ZONA[3]) / 60;
          topeSem = Math.min(topeSem, Math.round(techoTotalMin));
        }
        // BUG CORREGIDO (ago 2026, con datos reales -- semanas tempranas del
        // ciclo (progreso bajo) mostraban `eje: "resistFatiga"` en la sesión
        // guardada junto a una plantilla de DURABILIDAD como "Carrera
        // negativa": las 3 plantillas de resistFatiga tienen `desdeProgreso`
        // (0.35-0.5) y quedan descartadas por completo al principio del
        // ciclo, así que `elegirSesion(eje, ...)` devolvía null y el
        // fallback de abajo usaba `d.eje` de verdad -- pero el campo `eje`
        // que se guardaba seguía siendo el de la variable `eje` (el que el
        // gate había elegido), nunca el eje real de la plantilla ganadora.
        // Se rastrea con qué eje se ganó de verdad (`ejeUsado`) para que el
        // campo guardado y la explicación coincidan siempre con la
        // plantilla que el atleta realmente recibe.
        let ejeUsado = eje;
        let el = elegirSesion(eje, dosisSem, { ...ctxSem, maxMinSesion: topeSem });
        if (!el) {
          // Sin plantilla para ese eje, se conserva el del hueco: un día con
          // otra sesión es mejor que un día vacío.
          el = elegirSesion(d.eje, dosisSem, { ...ctxSem, maxMinSesion: topeSem });
          ejeUsado = d.eje;
        }
        // BUG CORREGIDO (ago 2026, con datos reales -- CUATRO intentos previos
        // de topar la distancia por adelantado (dosisSem, resta de cal+enf,
        // maxMinSesion) seguían fallando por plantillas distintas cada vez:
        // cada una interpreta "dosis" y agrega minutos fijos a su manera, y
        // adivinar el resultado ANTES de saber qué plantilla gana es
        // exactamente eso -- adivinar. Se deja de adivinar: se MIDE la
        // distancia real de la sesión que el motor ya eligió (con su mezcla
        // real de zonas) y, si se pasa de la carrera, se recorta -- sin
        // importar cuál plantilla ganó ni qué truco interno tenga. Esta es la
        // única verificación que no depende de conocer el catálogo por
        // adelantado, así que es la que de verdad no debería volver a fallar.
        if (el && esFondo && umbralSeg > 0 && kmEvento > 0) {
          const techoKmDuro = kmEvento * (kmEvento > 30 ? 0.85 : 1.0);
          const kmReal = kmDeSesion(el.pasos, umbralSeg, confETP);
          if (kmReal > techoKmDuro) {
            const factor = techoKmDuro / kmReal;
            // Solo se recortan los tramos "principal" (el trabajo de verdad);
            // calentamiento y enfriamiento se dejan como los puso la
            // plantilla -- recortarlos no reduce distancia de forma
            // significativa y sí quita la transición segura.
            el.pasos = el.pasos.map((p) =>
              p.tipo === "principal" ? { ...p, min: Math.max(1, Math.round(p.min * factor)) } : p);
            el.minTotales = Math.round(duracion(el.pasos));
          }
        }
        if (!el) {
          // Sin plantilla nueva se conserva la sesión, pero no su frase: decir
          // «quedan 58 días» en la semana de la carrera es peor que no decir
          // nada.
          return { ...d, explicacion: null };
        }
        return {
          ...d, eje: ejeUsado, dosis: dosisSem,
          // La medición es de esta semana, no de todas: sin esto salía un test
          // de calibración cada viernes durante tres meses.
          observacion: false,
          sesion: {
            id: el.plantilla.id, nombre: el.plantilla.nombre,
            pasos: el.pasos, minTotales: el.minTotales,
            firma: firmaEstructura(el.pasos),
          },
          explicacion: explicar(ejeUsado, el, {
            diasSinEstimulo: null,
            brecha: (ejeUsado === s.primario?.eje) ? s.primario.brecha : 0,
            diasRestantes: s.diasRestantes,
            enTaper: !!s.enTaper,
            readiness: 0,
          }),
        };
      });

      // Las colocaciones vienen ordenadas por día y las embebidas pueden haber
      // quedado en medio, así que el eje nuevo se asigna solo a las propias:
      // mapear sobre la lista completa por índice corría los ejes un puesto y
      // el fondo acababa en un día de entre semana.
      let k = 0;
      const semSem = {
        colocaciones: dec.semana.colocaciones.map((c: any) =>
          c.embebida ? c : { ...c, eje: decSem[k++]?.eje ?? c.eje }),
      };
      volcar(semSem, decSem, s.semana - 1, s.semana, s.mesocicloSemana);

      // Sustituir la tirada larga por la carrera de preparación, SI la hay
      // esta semana. Va DESPUÉS de `volcar` a propósito: escribe sobre el
      // mismo documento del día de fondo y gana, porque el batch aplica los
      // `set(..., {merge:true}) en orden -- el último escrito manda en los
      // campos que ambos tocan.
      if (prepEstaSemana) {
        const colocPropias = (dec.semana.colocaciones as any[]).filter((c) => !c.embebida);
        const idxFondo = dEje.findIndex((d: any) => d.hueco === "fondo");
        const diaFondo = idxFondo >= 0 ? colocPropias[idxFondo]?.dia : null;
        if (diaFondo !== null && diaFondo !== undefined) {
          const fPrepDate = new Date(lunSemanaS);
          fPrepDate.setUTCDate(lunSemanaS.getUTCDate() + diaFondo);
          const fPrep = fPrepDate.toISOString().slice(0, 10);
          // Ritmo por distancia: una carrera de preparación corta se corre
          // más rápida que el ritmo umbral -- 5K ronda el 97% de IR umbral,
          // 10K ronda el umbral mismo (referencias de campo estándar, no
          // firmadas por el fisiólogo -- ver trainiq-physiology). Sin esto
          // saldría al ritmo lento de una tirada larga, que no es lo que un
          // atleta corre en una carrera real de esa distancia.
          const paceBase = umbralSeg > 0
            ? Math.round(umbralSeg * (prepEstaSemana.distanciaKm <= 6 ? 0.97 : 1.00))
            : null;
          const durPrep = paceBase
            ? Math.round((paceBase * prepEstaSemana.distanciaKm) / 60)
            : Math.round(prepEstaSemana.distanciaKm * 5.5);   // sin umbral: estimado conservador
          escribirFija(fPrep, s.semana, "carrera",
            prepEstaSemana.nombre ? `Carrera de preparación · ${prepEstaSemana.nombre}` : "Carrera de preparación",
            durPrep, 3, true,
            prepEstaSemana.enfoque === "esfuerzo"
              ? "tu carrera de preparación: corre a tope, y toca recuperar de verdad después"
              : "carrera de preparación a ritmo controlado: es un estímulo más, no una prueba máxima",
            paceBase ?? undefined);
        }
      }
    }
  }

  lote.set(db.doc(`users/${uid}/planConfig/current`),
    { motorV3: true, motorV3Desde: Date.now(),
      ...(proy?.cobertura ? { cobertura: proy.cobertura, conUnDiaMas: proy.conUnDiaMas } : {}) },
    { merge: true });

  // --- LIMPIEZA DE HUERFANAS (fix de raiz) ---
  // merge:true nunca borra las sesiones futuras que esta generacion ya no
  // produce; quedaban huerfanas que descuadran el render y meten sesiones
  // obsoletas (p. ej. una calidad en la semana de carrera). Se borran las
  // futuras que NO estan en el plan nuevo, protegiendo SIEMPRE lo inmutable:
  // ejecutadas, saltadas, con ejecucion emparejada, movidas a mano y extras.
  const fechasNuevas = new Set(escritas);
  try {
    const futuras = await db.collection(`users/${uid}/sessions`).where("fecha", ">=", hoyISO).get();
    const borrado = db.batch();
    let borradas = 0;
    futuras.forEach((d) => {
      const sf = d.data() as any;
      const protegida = sf.estado === "ejecutada" || sf.estado === "saltada" || sf.ejecucion
        || sf.movidoManual === true || sf.origen === "extra";
      if (protegida) return;
      if (fechasNuevas.has(d.id)) return;
      borrado.delete(d.ref); borradas++;
    });
    if (borradas > 0) await borrado.commit();
  } catch (e) { /* la limpieza no debe tumbar la generacion */ }

  for (let i = 0; i < pendientes.length; i += 400) {
    const b = db.batch();
    for (const p of pendientes.slice(i, i + 400)) b.set(p.ref, p.data, { merge: true });
    await b.commit();
  }

  return { ok: true, escritas, semanas: proy?.semanas?.length ?? 1, escrituras: pendientes.length };
}

/**
 * Reescribe el plan de TODOS los atletas desde cero.
 *
 * Las sesiones guardadas conservan el formato con el que se escribieron, así
 * que después de cambiar el motor arrastran datos viejos —protocolos vacíos,
 * familias mal puestas, dosis que no progresan— hasta que alguien las
 * regenera. Esto borra las futuras y las vuelve a escribir con la versión
 * actual, para que ningún atleta se quede atrás.
 *
 * No toca el pasado ni nada ejecutado.
 */
export const regenerarTodos = onCall({ timeoutSeconds: 540, memory: "1GiB" }, async (req) => {
  await assertAdmin(req.auth?.uid);
  const hoy = hoyLocal();
  const refs = await db.collection("users").listDocuments();

  const out: { uid: string; ok: boolean; borradas?: number; escritas?: number; motivo?: string }[] = [];

  for (const ref of refs) {
    const uid = ref.id;
    try {
      const cfg = (await ref.collection("planConfig").doc("current").get()).data() as any;
      if (!cfg?.objetivo) { out.push({ uid, ok: false, motivo: "sin objetivo" }); continue; }

      // Fuera lo futuro no ejecutado: si no, quedan sesiones huérfanas de días
      // que el motor nuevo ya no usa.
      const viejas = await ref.collection("sessions").where("fecha", ">=", hoy).get();
      const lote = db.batch();
      let borradas = 0;
      viejas.forEach((d) => {
        const s = d.data() as any;
        // Regla de oro: nunca se borra lo ejecutado, lo saltado, ni lo que ya
        // tiene una ejecucion emparejada (aunque su estado no sea "ejecutada",
        // como una sesion a medio emparejar). Su historia es inmutable.
        if (s.estado === "ejecutada" || s.estado === "saltada" || s.ejecucion) return;
        lote.delete(d.ref); borradas++;
      });
      await lote.commit();

      const r: any = await escribirPlanV3(uid);
      out.push({ uid, ok: !!r?.ok, borradas, escritas: r?.escritas?.length ?? 0 });
    } catch (e: any) {
      out.push({ uid, ok: false, motivo: e?.message || "error" });
    }
  }

  return { ok: true, atletas: out };
});

/**
 * El propio atleta regenera su plan.
 *
 * Es el mismo motor que corre solo al entrenar o al cambiar el objetivo; este
 * botón existe para cuando el atleta quiere forzarlo. No pasa por la consola:
 * el plan es suyo y la administración solo mira.
 */
export const regenerarMiPlan = onCall({ timeoutSeconds: 300, memory: "512MiB" }, async (req) => {
  const uid = req.auth?.uid;
  if (!uid) throw new HttpsError("unauthenticated", "Requiere sesion");
  return escribirPlanV3(uid);
});

/** Capa de autorización. La escritura vive en `escribirPlanV3`. */
export const activarV3 = onCall({ timeoutSeconds: 300, memory: "512MiB" }, async (req) => {
  await assertAdmin(req.auth?.uid);
  const uid = String(req.data?.uid || "");
  if (!uid) throw new HttpsError("invalid-argument", "Falta uid");
  return escribirPlanV3(uid);
});

/** Redacta los pasos de un tramo como los leería un entrenador en voz alta. */
function textoPaso(pasos: any[], tipo: string): string | null {
  const ps = pasos.filter((p) => p.tipo === tipo);
  if (!ps.length) return null;
  return ps.map((p) => {
    const dur = p.min < 1 ? `${Math.round(p.min * 60)} s`
      : p.min < 2 ? `${Math.round(p.min * 60)} s`
      : `${Math.round(p.min)} min`;
    const reps = (p.reps || 1) > 1 ? `${p.reps} × ` : "";
    const rec = p.recuperacionMin
      ? ` recuperando ${p.recuperacionMin < 1 ? Math.round(p.recuperacionMin * 60) + " s" : p.recuperacionMin + " min"}`
      : "";
    return `${reps}${dur} en Z${p.zona}${rec}${p.nota ? " · " + p.nota : ""}`;
  }).join(". ");
}

/** Zona que resume la sesión, en el formato que muestra la app. */
function zonaResumen(pasos: any[]): string {
  const zs = pasos.filter((p) => p.tipo === "principal").map((p) => p.zona);
  if (!zs.length) return "Z2";
  const min = Math.min(...zs), max = Math.max(...zs);
  return min === max ? `Z${min}` : `Z${min}-Z${max}`;
}

/**
 * Familia de la app a partir de la plantilla concreta.
 *
 * La marca la SESIÓN, no el eje: unas cuestas para economía son cuestas, no
 * fuerza. Y los nombres son los que la app ya conoce, porque de ahí salen el
 * color del punto y la etiqueta.
 */
const FAMILIA_POR_SESION: Record<string, string> = {
  "rodaje": "facil", "rodaje-strides": "facil",
  "larga": "largo", "larga-progresiva": "largo",
  "larga-con-ritmo": "largo", "larga-final-fuerte": "largo",
  "tempo-continuo": "tempo", "tempo-partido": "tempo", "cruise": "tempo",
  "progresivo": "facil", "ritmo-objetivo": "tempo",
  "vo2-largos": "intervalos", "vo2-cortos": "intervalos",
  "vo2-fraccionado": "intervalos", "fartlek": "intervalos",
  "series-cortas": "intervalos", "strides": "intervalos",
  "cuestas-cortas": "cuestas", "cuestas-medias": "cuestas", "cuestas-largas": "cuestas",
  "tecnica": "facil",
};

/** Respaldo por eje, por si apareciera una plantilla sin mapear. */
const FAMILIA: Record<Eje, string> = {
  base: "facil", economia: "facil", velocidad: "intervalos",
  umbral: "tempo", vo2: "intervalos", durabilidad: "largo", resistFatiga: "largo",
};

/** Revierte al motor antiguo. No borra nada ejecutado. */
export const desactivarV3 = onCall(async (req) => {
  await assertAdmin(req.auth?.uid);
  const uid = String(req.data?.uid || "");
  if (!uid) throw new HttpsError("invalid-argument", "Falta uid");

  const hoy = hoyLocal();
  const snap = await db.collection(`users/${uid}/sessions`)
    .where("fecha", ">=", hoy).get();

  const lote = db.batch();
  let n = 0;
  snap.forEach((d) => {
    const s = d.data() as any;
    // Regla de oro: no se borra lo ejecutado, saltado ni con ejecucion emparejada.
    if (s.motor === "v3" && s.estado !== "ejecutada" && s.estado !== "saltada" && !s.ejecucion) { lote.delete(d.ref); n++; }
  });
  lote.set(db.doc(`users/${uid}/planConfig/current`), { motorV3: false }, { merge: true });
  await lote.commit();

  return { ok: true, borradas: n };
});

/** Lo ya calculado, sin recomputar. */
/**
 * "Por qué tu plan prioriza esto" — la versión del atleta. Reusa la MISMA
 * decisión que ya escribe su plan real (calcularSombra -> escribirPlanV3):
 * no se recalcula nada distinto, solo se traduce a lenguaje llano (ver
 * miEnfoque.ts). Self-service: siempre sobre el propio uid, nunca uno ajeno.
 */
export const miEnfoqueActual = onCall(async (req) => {
  const uid = req.auth?.uid;
  if (!uid) throw new HttpsError("unauthenticated", "Requiere sesion");
  await assertBeta(uid);

  const dec: any = await calcularSombra(uid);
  if (!dec?.ok) return { ok: false, motivo: dec?.motivo || "sin-datos" };

  const rankingSimple = (dec.ranking || []).map((r: FilaRanking) => ({ eje: r.eje, prioridad: r.prioridad }));
  const porqueTop = dec.ranking?.[0]?.porque ?? null;
  const enfoque = explicarEnfoque(rankingSimple, porqueTop);

  return { ok: true, enfoque };
});

export const leerSombra = onCall(async (req) => {
  await assertAdmin(req.auth?.uid);
  const uid = String(req.data?.uid || "");
  if (!uid) throw new HttpsError("invalid-argument", "Falta uid");
  // Una decisión por semana: son pocas, así que se ordenan en memoria y se
  // evita el índice que exige orderBy descendente por id.
  const snap = await db.collection(`users/${uid}/sombra`).get();
  if (snap.empty) return { ok: true, decision: null };
  const ult = snap.docs.slice().sort((a, b) => (a.id < b.id ? 1 : -1))[0];
  return { ok: true, decision: ult.data() };
});

/**
 * El juicio del entrenador sobre una decisión en sombra.
 *
 * Es lo que convertirá la conmutación en un dato y no en un recuerdo: cuatro
 * semanas seguidas de acuerdo sobre tres atletas distintos.
 */
export const juzgarSombra = onCall(async (req) => {
  await assertAdmin(req.auth?.uid);
  const uid = String(req.data?.uid || "");
  const semana = String(req.data?.semana || "");
  const juicio = String(req.data?.juicio || "");
  if (!uid || !semana || !["mejor", "igual", "peor"].includes(juicio)) {
    throw new HttpsError("invalid-argument", "Faltan datos");
  }
  await db.doc(`users/${uid}/sombra/${semana}`).set({
    juicio, juicioAt: Date.now(), nota: String(req.data?.nota || "").slice(0, 500) || null,
  }, { merge: true });
  return { ok: true };
});
