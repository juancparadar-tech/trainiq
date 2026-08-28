/**
 * CATÁLOGO DE SESIONES — de una dosis a un entreno de verdad
 * ---------------------------------------------------------------------------
 * El motor dice «eje umbral, 35 minutos». Este módulo decide si eso son
 * 2 × 15', 4 × 8' o un tempo continuo de 30', y escribe la estructura con sus
 * ritmos. Es la pieza que separa un plan correcto de un plan que parece escrito
 * por alguien.
 *
 * TRES DECISIONES DE DISEÑO
 *
 * 1. Las plantillas NO llevan minutos fijos. Reciben la dosis del motor y se
 *    construyen alrededor de ella. Una plantilla con «4 × 8'» escrito a mano
 *    obligaría al motor a redondear su decisión a lo que hay en el catálogo, y
 *    entonces manda el catálogo y no la fisiología.
 *
 * 2. Los ritmos se expresan como zona, no como segundos por kilómetro. El
 *    cálculo de ritmos ya existe en el planner a partir del ETP; duplicarlo
 *    aquí garantizaría que los dos se separen con el tiempo.
 *
 * 3. La elección entre plantillas que sirven igual la decide, por este orden:
 *    lo que NO se hizo hace poco, el momento del ciclo y el readiness. Repetir
 *    la misma sesión cada semana es lo que hace que un plan se sienta
 *    automático aunque los números sean correctos.
 *
 * Ubicación: functions/src/catalogo.ts
 */

import { Eje } from "./perfil";

export interface Paso {
  tipo: "calentamiento" | "principal" | "recuperacion" | "enfriamiento";
  min: number;
  zona: 1 | 2 | 3 | 4 | 5;
  /** Repeticiones del bloque. Solo en pasos principales con recuperación. */
  reps?: number;
  /** Minutos de trote suave entre repeticiones. */
  recuperacionMin?: number;
  nota?: string;
  /**
   * Sesgo DENTRO de la misma zona (coach, ago 2026): "el direccionamiento
   * fisiológico es que se trabaje en zona 2, lo que se podría ajustar son
   * los ritmos". Sin esto, dos pasos con la misma `zona` producen el MISMO
   * rango de ritmo (ver motorV3.ts, paceDe/banda ±3%) — imposible expresar
   * "segunda mitad más rápida" de un negative split sin subir de zona.
   * "lento" toma la mitad lenta de la banda de la zona, "rapido" la mitad
   * rápida. Sin sesgo, se usa la banda completa de siempre (sin cambios).
   */
  sesgo?: "lento" | "rapido";
}

export interface Plantilla {
  id: string;
  eje: Eje;
  nombre: string;
  /** Cómo se le explica al atleta en una línea. */
  intencion: string;
  estimulo: number;      // 0–10
  coste: number;         // 0–10, fatiga residual
  persistencia: number;  // 0–10, cuánto dura el efecto
  /** 0–10 · cuánta evidencia produce sobre el eje. Por defecto, poca. */
  observacion?: number;
  dosisMin: number;      // minutos del eje que puede expresar
  dosisMax: number;
  /** Solo a partir de este momento del ciclo (0–1). */
  desdeProgreso?: number;
  /** No usar por encima de este progreso. */
  hastaProgreso?: number;
  construir: (dosis: number, ctx: Contexto) => Paso[];
}

export interface Contexto {
  progreso: number;            // 0–1 del ciclo
  enTaper: boolean;
  readiness: number;           // TSB
  ritmoObjetivoSeg?: number | null;
  /** Ids de plantilla usados en las últimas tres semanas, del más reciente al más antiguo. */
  recientes: string[];
  /**
   * Firmas de ESTRUCTURA de esas mismas sesiones, en el mismo orden.
   * Ver `firmaEstructura`: es lo que de verdad se penaliza.
   */
  estructurasRecientes?: string[];
  /** 21K, 10K, 42K, 5K o BASE. Decide la preferencia entre variantes de cuesta. */
  evento?: string;
  /** Minutos máximos que el atleta tiene ese día, calentamiento incluido. */
  maxMinSesion?: number;
  /** Perfil del atleta: gobierna cuánta recuperación necesita entre bloques. */
  perfil?: string;
}

/**
 * Firma de una sesión: repeticiones × minutos × zona de sus pasos principales.
 *
 * Penalizar por id de plantilla castigaba una progresión legítima: 2×8 → 3×8 →
 * 2×12 es el mismo «tempo partido» tres semanas seguidas, pero es exactamente
 * lo que un entrenador hace para progresar una carga. Lo que aburre y no
 * progresa es repetir la MISMA estructura, y eso es lo que ahora se mide.
 */
export function firmaEstructura(pasos: Paso[]): string {
  return pasos
    .filter((p) => p.tipo === "principal")
    .map((p) => (p.reps || 1) + "x" + p.min + "z" + p.zona)
    .join("+");
}


/**
 * Escoge una forma de pirámide entre varias válidas, según la semana.
 *
 * Todas reparten la misma dosis; lo que cambia es cómo. Que el motor alterne
 * 3-5-7-5-3 con 4-6-8-6-4 es lo que separa construir de copiar una receta. La
 * elección es determinista: la misma semana da siempre la misma forma, así el
 * plan no cambia al recargar.
 */
function formaPiramide(ctx: Contexto): number[] {
  const FORMAS = [[3,5,7,5,3], [4,6,8,6,4], [5,6,8,6,5], [3,6,8,6,3], [4,5,7,5,4]];
  return FORMAS[Math.round((ctx.progreso || 0) * 40) % FORMAS.length];
}

/** Lo mismo para la escalera de VO₂: sube y baja, pero no siempre igual. */
function formaEscalera(ctx: Contexto): number[] {
  const FORMAS = [[1,2,3,2,1], [1,2,3,3,2], [2,3,4,3,2], [1,3,4,3,1]];
  return FORMAS[Math.round((ctx.progreso || 0) * 40) % FORMAS.length];
}

/** Nivel del atleta a factor de recuperación: menos nivel, más descanso. */
const REC_POR_NIVEL: Record<string, number> = {
  muyPrincipiante: 1.4,
  principiante: 1.2,
  intermedio: 1.0,
  avanzado: 0.85,
  altoRendimiento: 0.7,
};

/**
 * Recuperación ajustada al atleta, redondeada a medio minuto para que sea
 * legible en el reloj.
 */
function rec(base: number, ctx: Contexto): number {
  const f = REC_POR_NIVEL[ctx.perfil || "intermedio"] ?? 1;
  return Math.max(0.5, Math.round(base * f * 2) / 2);
}

/**
 * Calentamiento variable.
 *
 * El mínimo lo marca la intensidad de la sesión —a Z5 no se entra en frío— y
 * dentro de ese mínimo se varía unos minutos según la semana, para que dos
 * sesiones iguales no lo sean del todo. La variación es determinista: la misma
 * semana produce siempre el mismo calentamiento.
 */
function calVar(zonaMax: number, ctx: Contexto): Paso {
  const base = zonaMax >= 5 ? 16 : zonaMax >= 4 ? 13 : zonaMax >= 3 ? 11 : 8;
  // La semana del ciclo, no el porcentaje: el progreso avanza en saltos de
  // 1/n y multiplicarlo por 100 daba siempre el mismo resto.
  const semana = Math.round((ctx.progreso || 0) * 40);
  const delta = [0, 2, -1, 3, 1, -2, 2][semana % 7];
  return { tipo: "calentamiento", min: Math.max(6, base + delta), zona: 2 };
}

const cal = (min: number): Paso =>
  ({ tipo: "calentamiento", min, zona: 2 });
const enf = (min: number): Paso =>
  ({ tipo: "enfriamiento", min, zona: 1 });

/** Reparte una dosis en repeticiones de tamaño razonable, sin decimales feos. */
function repartir(dosis: number, minBloque: number, maxBloque: number): { reps: number; min: number } {
  // Se busca el número de repeticiones que deja el bloque más cerca del centro
  // del rango: 35' en bloques de 6 a 15 sale 3 × 12 y no 5 × 7.
  const centro = (minBloque + maxBloque) / 2;
  let mejor = { reps: 1, min: dosis, error: Infinity };
  for (let reps = 1; reps <= 10; reps++) {
    const min = Math.round(dosis / reps);
    if (min < minBloque || min > maxBloque) continue;
    const error = Math.abs(min - centro);
    if (error < mejor.error) mejor = { reps, min, error };
  }
  if (mejor.error === Infinity) {
    const reps = Math.max(1, Math.round(dosis / centro));
    return { reps, min: Math.round(dosis / reps) };
  }
  return { reps: mejor.reps, min: mejor.min };
}

/* ------------------------------------------------------------------ *
 * Plantillas
 * ------------------------------------------------------------------ */

export const CATALOGO: Plantilla[] = [
  /* --- Umbral --- */
  {
    id: "tempo-continuo",
    eje: "umbral",
    nombre: "Tempo continuo",
    intencion: "sostener el esfuerzo sin romperte, que es de lo que va una media",
    estimulo: 8, coste: 5, persistencia: 4, observacion: 7,
    dosisMin: 15, dosisMax: 40,
    construir: (d) => {
      // Por encima de la media hora, un bloque único se hace mentalmente muy
      // largo y el atleta afloja. Se parte en dos con una recuperación mínima:
      // el estímulo fisiológico es el mismo y la sesión se completa entera.
      if (d > 32) {
        const min = Math.round(d / 2);
        return [cal(15),
          { tipo: "principal", min, zona: 3, reps: 2, recuperacionMin: 2 },
          enf(10)];
      }
      return [cal(15), { tipo: "principal", min: d, zona: 3 }, enf(10)];
    },
  },
  {
    id: "tempo-partido",
    eje: "umbral",
    // El id se queda igual (es la clave usada en FAMILIA_POR_SESION en
    // motorV3.ts y en el histórico de sesiones ya escritas), pero el nombre
    // visible se corrige: prescribe zona 4, que la propia tabla "Tus zonas
    // de ritmo" llama "Umbral", no "Tempo" (eso es zona 3). Llamarlo
    // "Tempo partido" contradecía su propia zona e intención ("acumular
    // tiempo en umbral").
    nombre: "Umbral partido",
    intencion: "acumular tiempo en umbral con menos desgaste que de una carrera larga",
    estimulo: 8, coste: 4, persistencia: 4, observacion: 5,
    dosisMin: 20, dosisMax: 45,
    construir: (d, ctx) => {
      const { reps, min } = repartir(d, 8, 15);
      // La recuperación crece con el bloque: 3' tras uno de 9' es holgado y
      // tras uno de 18' se queda corto. Un valor fijo convierte la misma
      // plantilla en dos sesiones muy distintas según la dosis.
      const r = min <= 10 ? 2 : min <= 15 ? 3 : 4;
      return [calVar(4, ctx),
        { tipo: "principal", min, zona: 4, reps, recuperacionMin: rec(r, ctx) },
        enf(10)];
    },
  },
  {
    id: "cruise",
    eje: "umbral",
    nombre: "Intervalos de crucero",
    intencion: "tocar el umbral varias veces con recuperaciones muy cortas",
    estimulo: 9, coste: 6, persistencia: 4, observacion: 6,
    dosisMin: 18, dosisMax: 40,
    construir: (d, ctx) => {
      const { reps, min } = repartir(d, 4, 8);
      // Un cuarto del bloque: lo que mantiene el carácter de «crucero» —poca
      // recuperación— sin que un bloque de 8' se recupere igual que uno de 4'.
      const r = Math.round(min * 0.25 * 2) / 2;
      return [calVar(4, ctx),
        { tipo: "principal", min, zona: 4, reps, recuperacionMin: rec(Math.max(1, r), ctx) },
        enf(10)];
    },
  },
  {
    id: "progresivo",
    eje: "base",
    nombre: "Carrera fácil progresiva",
    intencion: "terminar más rápido de lo que empezaste, como el día de la carrera",
    estimulo: 7, coste: 4, persistencia: 4, observacion: 4,
    dosisMin: 12, dosisMax: 30,
    desdeProgreso: 0.5,
    construir: (d) => [cal(10),
      { tipo: "principal", min: Math.round(d * 0.6), zona: 2 },
      { tipo: "principal", min: Math.round(d * 0.4), zona: 3, nota: "subiendo al final" },
      enf(8)],
  },

  {
    id: "ritmo-objetivo",
    eje: "umbral",
    nombre: "Bloques a ritmo objetivo",
    intencion: "aprender a qué se siente el ritmo con el que quieres cruzar la meta",
    estimulo: 9, coste: 6, persistencia: 6, observacion: 7,
    dosisMin: 20, dosisMax: 50,
    desdeProgreso: 0.35,
    construir: (d, ctx) => {
      const { reps, min } = repartir(d, 10, 20);
      return [cal(15),
        { tipo: "principal", min, zona: 3, reps, recuperacionMin: 3,
          nota: ctx.ritmoObjetivoSeg
            ? "exactamente a ritmo de carrera, ni un segundo más rápido"
            : "a ritmo de carrera" },
        enf(10)];
    },
  },

  /* --- VO₂ --- */
  {
    id: "vo2-fraccionado",
    eje: "vo2",
    nombre: "Intervalos fraccionados",
    intencion: "mucho tiempo cerca del techo aeróbico sin acumular lactato",
    estimulo: 9, coste: 6, persistencia: 3, observacion: 4,
    dosisMin: 8, dosisMax: 20,
    construir: (d, ctx) => {
      // Bloques de 30 s con 30 s de trote: el pulso apenas baja entre
      // repeticiones, así que se acumula tiempo alto con poca fatiga.
      const reps = Math.max(10, Math.round(d / 0.5));
      return [calVar(5, ctx),
        { tipo: "principal", min: 0.5, zona: 5, reps, recuperacionMin: 0.5,
          nota: "30 s fuerte, 30 s trotando, sin parar" },
        enf(12)];
    },
  },
  {
    id: "fartlek",
    eje: "vo2",
    nombre: "Fartlek estructurado",
    intencion: "trabajo duro con la cabeza más ligera que en una pista",
    estimulo: 8, coste: 6, persistencia: 3, observacion: 3,
    dosisMin: 6, dosisMax: 20,
    hastaProgreso: 0.75,
    construir: (d, ctx) => {
      const { reps, min } = repartir(d, 1, 3);
      return [calVar(5, ctx),
        { tipo: "principal", min, zona: 5, reps, recuperacionMin: min,
          nota: "por sensación, sin mirar el reloj a cada paso" },
        enf(10)];
    },
  },
  {
    id: "vo2-largos",
    eje: "vo2",
    nombre: "Intervalos largos",
    intencion: "subir el techo aeróbico con repeticiones de tres a cinco minutos",
    estimulo: 10, coste: 9, persistencia: 3, observacion: 8,
    dosisMin: 8, dosisMax: 24,
    construir: (d, ctx) => {
      const { reps, min } = repartir(d, 3, 5);
      return [calVar(5, ctx),
        { tipo: "principal", min, zona: 5, reps, recuperacionMin: rec(Math.max(2, min - 1), ctx) },
        enf(12)];
    },
  },
  {
    id: "vo2-cortos",
    eje: "vo2",
    nombre: "Intervalos cortos",
    intencion: "mismo estímulo con menos fatiga acumulada",
    estimulo: 9, coste: 7, persistencia: 3, observacion: 5,
    dosisMin: 6, dosisMax: 18,
    construir: (d, ctx) => {
      const { reps, min } = repartir(d, 1, 2);
      return [calVar(5, ctx),
        { tipo: "principal", min, zona: 5, reps, recuperacionMin: 1 },
        enf(12)];
    },
  },

  /* --- Base --- */
  {
    id: "rodaje",
    eje: "base",
    nombre: "Carrera fácil",
    intencion: "construir motor sin dejar fatiga",
    estimulo: 3, coste: 2, persistencia: 5, observacion: 2,
    dosisMin: 25, dosisMax: 90,
    construir: (d) => [cal(8), { tipo: "principal", min: d, zona: 2 }, enf(5)],
  },
  {
    id: "rodaje-strides",
    eje: "base",
    nombre: "Carrera con progresiones",
    intencion: "rodar fácil y recordarle a las piernas cómo se corre rápido",
    estimulo: 4, coste: 2, persistencia: 5, observacion: 3,
    dosisMin: 30, dosisMax: 80,
    construir: (d) => [
      cal(8),
      { tipo: "principal", min: d, zona: 2 },
      { tipo: "principal", min: 1, zona: 5, reps: 5, recuperacionMin: 1,
        nota: "progresiones de 20 s, sin forzar" },
      enf(5),
    ],
  },

  /* --- Durabilidad ---
   * Objetivo de la familia (coach, ago 2026): construir BASE aeróbica, con
   * MATICES de ritmo de carrera -- no un tempo largo disfrazado de rodaje.
   * Por eso el tramo en zona 3 de "progresiva" y "escalonada" se recortó de
   * 25-30% a 15%: un matiz real es el remate final corto, no un tercio de
   * la sesión. "negativa" y "larga" no tienen zona 3 en absoluto -- ya
   * cumplían el principio de por sí. "ondulada" se dejó igual: su zona 3 es
   * intermitente (6′ on/off, no un bloque continuo) y su función es otra
   * (cambiar de ritmo sin parar, no acumular tiempo en umbral).
   */
  {
    id: "larga",
    eje: "durabilidad",
    nombre: "Carrera larga",
    intencion: "enseñarle al cuerpo a sostener el tiempo que dura tu carrera",
    estimulo: 9, coste: 8, persistencia: 8, observacion: 8,
    dosisMin: 60, dosisMax: 165,
    construir: (d) => [cal(10), { tipo: "principal", min: d, zona: 2 }, enf(8)],
  },

  {
    id: "larga-progresiva",
    eje: "durabilidad",
    nombre: "Carrera larga progresiva",
    intencion: "acabar la carrera más rápido de lo que la empezaste",
    estimulo: 9, coste: 7, persistencia: 8, observacion: 8,
    dosisMin: 70, dosisMax: 150,
    desdeProgreso: 0.3,
    construir: (d) => [
      cal(8),
      { tipo: "principal", min: Math.round(d * 0.4), zona: 2, sesgo: "lento", nota: "muy suave, sin prisa" },
      { tipo: "principal", min: Math.round(d * 0.45), zona: 2, sesgo: "rapido", nota: "un punto por encima" },
      { tipo: "principal", min: Math.round(d * 0.15), zona: 3, nota: "cómodo pero exigente" },
      enf(8),
    ],
  },

  /* --- Resistencia a la fatiga --- */
  {
    id: "larga-con-ritmo",
    eje: "resistFatiga",
    nombre: "Carrera con bloques a ritmo",
    intencion: "correr a ritmo objetivo cuando ya llevas piernas cansadas",
    estimulo: 9, coste: 8, persistencia: 5, observacion: 9,
    dosisMin: 15, dosisMax: 45,
    desdeProgreso: 0.35,
    construir: (d, ctx) => {
      const { reps, min } = repartir(d, 8, 20);
      return [
        cal(10),
        { tipo: "principal", min: 45, zona: 2, nota: "primera parte tranquila" },
        { tipo: "principal", min, zona: 3, reps, recuperacionMin: 5,
          nota: ctx.ritmoObjetivoSeg ? "a ritmo de carrera" : undefined },
        enf(10),
      ];
    },
  },
  {
    id: "larga-final-fuerte",
    eje: "resistFatiga",
    nombre: "Carrera con final fuerte",
    intencion: "acabar fuerte, que es donde se decide la carrera",
    estimulo: 9, coste: 8, persistencia: 5, observacion: 7,
    dosisMin: 12, dosisMax: 30,
    desdeProgreso: 0.5,
    construir: (d) => [
      cal(10),
      { tipo: "principal", min: 55, zona: 2 },
      { tipo: "principal", min: d, zona: 3, nota: "sin bajar el ritmo hasta el final" },
      enf(8),
    ],
  },

  /* --- Velocidad --- */
  {
    id: "strides",
    eje: "velocidad",
    nombre: "Progresiones",
    intencion: "mantener la coordinación, sin que cueste recuperación",
    estimulo: 3, coste: 1, persistencia: 3, observacion: 3,
    dosisMin: 0.5, dosisMax: 3,
    construir: (d) => [
      { tipo: "principal", min: 0.33, zona: 5,
        reps: Math.max(4, Math.round(d / 0.33)), recuperacionMin: 1,
        nota: "20 s en progresión, recuperando andando" },
    ],
  },
  {
    id: "series-cortas",
    eje: "velocidad",
    nombre: "Series cortas",
    intencion: "trabajar la velocidad pura y el reclutamiento",
    estimulo: 8, coste: 6, persistencia: 3, observacion: 8,
    dosisMin: 3, dosisMax: 12,
    hastaProgreso: 0.75,
    construir: (d, ctx) => {
      const { reps, min } = repartir(d, 0.5, 1.5);
      return [calVar(5, ctx),
        { tipo: "principal", min, zona: 5, reps, recuperacionMin: 2 },
        enf(10)];
    },
  },

  /* --- Economía ---
   * Solo sesiones de CARRERA aquí (coach, ago 2026): la fuerza de gimnasio
   * vive fuera del catálogo, en las sesiones libres/cruzadas (CE_LIBRES en
   * el front), no como plantilla que el motor prescribe para este eje.
   */
  {
    id: "tecnica",
    eje: "economia",
    nombre: "Técnica de carrera",
    intencion: "mejorar la mecánica de zancada para gastar menos energía al mismo ritmo",
    // Estatus: INFERENCIA RAZONABLE, no evidencia dura -- la literatura sobre
    // drills de técnica y economía de carrera es mixta/moderada (a diferencia
    // de la fuerza de gimnasio, que sí tiene respaldo fuerte). Pendiente de
    // validar con el coach si se quiere tratar como un eje de más peso.
    estimulo: 5, coste: 2, persistencia: 4, observacion: 1,
    dosisMin: 12, dosisMax: 28,
    construir: (d) => {
      const reps = Math.max(4, Math.min(8, Math.round(d / 2.5)));
      return [
        cal(10),
        { tipo: "principal", min: 0.5, zona: 2, reps, recuperacionMin: 1,
          nota: "skipping, talón-glúteo y rodillas altas, 30 s cada ejercicio, caminando de vuelta" },
        { tipo: "principal", min: 0.33, zona: 5, reps: 4, recuperacionMin: 1.5,
          nota: "4 progresiones de 20 s para cerrar, técnica antes que velocidad" },
        enf(5),
      ];
    },
  },
  /* --- Cuestas: no son una sesión, son una familia --- */
  {
    id: "cuestas-cortas",
    eje: "velocidad",
    nombre: "Cuestas cortas",
    intencion: "potencia y técnica, sin dejarte fatiga metabólica",
    estimulo: 7, coste: 2, persistencia: 5, observacion: 5,
    dosisMin: 1, dosisMax: 4,
    construir: (d) => {
      // 10-15 s a tope con recuperación caminando completa. El coste es bajo
      // pese al esfuerzo máximo porque no hay acumulación de lactato: por eso
      // caben incluso antes de un rodaje fácil.
      const reps = Math.max(8, Math.min(12, Math.round(d / 0.21)));
      return [cal(15),
        { tipo: "principal", min: 0.21, zona: 5, reps, recuperacionMin: 2,
          nota: "12 s al 8 % a tope, recuperando caminando del todo" },
        enf(10)];
    },
  },
  {
    id: "cuestas-medias",
    eje: "economia",
    nombre: "Cuestas medias",
    intencion: "fuerza específica aplicada a la zancada, sin ir al gimnasio",
    estimulo: 7, coste: 5, persistencia: 6, observacion: 3,
    dosisMin: 1, dosisMax: 1,
    construir: () => [cal(15),
      { tipo: "principal", min: 0.75, zona: 5, reps: 8, recuperacionMin: 2,
        nota: "45 s al 6 %, bajando trotando suave" },
      enf(10)],
  },
  {
    id: "cuestas-largas",
    eje: "vo2",
    nombre: "Cuestas largas",
    intencion: "el estímulo del VO₂ con menos impacto en las piernas",
    estimulo: 10, coste: 8, persistencia: 4, observacion: 6,
    dosisMin: 9, dosisMax: 21,
    construir: (d, ctx) => {
      const { reps, min } = repartir(d, 2.5, 4);
      return [calVar(5, ctx),
        { tipo: "principal", min, zona: 5, reps, recuperacionMin: min,
          nota: "en cuesta al 4-5 %, recuperando en la bajada" },
        enf(12)];
    },
  },
  /* --- Fondos: de dos opciones a siete --- */
  {
    id: "larga-negativa",
    eje: "durabilidad",
    nombre: "Carrera negativa",
    intencion: "correr la segunda mitad más rápido que la primera",
    estimulo: 9, coste: 7, persistencia: 8, observacion: 7,
    dosisMin: 70, dosisMax: 150,
    desdeProgreso: 0.25,
    construir: (d) => [
      cal(10),
      { tipo: "principal", min: Math.round(d * 0.5), zona: 2, sesgo: "lento", nota: "sin mirar el reloj" },
      { tipo: "principal", min: Math.round(d * 0.5), zona: 2, sesgo: "rapido",
        nota: "un poco más rápido que la primera mitad, sin forzar" },
      enf(8),
    ],
  },
  {
    id: "larga-ondulada",
    eje: "durabilidad",
    nombre: "Carrera ondulada",
    intencion: "cambiar de ritmo sin parar, como en una carrera de verdad",
    estimulo: 9, coste: 8, persistencia: 7, observacion: 6,
    dosisMin: 75, dosisMax: 150,
    desdeProgreso: 0.35,
    construir: (d) => {
      // Bloques alternos de seis minutos: la ondulación enseña a recuperar en
      // movimiento, que es lo que pasa en cualquier carrera con desnivel.
      const reps = Math.max(3, Math.min(8, Math.round((d * 0.45) / 12)));
      return [
        cal(10),
        { tipo: "principal", min: Math.round(d * 0.35), zona: 2 },
        { tipo: "principal", min: 6, zona: 3, reps, recuperacionMin: 6,
          nota: "6′ algo más fuerte, 6′ suave, sin parar" },
        { tipo: "principal", min: Math.round(d * 0.15), zona: 2 },
        enf(8),
      ];
    },
  },
  {
    id: "larga-ritmo-carrera",
    eje: "resistFatiga",
    nombre: "Carrera a ritmo objetivo",
    intencion: "pasar tiempo largo exactamente al ritmo con el que vas a competir",
    estimulo: 10, coste: 9, persistencia: 6, observacion: 9,
    dosisMin: 20, dosisMax: 60,
    desdeProgreso: 0.5,
    construir: (d) => [
      cal(12),
      { tipo: "principal", min: 30, zona: 2, nota: "entrar en calor de verdad" },
      { tipo: "principal", min: d, zona: 3, nota: "a ritmo objetivo, sin acelerar" },
      { tipo: "principal", min: 12, zona: 2 },
      enf(8),
    ],
  },
  {
    id: "larga-escalonada",
    eje: "durabilidad",
    nombre: "Carrera escalonada",
    intencion: "subir de ritmo por tramos hasta acabar fuerte",
    estimulo: 9, coste: 8, persistencia: 8, observacion: 7,
    dosisMin: 80, dosisMax: 150,
    desdeProgreso: 0.4,
    construir: (d) => [
      cal(10),
      { tipo: "principal", min: Math.round(d * 0.45), zona: 2, sesgo: "lento", nota: "muy suave" },
      { tipo: "principal", min: Math.round(d * 0.4), zona: 2, sesgo: "rapido", nota: "un punto arriba" },
      { tipo: "principal", min: Math.round(d * 0.15), zona: 3, nota: "el último tramo, firme" },
      enf(8),
    ],
  },

  /* --- Calidad: más formas de acumular umbral y VO₂ --- */
  {
    id: "tempo-piramide",
    eje: "umbral",
    nombre: "Pirámide de umbral",
    intencion: "subir y bajar la duración de los bloques sin perder el ritmo",
    estimulo: 9, coste: 5, persistencia: 4, observacion: 6,
    dosisMin: 24, dosisMax: 42,
    desdeProgreso: 0.2,
    construir: (d, ctx) => {
      const f = formaPiramide(ctx);
      const u = Math.max(1, d / f.reduce((a, b) => a + b, 0));
      return [calVar(4, ctx),
        ...f.map((k, i) => ({
          tipo: "principal" as const, min: Math.round(k * u), zona: 4 as const,
          ...(i < f.length - 1 ? { recuperacionMin: rec(2, ctx) } : {}),
        })),
        enf(10)];
    },
  },
  {
    id: "tempo-final-fuerte",
    eje: "umbral",
    nombre: "Tempo con final fuerte",
    intencion: "acabar el bloque más rápido de lo que lo empezaste",
    estimulo: 9, coste: 6, persistencia: 4, observacion: 6,
    dosisMin: 18, dosisMax: 36,
    desdeProgreso: 0.3,
    construir: (d) => [cal(15),
      { tipo: "principal", min: Math.round(d * 0.7), zona: 3 },
      { tipo: "principal", min: Math.round(d * 0.3), zona: 4, nota: "los últimos minutos, apretando" },
      enf(10)],
  },
  {
    id: "alternos",
    eje: "umbral",
    nombre: "Alternos",
    intencion: "alternar dos ritmos sin descanso, como una carrera con curvas",
    estimulo: 9, coste: 6, persistencia: 4, observacion: 6,
    dosisMin: 20, dosisMax: 40,
    desdeProgreso: 0.25,
    construir: (d, ctx) => {
      const reps = Math.max(4, Math.min(10, Math.round(d / 4)));
      return [cal(15),
        { tipo: "principal", min: 2, zona: 4, reps, recuperacionMin: 2,
          nota: "2′ fuerte, 2′ cómodo, sin parar" },
        enf(10)];
    },
  },
  {
    id: "vo2-escalera",
    eje: "vo2",
    nombre: "Escalera",
    intencion: "repeticiones que crecen y decrecen, para no acomodarse",
    estimulo: 10, coste: 8, persistencia: 3, observacion: 7,
    dosisMin: 9, dosisMax: 21,
    construir: (d, ctx) => {
      // La forma la elige el motor entre varias válidas: dos semanas con la
      // misma dosis no deben dar la misma sesión.
      const f = formaEscalera(ctx);
      const total = f.reduce((a, b) => a + b, 0);
      const u = Math.max(0.5, d / total);
      return [calVar(5, ctx),
        ...f.map((k, i) => ({
          tipo: "principal" as const, min: Math.round(k * u * 2) / 2, zona: 5 as const,
          // La recuperación crece con el bloque: tras 4 min no basta lo mismo
          // que tras 1.
          ...(i < f.length - 1 ? { recuperacionMin: rec(k * u, ctx) } : {}),
        })),
        enf(12)];
    },
  },

  /* --- Fáciles: que un rodaje no sea siempre el mismo rodaje --- */
  {
    id: "rodaje-suave",
    eje: "base",
    nombre: "Carrera suave",
    intencion: "correr sin exigencia, que el cuerpo asimile lo hecho",
    estimulo: 3, coste: 1, persistencia: 5, observacion: 2,
    dosisMin: 20, dosisMax: 70,
    construir: (d) => [cal(6), { tipo: "principal", min: d, zona: 1,
      nota: "muy suave, deberías poder hablar sin esfuerzo" }, enf(5)],
  },
  {
    id: "rodaje-cadencia",
    eje: "base",
    nombre: "Carrera con cadencia",
    intencion: "rodar fácil cuidando la técnica de zancada",
    estimulo: 4, coste: 2, persistencia: 6, observacion: 3,
    dosisMin: 30, dosisMax: 75,
    desdeProgreso: 0.15,
    construir: (d) => [
      cal(8),
      { tipo: "principal", min: Math.round(d * 0.6), zona: 2 },
      { tipo: "principal", min: 2, zona: 2, reps: 4, recuperacionMin: 2,
        nota: "2′ subiendo la cadencia sin correr más rápido" },
      { tipo: "principal", min: Math.round(d * 0.2), zona: 2 },
      enf(5),
    ],
  },

  /* ------------------------------------------------------------------ *
   * AMPLIACIÓN DEL CATÁLOGO (ago 2026, a pedido del atleta/coach: "nunca
   * me ha tocado series"). El diagnóstico real no era falta de plantillas:
   * `velocidad` está priorizado casi al final para 21K en las cuatro
   * fases del ciclo (perfilEvento.ts::PRIORIDAD) -- decisión fisiológica
   * deliberada, no un bug. Esta ampliación es variedad DENTRO de cada eje
   * con la priorización actual sin tocar, para que cuando a un eje sí le
   * toque competir, tenga más de una forma de expresarse. 24 plantillas
   * nuevas, ~3-4 por eje, siguiendo las mismas convenciones del resto del
   * catálogo (cal/enf/calVar, repartir, rec, dosis sin minutos fijos).
   * ------------------------------------------------------------------ */

  /* --- Base: más formas de rodar fácil --- */
  {
    id: "rodaje-terreno",
    eje: "base",
    nombre: "Carrera en terreno variado",
    intencion: "sumar fuerza aeróbica sin salir de zona 2, dejando que el terreno haga el trabajo",
    estimulo: 4, coste: 2, persistencia: 5, observacion: 2,
    dosisMin: 30, dosisMax: 75,
    construir: (d) => [cal(8), { tipo: "principal", min: d, zona: 2,
      nota: "busca un recorrido ondulado, sin forzar las subidas" }, enf(5)],
  },
  {
    id: "rodaje-doble-bloque",
    eje: "base",
    nombre: "Carrera en dos tramos",
    intencion: "sumar minutos aeróbicos partiendo la sesión en dos, para tolerar volumen sin sobrecargar",
    estimulo: 3, coste: 2, persistencia: 5, observacion: 2,
    dosisMin: 30, dosisMax: 70,
    construir: (d) => {
      const min = Math.round(d / 2);
      return [cal(6),
        { tipo: "principal", min, zona: 2, reps: 2, recuperacionMin: 3,
          nota: "3′ caminando entre los dos tramos" },
        enf(5)];
    },
  },
  {
    id: "shakeout",
    eje: "base",
    nombre: "Carrera de activación",
    intencion: "soltar las piernas sin dejar fatiga, para los días alrededor de una sesión exigente",
    estimulo: 1, coste: 1, persistencia: 2, observacion: 1,
    dosisMin: 12, dosisMax: 25,
    construir: (d) => [cal(4), { tipo: "principal", min: Math.max(1, d - 6), zona: 1,
      nota: "muy suave, es solo para activar" }, enf(2)],
  },
  {
    id: "rodaje-fartlek-libre",
    eje: "base",
    nombre: "Carrera con cambios libres",
    intencion: "romper la monotonía del rodaje sin convertirlo en una sesión de calidad",
    estimulo: 4, coste: 2, persistencia: 4, observacion: 2,
    dosisMin: 30, dosisMax: 70,
    desdeProgreso: 0.15,
    construir: (d) => {
      const base = Math.round(d * 0.75);
      return [cal(8),
        { tipo: "principal", min: base, zona: 2 },
        { tipo: "principal", min: 1, zona: 3, reps: 4, recuperacionMin: 2,
          nota: "unos minutos algo más vivo cada tanto, por sensación, sin mirar el reloj" },
        enf(5)];
    },
  },

  /* --- Umbral: más texturas de zona 4 --- */
  {
    id: "umbral-continuo",
    eje: "umbral",
    nombre: "Umbral continuo",
    intencion: "sostener zona 4 sin cortes, la prueba más dura de tu umbral real",
    estimulo: 9, coste: 7, persistencia: 5, observacion: 8,
    dosisMin: 15, dosisMax: 25,
    desdeProgreso: 0.4,
    construir: (d, ctx) => [calVar(4, ctx), { tipo: "principal", min: d, zona: 4 }, enf(10)],
  },
  {
    id: "umbral-descendente",
    eje: "umbral",
    nombre: "Umbral descendente",
    intencion: "empezar por el bloque más largo, cuando las piernas están frescas",
    estimulo: 9, coste: 6, persistencia: 4, observacion: 6,
    dosisMin: 20, dosisMax: 36,
    desdeProgreso: 0.3,
    construir: (d, ctx) => {
      const f = [3, 2, 1];
      const u = Math.max(1, d / f.reduce((a, b) => a + b, 0));
      return [calVar(4, ctx),
        ...f.map((k, i) => ({
          tipo: "principal" as const, min: Math.round(k * u), zona: 4 as const,
          ...(i < f.length - 1 ? { recuperacionMin: rec(2, ctx) } : {}),
        })),
        enf(10)];
    },
  },
  {
    id: "umbral-progresivo-bloques",
    eje: "umbral",
    nombre: "Umbral en bloques crecientes",
    intencion: "entrar en confianza con el primer bloque corto y crecer hasta el más largo",
    estimulo: 9, coste: 6, persistencia: 4, observacion: 6,
    dosisMin: 20, dosisMax: 36,
    desdeProgreso: 0.3,
    construir: (d, ctx) => {
      const f = [1, 2, 3];
      const u = Math.max(1, d / f.reduce((a, b) => a + b, 0));
      return [calVar(4, ctx),
        ...f.map((k, i) => ({
          tipo: "principal" as const, min: Math.round(k * u), zona: 4 as const,
          ...(i < f.length - 1 ? { recuperacionMin: rec(2, ctx) } : {}),
        })),
        enf(10)];
    },
  },

  /* --- VO₂: más formas de acumular zona 5 --- */
  {
    id: "vo2-piramide",
    eje: "vo2",
    nombre: "Pirámide de VO₂",
    intencion: "subir y bajar la duración del bloque, sin perder la intensidad",
    estimulo: 10, coste: 8, persistencia: 3, observacion: 7,
    dosisMin: 10, dosisMax: 21,
    construir: (d, ctx) => {
      const f = [1, 2, 3, 2, 1];
      const u = Math.max(0.5, d / f.reduce((a, b) => a + b, 0));
      return [calVar(5, ctx),
        ...f.map((k, i) => ({
          tipo: "principal" as const, min: Math.round(k * u * 2) / 2, zona: 5 as const,
          ...(i < f.length - 1 ? { recuperacionMin: rec(k * u, ctx) } : {}),
        })),
        enf(12)];
    },
  },
  {
    id: "vo2-doble-bloque",
    eje: "vo2",
    nombre: "VO₂ en dos series",
    intencion: "repartir el mismo estímulo en dos bloques, con una recuperación larga en medio",
    estimulo: 10, coste: 8, persistencia: 3, observacion: 7,
    dosisMin: 12, dosisMax: 20,
    construir: (d, ctx) => {
      const { reps, min } = repartir(d / 2, 1, 2);
      return [calVar(5, ctx),
        { tipo: "principal", min, zona: 5, reps, recuperacionMin: 1.5, nota: "primera serie" },
        { tipo: "principal", min: 4, zona: 2, nota: "trote largo entre series" },
        { tipo: "principal", min, zona: 5, reps, recuperacionMin: 1.5, nota: "segunda serie" },
        enf(12)];
    },
  },
  {
    id: "vo2-mixto",
    eje: "vo2",
    nombre: "Intervalos mixtos",
    intencion: "combinar un bloque largo con varios cortos, para dos estímulos en una sesión",
    estimulo: 10, coste: 8, persistencia: 3, observacion: 6,
    dosisMin: 12, dosisMax: 22,
    hastaProgreso: 0.8,
    construir: (d, ctx) => {
      const largo = Math.min(4, Math.max(2, Math.round(d * 0.3)));
      const restoD = Math.max(4, d - largo * 2);
      const { reps, min } = repartir(restoD, 0.5, 1.5);
      return [calVar(5, ctx),
        { tipo: "principal", min: largo, zona: 5, reps: 2, recuperacionMin: rec(largo, ctx),
          nota: "dos bloques largos primero" },
        { tipo: "principal", min, zona: 5, reps, recuperacionMin: 1,
          nota: "y remata con series cortas" },
        enf(12)];
    },
  },

  /* --- Durabilidad: más formas de sostener el tiempo de carrera --- */
  {
    id: "larga-fartlek",
    eje: "durabilidad",
    nombre: "Carrera larga con cambios libres",
    intencion: "sostener el tiempo de carrera sin que la tirada se sienta siempre igual",
    estimulo: 9, coste: 7, persistencia: 8, observacion: 6,
    dosisMin: 70, dosisMax: 140,
    desdeProgreso: 0.3,
    construir: (d) => {
      const base = Math.round(d * 0.8);
      return [cal(10),
        { tipo: "principal", min: base, zona: 2 },
        { tipo: "principal", min: 2, zona: 3, reps: 4, recuperacionMin: 3,
          nota: "unos minutos más vivo cada tanto, por sensación" },
        enf(8)];
    },
  },
  {
    id: "larga-terreno",
    eje: "durabilidad",
    nombre: "Carrera larga en terreno variado",
    intencion: "construir durabilidad dejando que el desnivel aporte el estímulo extra",
    estimulo: 9, coste: 8, persistencia: 8, observacion: 6,
    dosisMin: 70, dosisMax: 140,
    desdeProgreso: 0.2,
    construir: (d) => [cal(10), { tipo: "principal", min: d, zona: 2,
      nota: "busca un recorrido con desnivel suave, sin forzar las subidas" }, enf(8)],
  },
  {
    id: "larga-tercios",
    eje: "durabilidad",
    nombre: "Carrera en tres tercios",
    intencion: "una progresión más fina que un negative split: tres marchas, no dos",
    estimulo: 9, coste: 8, persistencia: 8, observacion: 7,
    dosisMin: 75, dosisMax: 145,
    desdeProgreso: 0.35,
    construir: (d) => [
      cal(10),
      { tipo: "principal", min: Math.round(d / 3), zona: 2, sesgo: "lento", nota: "primer tercio, muy suave" },
      { tipo: "principal", min: Math.round(d / 3), zona: 2, nota: "segundo tercio, ritmo normal" },
      { tipo: "principal", min: Math.round(d / 3), zona: 2, sesgo: "rapido", nota: "último tercio, un poco más vivo" },
      enf(8),
    ],
  },

  /* --- Resistencia a la fatiga: eran solo tres, la más angosta del catálogo --- */
  {
    id: "larga-progresiva-fuerte",
    eje: "resistFatiga",
    nombre: "Carrera con ritmo en el medio",
    intencion: "sostener el ritmo de carrera cuando ya llevas rodado, no solo en el tramo final",
    estimulo: 9, coste: 8, persistencia: 5, observacion: 8,
    dosisMin: 15, dosisMax: 35,
    desdeProgreso: 0.4,
    construir: (d) => [
      cal(10),
      { tipo: "principal", min: 30, zona: 2, nota: "primer tramo, suave" },
      { tipo: "principal", min: d, zona: 3, nota: "a ritmo de carrera" },
      { tipo: "principal", min: 25, zona: 2, nota: "cierra rodando, sin apretar más" },
      enf(8),
    ],
  },
  {
    id: "larga-negativa-ritmo",
    eje: "resistFatiga",
    nombre: "Segunda mitad a ritmo objetivo",
    intencion: "la segunda mitad no es \"un poco más rápido\": es exactamente tu ritmo de carrera",
    estimulo: 10, coste: 9, persistencia: 6, observacion: 9,
    dosisMin: 30, dosisMax: 65,
    desdeProgreso: 0.5,
    construir: (d) => [
      cal(10),
      { tipo: "principal", min: Math.round(d * 0.45), zona: 2, nota: "primera mitad, sin mirar el reloj" },
      { tipo: "principal", min: Math.round(d * 0.55), zona: 3, nota: "segunda mitad a ritmo objetivo exacto" },
      enf(8),
    ],
  },
  {
    id: "larga-fartlek-cansado",
    eje: "resistFatiga",
    nombre: "Cambios de ritmo con piernas cansadas",
    intencion: "practicar cambios de ritmo cuando el cuerpo ya no quiere, como al final de una carrera",
    estimulo: 9, coste: 8, persistencia: 5, observacion: 7,
    dosisMin: 15, dosisMax: 35,
    desdeProgreso: 0.45,
    construir: (d) => {
      const { reps, min } = repartir(d, 2, 4);
      return [
        cal(10),
        { tipo: "principal", min: 40, zona: 2, nota: "acumula fatiga primero" },
        { tipo: "principal", min, zona: 3, reps, recuperacionMin: 2,
          nota: "cambios de ritmo, recuperación corta" },
        enf(8),
      ];
    },
  },
  {
    id: "larga-cierre-doble",
    eje: "resistFatiga",
    nombre: "Dos bloques a ritmo, separados",
    intencion: "dos oportunidades de sostener el ritmo objetivo, no solo una al final",
    estimulo: 9, coste: 8, persistencia: 5, observacion: 8,
    dosisMin: 20, dosisMax: 40,
    desdeProgreso: 0.45,
    construir: (d) => {
      const min = Math.round(d / 2);
      return [
        cal(10),
        { tipo: "principal", min: 35, zona: 2 },
        { tipo: "principal", min, zona: 3, reps: 2, recuperacionMin: 4,
          nota: "a ritmo objetivo, con un trote corto en medio" },
        enf(8),
      ];
    },
  },

  /* --- Velocidad: eran solo tres, la razón por la que "nunca te ha tocado
   * series" -- ver la nota grande al inicio de esta ampliación: el eje
   * en sí compite poco para 21K, esto es variedad para cuando le toque. --- */
  {
    id: "series-largas",
    eje: "velocidad",
    nombre: "Series largas",
    intencion: "velocidad sostenida más allá de la pura potencia, sin entrar en fatiga metabólica",
    estimulo: 8, coste: 6, persistencia: 4, observacion: 7,
    dosisMin: 6, dosisMax: 16,
    hastaProgreso: 0.8,
    construir: (d, ctx) => {
      const { reps, min } = repartir(d, 0.75, 1.25);
      return [calVar(5, ctx),
        { tipo: "principal", min, zona: 5, reps, recuperacionMin: rec(2.5, ctx) },
        enf(10)];
    },
  },
  {
    id: "cuestas-explosivas",
    eje: "velocidad",
    nombre: "Cuestas explosivas",
    intencion: "potencia máxima en muy poco tiempo, sin dejar fatiga para el resto de la semana",
    estimulo: 6, coste: 2, persistencia: 4, observacion: 4,
    dosisMin: 1, dosisMax: 3,
    construir: (d) => {
      const reps = Math.max(6, Math.min(10, Math.round(d / 0.16)));
      return [cal(15),
        { tipo: "principal", min: 0.16, zona: 5, reps, recuperacionMin: 2.5,
          nota: "8-10 s al máximo esfuerzo, en cuesta pronunciada, recuperación completa" },
        enf(10)];
    },
  },
  {
    id: "progresiones-largas",
    eje: "velocidad",
    nombre: "Progresiones largas",
    intencion: "un puente entre las progresiones cortas y las series, sin ser ni una cosa ni la otra",
    estimulo: 5, coste: 3, persistencia: 4, observacion: 4,
    dosisMin: 3, dosisMax: 9,
    construir: (d) => {
      const reps = Math.max(4, Math.min(8, Math.round(d / 0.6)));
      return [cal(10),
        { tipo: "principal", min: 0.6, zona: 5, reps, recuperacionMin: 1.5,
          nota: "35-40 s subiendo el ritmo hasta cerca del máximo, sin forzar el último tramo" },
        enf(8)];
    },
  },
  {
    id: "series-piramide",
    eje: "velocidad",
    nombre: "Pirámide de velocidad",
    intencion: "series que crecen y decrecen, para no acomodarse al mismo tramo siempre",
    estimulo: 8, coste: 6, persistencia: 3, observacion: 7,
    dosisMin: 6, dosisMax: 14,
    hastaProgreso: 0.75,
    construir: (d, ctx) => {
      const f = [0.5, 1, 1.5, 1, 0.5];
      const u = Math.max(0.5, d / f.reduce((a, b) => a + b, 0));
      return [calVar(5, ctx),
        ...f.map((k, i) => ({
          tipo: "principal" as const, min: Math.round(k * u * 2) / 2, zona: 5 as const,
          ...(i < f.length - 1 ? { recuperacionMin: rec(2, ctx) } : {}),
        })),
        enf(10)];
    },
  },

  /* --- Economía: eran solo dos, la más angosta del catálogo original --- */
  {
    id: "drills-pliometricos",
    eje: "economia",
    nombre: "Drills y pliometría",
    intencion: "reclutamiento muscular y rigidez de tobillo, sin el desgaste de una serie de velocidad",
    // Estatus: INFERENCIA RAZONABLE, misma nota que "tecnica" -- la evidencia
    // sobre drills/pliometría y economía de carrera es mixta/moderada.
    // Pendiente de validar con el coach si se quiere tratar como un eje de
    // más peso.
    estimulo: 5, coste: 3, persistencia: 4, observacion: 1,
    dosisMin: 12, dosisMax: 25,
    construir: (d) => {
      const reps = Math.max(4, Math.min(8, Math.round(d / 2.5)));
      return [
        cal(10),
        { tipo: "principal", min: 0.5, zona: 2, reps, recuperacionMin: 1.5,
          nota: "saltos a la pata coja, skipping con salto, caminando de vuelta" },
        { tipo: "principal", min: 0.33, zona: 5, reps: 3, recuperacionMin: 1.5,
          nota: "3 progresiones cortas para cerrar" },
        enf(5),
      ];
    },
  },
  {
    id: "cuestas-tecnica",
    eje: "economia",
    nombre: "Cuestas de técnica",
    intencion: "cuidar la postura y la zancada en pendiente, a esfuerzo moderado, no máximo",
    estimulo: 5, coste: 3, persistencia: 5, observacion: 2,
    dosisMin: 1, dosisMax: 1,
    construir: () => [cal(12),
      { tipo: "principal", min: 0.5, zona: 4, reps: 10, recuperacionMin: 1.5,
        nota: "30 s al 5-6 %, esfuerzo controlado, foco en la postura, bajando trotando" },
      enf(8)],
  },
  {
    id: "fuerza-resistencia",
    eje: "economia",
    nombre: "Fuerza-resistencia en cuesta",
    intencion: "menos repeticiones y más largas, para fuerza específica sin ir al gimnasio",
    estimulo: 7, coste: 6, persistencia: 6, observacion: 3,
    dosisMin: 1, dosisMax: 1,
    construir: () => [cal(15),
      { tipo: "principal", min: 2, zona: 4, reps: 5, recuperacionMin: 3,
        nota: "2′ al 4-5 %, esfuerzo sostenido y controlado, bajando trotando suave" },
      enf(10)],
  },
];

/**
 * Preferencia de cada variante de cuesta según el evento.
 *
 * Una cuesta corta es fundamental construyendo base y casi irrelevante para un
 * maratón; una continua es al revés. Sin esta tabla el motor elegiría siempre
 * la de mejor relación estímulo/coste, que sería la corta para todo el mundo.
 */
const PREF_CUESTA: Record<string, Record<string, number>> = {
  "cuestas-cortas": { BASE: 5, "5K": 5, "10K": 4, "21K": 3, "42K": 2 },
  "cuestas-medias": { BASE: 4, "5K": 4, "10K": 5, "21K": 4, "42K": 3 },
  "cuestas-largas": { BASE: 1, "5K": 3, "10K": 3, "21K": 4, "42K": 3 },
};


/** Minutos totales de una sesión, recuperaciones incluidas. */
export function duracion(pasos: Paso[]): number {
  return pasos.reduce((a, p) =>
    a + p.min * (p.reps || 1) + (p.recuperacionMin || 0) * ((p.reps || 1) - 1), 0);
}

/**
 * Encaja una sesión en el tiempo que el atleta tiene ese día.
 *
 * Nunca devuelve null: si no cabe, se recorta. El orden del recorte es el que
 * seguiría un entrenador, de lo menos valioso a lo más:
 *
 *   1. Calentamiento y enfriamiento, hasta un mínimo que sigue siendo seguro.
 *   2. Repeticiones, conservando al menos dos —con una no hay sesión de series.
 *   3. Duración de cada bloque, hasta el 60 %: por debajo cambia el estímulo.
 *
 * La tolerancia de ±6 minutos evita recortes cosméticos: nadie planifica su
 * día al minuto exacto.
 */
export function encajar(pasos: Paso[], tope: number, tol = 6): {
  pasos: Paso[]; recortes: string[];
} {
  const recortes: string[] = [];
  let out = pasos.map((p) => ({ ...p }));
  if (!tope || duracion(out) <= tope + tol) return { pasos: out, recortes };

  const MIN_CAL = 10, MIN_ENF = 5;
  const sobra = () => duracion(out) - (tope + tol);

  // 1 · Calentamiento y enfriamiento.
  for (const tipo of ["enfriamiento", "calentamiento"] as const) {
    if (sobra() <= 0) break;
    const p = out.find((x) => x.tipo === tipo);
    if (!p) continue;
    const suelo = tipo === "calentamiento" ? MIN_CAL : MIN_ENF;
    const quita = Math.min(p.min - suelo, sobra());
    if (quita > 0) {
      p.min = Math.round(p.min - quita);
      recortes.push(tipo + " a " + p.min + "′");
    }
  }

  // 2 · Repeticiones.
  const principales = out.filter((p) => p.tipo === "principal");
  for (const p of principales) {
    while (sobra() > 0 && (p.reps || 1) > 2) {
      p.reps = (p.reps || 1) - 1;
      recortes.push("una repetición menos");
    }
  }

  // 3 · Duración de los bloques, sin bajar del 60 % del original.
  principales.forEach((p, i) => {
    if (sobra() <= 0) return;
    const orig = pasos.filter((x) => x.tipo === "principal")[i]?.min ?? p.min;
    const suelo = Math.max(1, orig * 0.6);
    const reps = p.reps || 1;
    const quita = Math.min(p.min - suelo, sobra() / reps);
    if (quita > 0.5) {
      const bruto = p.min - quita;
      p.min = bruto >= 2 ? Math.round(bruto) : Math.round(bruto * 60) / 60;
      recortes.push("bloques a " + p.min + "′");
    }
  });

  // Si aún se pasa, se entrega lo más ajustado posible: una sesión algo larga
  // es mejor que ninguna, y el atleta ya sabe cuánto tiempo tiene.
  return { pasos: out, recortes };
}

/* ------------------------------------------------------------------ *
 * Elección
 * ------------------------------------------------------------------ */

export interface Eleccion {
  plantilla: Plantilla;
  pasos: Paso[];
  minTotales: number;
  motivo: string;
  descartadas: { id: string; porque: string }[];
}

/**
 * Elige la mejor forma de dar esa dosis en ese eje.
 *
 * Devuelve también por qué se descartó cada alternativa. Eso no es adorno: es
 * lo que permitirá al entrenador discutir con el motor en el modo sombra, y sin
 * ello «¿por qué hoy tempo y no series?» no tiene respuesta.
 */
export function elegirSesion(
  eje: Eje, dosis: number, ctx: Contexto, modo: "entrenar" | "observar" = "entrenar",
): Eleccion | null {
  const descartadas: { id: string; porque: string }[] = [];
  const viables: { p: Plantilla; puntos: number; razones: string[]; dosis: number }[] = [];

  for (const p of CATALOGO) {
    if (p.eje !== eje) continue;

    // La dosis se ajusta al rango de la plantilla en vez de descartarla, si el
    // salto es razonable. Con el tope de minutos del atleta por delante: de
    // nada sirve prescribir 40' a quien tiene 30.
    const tope = ctx.maxMinSesion || Infinity;
    let dosisUsada = dosis;

    if (dosis < p.dosisMin) {
      if (dosis < p.dosisMin * 0.6) {
        descartadas.push({ id: p.id, porque: `${dosis}′ es muy poco para esta sesión` });
        continue;
      }
      dosisUsada = p.dosisMin;
    } else if (dosis > p.dosisMax) {
      dosisUsada = p.dosisMax;
    }
    if (p.desdeProgreso !== undefined && ctx.progreso < p.desdeProgreso) {
      descartadas.push({ id: p.id, porque: "todavía es pronto en el ciclo" });
      continue;
    }
    if (p.hastaProgreso !== undefined && ctx.progreso > p.hastaProgreso) {
      descartadas.push({ id: p.id, porque: "ya es tarde en el ciclo" });
      continue;
    }
    // En taper solo entra lo que rinde mucho por unidad de fatiga.
    if (ctx.enTaper && (p.estimulo * p.persistencia) / p.coste < 4) {
      descartadas.push({ id: p.id, porque: "deja demasiada fatiga para estar en taper" });
      continue;
    }

    const razones: string[] = [];
    // Observando, lo que vale es la evidencia que produce, no el estímulo: un
    // test entrena poco y mide muchísimo, y ahí es justo lo que hace falta.
    let puntos = modo === "observar"
      ? (p.observacion ?? 1) * 2 - p.coste * 0.3
      : (p.estimulo * p.persistencia) / p.coste;
    if (modo === "observar" && (p.observacion ?? 0) >= 7) razones.push("mide bien este eje");

    // Preferencia de variante según la prueba: una cuesta corta es fundamental
    // construyendo base y casi irrelevante para un maratón.
    const pref = PREF_CUESTA[p.id];
    if (pref) {
      const estrellas = pref[ctx.evento || "BASE"] ?? 3;
      puntos += (estrellas - 3) * 1.2;
      if (estrellas >= 5) razones.push("es la variante que mejor le va a esta prueba");
      else if (estrellas <= 2) razones.push("aporta poco para esta distancia");
    }

    // Variedad: se penaliza repetir la ESTRUCTURA, no la plantilla. Subir de
    // 2×8 a 3×8 es progresar la misma sesión y no debe castigarse; repetir
    // 3×8 tres semanas seguidas, sí.
    const firma = firmaEstructura(p.construir(dosisUsada, ctx));
    const prev = ctx.estructurasRecientes || [];
    const j = prev.indexOf(firma);
    if (j === 0) { puntos -= 3.5; razones.push("es exactamente la misma sesión de la semana pasada"); }
    else if (j > 0 && j < 3) { puntos -= 1.5; razones.push("esa estructura se repitió hace poco"); }
    else {
      // Con varias semanas seguidas de la misma familia, aunque cambie la
      // estructura, conviene airear.
      const veces = ctx.recientes.slice(0, 3).filter((r) => r === p.id).length;
      if (veces >= 3) { puntos -= 1.2; razones.push("lleva tres semanas siendo la misma familia"); }
    }

    // Readiness bajo: se prefiere lo barato aunque estimule menos.
    if (ctx.readiness < -10) {
      puntos -= p.coste * 0.4;
      razones.push("viene cargado");
    }

    // Cerca de la carrera pesa la especificidad, no el estímulo bruto.
    if (ctx.progreso > 0.7) {
      puntos += p.persistencia * 0.3;
      razones.push("toca ser específico");
    }

    // Nunca se descarta por tiempo: se recorta. Pero una sesión que hay que
    // mutilar pierde puntos frente a otra que cabe entera.
    const bruta = p.construir(dosisUsada, ctx);
    const exceso = duracion(bruta) - (tope + 6);
    if (exceso > 0) {
      puntos -= Math.min(3, exceso / 15);
      razones.push("hay que recortarla para que quepa");
    }
    if (dosisUsada !== dosis) {
      razones.push(`dosis ajustada a ${dosisUsada}′`);
      // BUG CORREGIDO (ago 2026, con datos reales -- benchmark contra Runna):
      // el clamp a dosisMin/dosisMax no penalizaba NADA, solo dejaba una
      // nota. Una plantilla de rango angosto (p. ej. "larga-ritmo-carrera",
      // dosisMax=60) podía ganar la semana entera pese a quedar clampeada
      // muy lejos de lo pedido -- y como el clamp siempre caía en el mismo
      // techo, la MISMA plantilla ganaba semana tras semana sin importar
      // cómo subiera o bajara la dosis pedida por la rampa: la forma del
      // plan (ascenso, pico, descenso) nunca llegaba a expresarse, porque
      // ninguna de esas variaciones cambiaba qué plantilla ganaba. Penaliza
      // en proporción a qué tan lejos quedó el clamp de lo pedido, para que
      // una plantilla que encaja de verdad le gane a una que hay que forzar.
      const brechaRelativa = Math.abs(dosisUsada - dosis) / Math.max(1, dosis);
      puntos -= Math.min(6, brechaRelativa * 6);
    }

    viables.push({ p, puntos, razones, dosis: dosisUsada });
  }

  if (!viables.length) return null;
  viables.sort((a, b) => b.puntos - a.puntos);
  const ganadora = viables[0];

  const ajuste = encajar(ganadora.p.construir(ganadora.dosis, ctx), ctx.maxMinSesion || 0);
  const pasos = ajuste.pasos;
  const minTotales = duracion(pasos);
  if (ajuste.recortes.length) ganadora.razones.push("recortada: " + ajuste.recortes.join(", "));

  // Las alternativas viables que perdieron también se explican.
  viables.slice(1).forEach((v) => {
    descartadas.push({
      id: v.p.id,
      porque: v.razones.length ? v.razones.join(" y ") : "la otra rinde más hoy",
    });
  });

  return {
    plantilla: ganadora.p,
    pasos,
    minTotales: Math.round(minTotales),
    motivo: ganadora.razones.join(" · ") || "es la que más rinde para esta dosis",
    descartadas,
  };
}

/* ------------------------------------------------------------------ *
 * Explicación para el atleta
 * ------------------------------------------------------------------ */

const NOMBRE_EJE: Record<Eje, string> = {
  base: "tu base aeróbica",
  umbral: "tu umbral",
  vo2: "tu techo aeróbico",
  velocidad: "tu velocidad",
  economia: "tu economía de carrera",
  durabilidad: "tu durabilidad",
  resistFatiga: "tu resistencia a la fatiga",
};

/**
 * La frase que ve el atleta. Es la pieza que convierte un plan correcto en la
 * sensación de estar entrenado por alguien: el motor ya sabe el porqué, solo
 * hay que decirlo en voz alta.
 *
 * Se construye con lo que de verdad decidió el motor —eje, brecha, días sin
 * estímulo, tiempo restante— y nunca con adjetivos genéricos.
 */
export function explicar(
  eje: Eje,
  eleccion: Eleccion,
  datos: {
    diasSinEstimulo: number | null;
    brecha: number;
    diasRestantes: number | null;
    enTaper: boolean;
    readiness: number;
  },
): string {
  const partes: string[] = [];

  if (datos.enTaper) {
    partes.push(`Estás en taper: esto mantiene ${NOMBRE_EJE[eje]} sin dejarte fatiga`);
  } else if (datos.diasSinEstimulo !== null && datos.diasSinEstimulo >= 14) {
    partes.push(`Llevas ${datos.diasSinEstimulo} días sin tocar ${NOMBRE_EJE[eje]}`);
  } else if (datos.brecha >= 0.4) {
    partes.push(`${NOMBRE_EJE[eje].charAt(0).toUpperCase()}${NOMBRE_EJE[eje].slice(1)} es hoy lo que más margen te deja`);
  } else {
    partes.push(`Toca ${NOMBRE_EJE[eje]}`);
  }

  if (datos.diasRestantes !== null && datos.diasRestantes <= 90 && !datos.enTaper) {
    partes.push(`quedan ${datos.diasRestantes} días para tu carrera`);
  }

  if (datos.readiness < -10) {
    partes.push("y como vienes cargado, la versión menos exigente");
  }

  return `${partes.join(", ")}. ${eleccion.plantilla.nombre}: ${eleccion.plantilla.intencion}.`;
}
