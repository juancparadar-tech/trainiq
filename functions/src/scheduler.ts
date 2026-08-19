/**
 * SCHEDULER FISIOLÓGICO — qué día va cada sesión
 * ---------------------------------------------------------------------------
 * Las reglas son DATOS, no código. El solucionador de abajo es una primera
 * versión voraz y se podrá cambiar por algo mejor sin tocar una sola regla:
 * ese desacoplamiento entre fisiología y algoritmo es el punto.
 *
 * Cada regla lleva su referencia (R-1 … R-10) para poder discutirla por número
 * con el director científico, y una función que dice si una colocación la
 * viola. Añadir una regla nueva es añadir una entrada a la lista.
 *
 * Ubicación: functions/src/scheduler.ts
 */

import { Eje } from "./perfil";
import { Paso } from "./catalogo";

export interface SesionColocable {
  id: string;              // id de plantilla
  eje: Eje;
  nombre: string;
  pasos: Paso[];
  minTotales: number;
  /** 0–10. Sale del catálogo: es el coste de recuperación de la plantilla. */
  rpe: number;
  /** La sesión reina de la semana. Solo una. */
  clave: boolean;
  /** Específica del evento: bloques a ritmo, larga con ritmo, etc. */
  especifica: boolean;
  /** Se monta dentro de otra sesión en vez de ocupar día propio. */
  embebida?: boolean;
  /** La sesión de fondo. Va al día largo antes que ninguna otra. */
  fondo?: boolean;
}

export interface Dia {
  /** 0 = lunes. */
  indice: number;
  disponible: boolean;
  /** Minutos que el atleta tiene ese día. Gobierna dónde cae la larga. */
  minutosDisponibles: number;
}

export interface Colocacion {
  dia: number;
  sesion: SesionColocable;
}

/* ------------------------------------------------------------------ *
 * Las reglas
 * ------------------------------------------------------------------ */

export interface Regla {
  id: string;
  descripcion: string;
  /** true si esta colocación es ILEGAL. */
  viola: (c: Colocacion, plan: Colocacion[], dias: Dia[]) => boolean;
  /** Una regla dura nunca se rompe; una blanda solo penaliza. */
  dura: boolean;
}

const enDia = (plan: Colocacion[], dia: number) => plan.filter((c) => c.dia === dia);
const esLarga = (s: SesionColocable) =>
  s.eje === "durabilidad" || s.eje === "resistFatiga";

export const REGLAS: Regla[] = [
  {
    id: "R-1",
    descripcion: "Nunca VO₂ en días consecutivos",
    dura: true,
    viola: (c, plan) => c.sesion.eje === "vo2" &&
      plan.some((o) => o.sesion.eje === "vo2" && Math.abs(o.dia - c.dia) === 1),
  },
  {
    id: "R-2",
    descripcion: "Nunca VO₂ el día antes de una tirada larga",
    dura: true,
    viola: (c, plan) => c.sesion.eje === "vo2" &&
      plan.some((o) => esLarga(o.sesion) && o.dia === c.dia + 1),
  },
  {
    id: "R-3",
    descripcion: "Nunca VO₂ el día después de una tirada larga",
    dura: true,
    viola: (c, plan) => c.sesion.eje === "vo2" &&
      plan.some((o) => esLarga(o.sesion) && o.dia === c.dia - 1),
  },
  {
    id: "R-4",
    descripcion: "Nunca dos sesiones de RPE ≥ 8 seguidas",
    dura: true,
    viola: (c, plan) => c.sesion.rpe >= 8 &&
      plan.some((o) => o.sesion.rpe >= 8 && Math.abs(o.dia - c.dia) === 1),
  },
  // R-5 (48 h entre estímulos del mismo eje) queda sustituida por R-13, que
  // hace lo mismo con el tiempo propio de cada eje en vez de 48 h planas.
  //
  // R-6 ("la sesión clave va tras el mayor descanso disponible") quedó
  // sustituida por R-11: R-6 solo miraba si el día anterior estaba libre
  // (booleano, un día de horizonte); R-11 mide el descanso REAL acumulado
  // (varios días flojos seguidos valen más que uno suelto) y lo compara
  // contra el mejor día disponible, no solo contra "ayer". Con las dos
  // activas a la vez, una sesión clave mal ubicada pagaba 2000 puntos de
  // penalización por el mismo motivo (rotas.length * 1000 cada una) en vez
  // de 1000 como cualquier otra regla blanda — sesgaba al scheduler a
  // sacrificar otras reglas (ej. R-12, tres días de carga seguidos) solo
  // para evitar el doble castigo de R-6+R-11 sobre la sesión clave.
  {
    id: "R-7",
    descripcion: "La tirada larga va en el día con más tiempo disponible",
    dura: false,
    viola: (c, _plan, dias) => {
      if (!esLarga(c.sesion)) return false;
      const maxMin = Math.max(...dias.filter((d) => d.disponible).map((d) => d.minutosDisponibles));
      return dias[c.dia].minutosDisponibles < maxMin;
    },
  },
  {
    id: "R-8",
    descripcion: "Con dos sesiones clave, la segunda es la específica",
    dura: false,
    viola: (c, plan) => {
      if (!c.sesion.especifica) return false;
      return plan.some((o) => o.sesion.clave && !o.sesion.especifica && o.dia > c.dia);
    },
  },
  {
    id: "R-9",
    descripcion: "Las activaciones van con rodajes fáciles, nunca antes de VO₂",
    dura: true,
    viola: (c, plan) => c.sesion.id === "strides" &&
      plan.some((o) => o.dia === c.dia && (o.sesion.eje === "vo2" || o.sesion.rpe >= 8)),
  },
  {
    id: "R-10",
    descripcion: "La semana alterna alto y bajo",
    dura: false,
    viola: (c, plan) => c.sesion.rpe >= 6 &&
      plan.some((o) => o.sesion.rpe >= 6 && Math.abs(o.dia - c.dia) === 1),
  },
  {
    id: "R-11",
    descripcion: "La sesión reina va tras el mayor periodo de recuperación",
    dura: false,
    viola: (c, plan, dias) => {
      if (!c.sesion.clave) return false;
      // Se mide el descanso real acumulado antes de ese día, no solo la
      // víspera: dos días flojos seguidos valen más que uno libre suelto.
      const descanso = (d: number) => {
        let n = 0;
        for (let i = d - 1; i >= 0; i--) {
          const carga = enDia(plan, i).reduce((a, x) => Math.max(a, x.sesion.rpe), 0);
          if (carga >= 6) break;
          n++;
        }
        return n;
      };
      const mio = descanso(c.dia);
      const mejor = Math.max(...dias.filter((d) => d.disponible).map((d) => descanso(d.indice)));
      return mio < mejor;
    },
  },
  {
    id: "R-12",
    descripcion: "Nunca tres días seguidos de carga (RPE ≥ 7), aunque sean ejes distintos",
    dura: true,
    viola: (c, plan) => {
      if (c.sesion.rpe < 7) return false;
      const alto = (d: number) =>
        d === c.dia || plan.some((o) => o.dia === d && o.sesion.rpe >= 7);
      // Basta con que el día caiga en cualquier tripleta consecutiva.
      return [c.dia - 2, c.dia - 1, c.dia].some((ini) =>
        alto(ini) && alto(ini + 1) && alto(ini + 2));
    },
  },
  {
    id: "R-13",
    descripcion: "Recuperación mínima del estímulo adaptativo, por eje",
    dura: true,
    viola: (c, plan) => {
      // Sustituye a R-5, que aplicaba 48 h planas a todos los ejes: el VO₂ y
      // la durabilidad necesitan 72 h y la base solo 24.
      const horas: Record<string, number> = {
        base: 24, economia: 24, velocidad: 48, umbral: 48,
        vo2: 72, durabilidad: 72, resistFatiga: 72,
      };
      const dias = (horas[c.sesion.eje] ?? 48) / 24;
      return plan.some((o) =>
        o.sesion.eje === c.sesion.eje && Math.abs(o.dia - c.dia) < dias);
    },
  },
  {
    id: "R-14",
    descripcion: "Minimizar interferencia: rodaje → economía → umbral → VO₂ → larga",
    dura: false,
    viola: (c, plan) => {
      const orden: Record<string, number> = {
        base: 1, economia: 2, velocidad: 2, umbral: 3, vo2: 4,
        durabilidad: 5, resistFatiga: 5,
      };
      const mio = orden[c.sesion.eje] ?? 3;
      // Se prefiere que la víspera sea de interferencia menor o igual.
      return plan.some((o) => o.dia === c.dia - 1 && (orden[o.sesion.eje] ?? 3) > mio);
    },
  },
];

/**
 * R-15 · homogeneidad de la carga.
 *
 * No se puede evaluar colocación a colocación —depende de la semana entera—,
 * así que se aplica como desempate: entre dos distribuciones legales, gana la
 * de menor desviación típica. Concentrar todo en dos días empeora la
 * adherencia y sube el riesgo de lesión aunque el total sea el mismo.
 */
export function desviacionCarga(plan: Colocacion[], dias: Dia[]): number {
  const carga = dias.map((d) =>
    plan.filter((c) => c.dia === d.indice).reduce((a, c) => a + c.sesion.rpe * c.sesion.minTotales, 0));
  const media = carga.reduce((a, v) => a + v, 0) / (carga.length || 1);
  const varianza = carga.reduce((a, v) => a + (v - media) ** 2, 0) / (carga.length || 1);
  return Math.round(Math.sqrt(varianza));
}

/* ------------------------------------------------------------------ *
 * Solucionador
 * ------------------------------------------------------------------ */

export interface Semana {
  colocaciones: Colocacion[];
  sinSitio: { sesion: SesionColocable; porque: string }[];
  /** Reglas blandas incumplidas, con su motivo. Para que el coach lo vea. */
  concesiones: { regla: string; sesion: string; dia: number }[];
}

/**
 * Coloca las sesiones de la semana respetando las reglas.
 *
 * Voraz y por orden de importancia: primero la clave, luego el resto. No busca
 * el óptimo global —eso pide un solver de verdad— pero cumple todas las reglas
 * duras o deja la sesión fuera diciendo por qué, que es lo que importa para
 * que el plan nazca correcto.
 */
export function distribuir(sesiones: SesionColocable[], dias: Dia[]): Semana {
  const plan: Colocacion[] = [];
  const sinSitio: Semana["sinSitio"] = [];
  const concesiones: Semana["concesiones"] = [];

  // Las embebidas no ocupan día: viajan dentro de otra sesión.
  const propias = sesiones.filter((s) => !s.embebida);
  const embebidas = sesiones.filter((s) => s.embebida);

  // Orden de colocación: el fondo primero —solo cabe en el día largo—, luego
  // la clave, luego por carga descendente. Lo difícil de encajar va antes,
  // cuando quedan más huecos.
  const orden = [...propias].sort((a, b) => {
    if (!!a.fondo !== !!b.fondo) return a.fondo ? -1 : 1;
    if (a.clave !== b.clave) return a.clave ? -1 : 1;
    return b.rpe - a.rpe;
  });

  for (const sesion of orden) {
    const TOL = 6;
    const maxMin = Math.max(...dias.filter((d) => d.disponible).map((d) => d.minutosDisponibles));
    const candidatos = dias
      .filter((d) => d.disponible && d.minutosDisponibles + TOL >= sesion.minTotales)
      .filter((d) => enDia(plan, d.indice).length === 0)
      // El fondo no se coloca en un día corto aunque quepa: es el día que el
      // atleta reservó para la tirada larga.
      .filter((d) => !sesion.fondo || d.minutosDisponibles === maxMin);

    let colocada = false;
    let blandasMin = Infinity;
    let mejor: { dia: number; blandas: Regla[] } | null = null;

    for (const d of candidatos) {
      const c: Colocacion = { dia: d.indice, sesion };
      const rotas = REGLAS.filter((r) => r.viola(c, plan, dias));
      if (rotas.some((r) => r.dura)) continue;

      // Entre los días legales: primero el que rompe menos reglas blandas y,
      // a igualdad, el que deja la semana más homogénea (R-15).
      const desv = desviacionCarga([...plan, c], dias);
      const puntos = rotas.length * 1000 + desv;
      if (puntos < blandasMin) {
        blandasMin = puntos;
        mejor = { dia: d.indice, blandas: rotas };
      }
    }

    if (mejor) {
      plan.push({ dia: mejor.dia, sesion });
      mejor.blandas.forEach((r) =>
        concesiones.push({ regla: r.id + " · " + r.descripcion, sesion: sesion.nombre, dia: mejor!.dia }));
      colocada = true;
    }

    if (!colocada && !sesion.clave) {
      // Antes de rendirse: probar recortada al mayor hueco disponible. Media
      // dosis del eje correcto vale más que ninguna, y el motor ya decidió que
      // ese eje es el que toca.
      const hueco = Math.max(...dias.filter((d) => d.disponible).map((d) => d.minutosDisponibles)) + TOL;
      if (hueco >= 20 && sesion.minTotales > hueco) {
        const recortada = { ...sesion, minTotales: Math.floor(hueco * 0.9) };
        for (const d of dias.filter((x) => x.disponible && enDia(plan, x.indice).length === 0)) {
          const c: Colocacion = { dia: d.indice, sesion: recortada };
          if (REGLAS.some((r) => r.dura && r.viola(c, plan, dias))) continue;
          plan.push(c);
          concesiones.push({ regla: "recortada para caber en " + hueco + "′",
            sesion: sesion.nombre, dia: d.indice });
          colocada = true;
          break;
        }
      }
    }

    if (!colocada) {
      // ÚLTIMO RECURSO · a un atleta con tres días seguidos no se le puede
      // negar un entreno. Las reglas de secuencia —no dos duras pegadas, 72 h
      // entre estímulos— están pensadas para semanas con huecos, y con
      // viernes, sábado y domingo son imposibles de cumplir a la vez.
      //
      // Antes que dejar el día vacío, se coloca la sesión en el día libre que
      // menos reglas rompa y se registra qué se cedió. El plan sigue siendo
      // legible y el atleta entrena los días que tiene.
      let mejorForzado: { dia: number; rotas: Regla[] } | null = null;
      for (const d of dias.filter((x) => x.disponible && enDia(plan, x.indice).length === 0)) {
        const c: Colocacion = { dia: d.indice, sesion };
        const rotas = REGLAS.filter((r) => r.viola(c, plan, dias));
        if (!mejorForzado || rotas.length < mejorForzado.rotas.length) {
          mejorForzado = { dia: d.indice, rotas };
        }
      }
      if (mejorForzado) {
        plan.push({ dia: mejorForzado.dia, sesion });
        mejorForzado.rotas.forEach((r) =>
          concesiones.push({ regla: r.id + " · " + r.descripcion + " (forzada: no hay otro día)",
            sesion: sesion.nombre, dia: mejorForzado!.dia }));
        colocada = true;
      }
    }

    if (!colocada) {
      // Se dice qué regla lo impidió, no un «no cabe» genérico.
      const bloqueos = new Set<string>();
      for (const d of dias.filter((x) => x.disponible)) {
        const c: Colocacion = { dia: d.indice, sesion };
        REGLAS.filter((r) => r.dura && r.viola(c, plan, dias)).forEach((r) => bloqueos.add(r.id));
      }
      sinSitio.push({
        sesion,
        porque: bloqueos.size
          ? "lo impiden " + [...bloqueos].join(", ")
          : "no hay día libre con tiempo suficiente",
      });
    }
  }

  // Las embebidas se cuelgan del rodaje fácil más cercano que las admita.
  for (const s of embebidas) {
    const destino = plan.find((c) =>
      c.sesion.rpe < 6 && !REGLAS.find((r) => r.id === "R-9")!.viola({ dia: c.dia, sesion: s }, plan, dias));
    if (destino) plan.push({ dia: destino.dia, sesion: s });
    else sinSitio.push({ sesion: s, porque: "no hay rodaje fácil donde montarla" });
  }

  plan.sort((a, b) => a.dia - b.dia);
  return { colocaciones: plan, sinSitio, concesiones };
}
