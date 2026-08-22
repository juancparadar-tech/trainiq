import { describe, it, expect } from "vitest";
import {
  ventanaDe, dosisPermitida, rankear, FilaRanking, numeroSemanaCiclo, kmDeSesion, paceRapidoSegKm,
} from "./motorV3";
import { SEMILLA, TAPER } from "./motorConfig";
import { Eje } from "./perfil";
import { Paso } from "./catalogo";

describe("kmDeSesion — mide la distancia REAL (extremo rápido de la banda), no adivina", () => {
  const UMBRAL = 300; // 5:00/km
  const CONF = 0; // sin confianza -> ensanche máximo, el caso que motivó el fix

  it("un tramo único a zona 4 (ritmo umbral) usa el extremo rápido, no el centro", () => {
    // BUG CORREGIDO: el centro (RITMO_ZONA[4]=1.00 -> 300 s/km, 6km) SUBESTIMA
    // la distancia real -- paceDe() banda hacia más rápido, y ese es el
    // ritmo que de verdad corre el atleta si sigue el extremo veloz.
    const pasos: Paso[] = [{ tipo: "principal", min: 30, zona: 4 }];
    const km = kmDeSesion(pasos, UMBRAL, CONF);
    expect(km).toBeGreaterThan(6);
    expect(km).toBeCloseTo(30 * 60 / paceRapidoSegKm(4, UMBRAL, CONF), 5);
  });

  it("suma tramos de distinta zona a su propio extremo rápido (caso real: larga-ritmo-carrera)", () => {
    const pasos: Paso[] = [
      { tipo: "calentamiento", min: 12, zona: 2 },
      { tipo: "principal", min: 30, zona: 2 },
      { tipo: "principal", min: 20, zona: 3 },
      { tipo: "principal", min: 12, zona: 2 },
      { tipo: "enfriamiento", min: 8, zona: 2 },
    ];
    const kmZ2 = (12 + 30 + 12 + 8) * 60 / paceRapidoSegKm(2, UMBRAL, CONF);
    const kmZ3 = 20 * 60 / paceRapidoSegKm(3, UMBRAL, CONF);
    expect(kmDeSesion(pasos, UMBRAL, CONF)).toBeCloseTo(kmZ2 + kmZ3, 5);
  });

  it("reps + recuperación se cuentan -- no solo el primer bloque", () => {
    const pasos: Paso[] = [
      { tipo: "principal", min: 5, zona: 4, reps: 4, recuperacionMin: 2 },
    ];
    const kmTrabajo = (5 * 4 * 60) / paceRapidoSegKm(4, UMBRAL, CONF);
    const kmRec = (2 * 3 * 60) / paceRapidoSegKm(1, UMBRAL, CONF);
    expect(kmDeSesion(pasos, UMBRAL, CONF)).toBeCloseTo(kmTrabajo + kmRec, 5);
  });

  it("el caso real que motivó el fix: larga-ritmo-carrera pasa la distancia de una media maratón", () => {
    // Reconstruye la plantilla real (catalogo.ts, larga-ritmo-carrera) con
    // dosisUsada clampeada a su dosisMax=60 y un umbral plausible.
    const pasos: Paso[] = [
      { tipo: "calentamiento", min: 12, zona: 2 },
      { tipo: "principal", min: 30, zona: 2 },
      { tipo: "principal", min: 60, zona: 3 },
      { tipo: "principal", min: 12, zona: 2 },
      { tipo: "enfriamiento", min: 8, zona: 2 },
    ];
    // Con confianza baja (el caso real reportado, ~44%) el ensanche empuja el
    // extremo rápido todavía más veloz -- justo lo que dejaba pasar la
    // versión anterior (medía con el ritmo central).
    const km = kmDeSesion(pasos, 300, 0.44);
    expect(km).toBeGreaterThan(21.1);
  });

  it("paceRapidoSegKm nunca ensancha más rápido en Z4 -- el techo IR_MAX_UMBRAL no lo mueve la confianza", () => {
    const conConfianza = paceRapidoSegKm(4, UMBRAL, 0.9);
    const sinConfianza = paceRapidoSegKm(4, UMBRAL, 0.1);
    expect(sinConfianza).toBe(conConfianza);
  });

  it("paceRapidoSegKm SÍ se ensancha (más rápido) con menos confianza fuera de Z4", () => {
    const conConfianza = paceRapidoSegKm(3, UMBRAL, 0.9);
    const sinConfianza = paceRapidoSegKm(3, UMBRAL, 0.1);
    expect(sinConfianza).toBeLessThan(conConfianza);
  });
});

describe("numeroSemanaCiclo — invariante entre corridas (BUG: plan plano / sin descarga)", () => {
  it("la MISMA fecha absoluta cae en el mismo número de mesociclo sin importar cuándo se calcule", () => {
    // Ciclo de 84 días (12 semanas), carrera fija. Una fecha absoluta a
    // 63 días de la carrera cae en "semana transcurrida" = 84-63=21 -> 21/7+1=4.
    const duracionCiclo = 84;
    // "Hoy" en la corrida 1 es esa fecha misma: diasRest=63.
    expect(numeroSemanaCiclo(63, duracionCiclo, 0)).toBe(4);
    // Una corrida ANTERIOR (una semana antes), proyectando esa misma fecha
    // absoluta 1 semana hacia el futuro (w=1): diasRest para esa fecha sigue
    // siendo 63 (es la misma fecha absoluta), solo cambia cómo se llegó ahí.
    expect(numeroSemanaCiclo(63, duracionCiclo, 1)).toBe(4);
    // Una corrida POSTERIOR (una semana después), mirando esa misma fecha
    // como si fuera "la semana pasada" -- diasRest sigue siendo 63 porque es
    // la MISMA fecha de calendario. El resultado no puede cambiar.
    expect(numeroSemanaCiclo(63, duracionCiclo, -1)).toBe(4);
  });

  it("BUG que corrige: el índice de loop (w) SÍ cambiaba entre corridas -- por eso no servía como ancla", () => {
    // Antes el número de semana era simplemente w+1: distinto en cada corrida
    // para la MISMA fecha, según cuántas semanas de por medio hubiera hasta
    // "hoy" en esa corrida particular. Confirmamos que el reemplazo (anclado
    // a diasRest/duracionCiclo) NO tiene esa dependencia.
    const w1 = 2, w2 = 5;   // dos corridas distintas mirando la misma fecha
    expect(w1 + 1).not.toBe(w2 + 1);   // el bug: números distintos
    expect(numeroSemanaCiclo(60, 84, w1)).toBe(numeroSemanaCiclo(60, 84, w2)); // el fix: mismo número
  });

  it("cada cuarta semana del mesociclo es descarga, de forma estable", () => {
    const duracionCiclo = 112; // 16 semanas
    // Semanas transcurridas 3 (mesociclo 4), 7 (mesociclo 8), 11 (mesociclo 12) -> descarga.
    for (const transcurrido of [21, 49, 77]) {
      const n = numeroSemanaCiclo(duracionCiclo - transcurrido, duracionCiclo, 0);
      expect(n % 4).toBe(0);
    }
  });

  it("sin fecha de carrera (duracionCiclo null), cae al índice de loop -- no rompe", () => {
    expect(numeroSemanaCiclo(null, null, 3)).toBe(4);
    expect(numeroSemanaCiclo(50, null, 3)).toBe(4);
  });
});

describe("ventanaDe — ejes con K alto toleran ir por detrás hasta tarde", () => {
  it("sin fecha de carrera o sin duracion de ciclo, ventana plena (1)", () => {
    expect(ventanaDe("base", null, 100)).toBe(1);
    expect(ventanaDe("base", 50, null)).toBe(1);
    expect(ventanaDe("base", 50, 0)).toBe(1);
  });

  it("a mitad de ciclo, resistFatiga (K alto) conserva mas ventana que velocidad (K bajo)", () => {
    const vResist = ventanaDe("resistFatiga", 50, 100); // K=1.60
    const vVel = ventanaDe("velocidad", 50, 100);        // K=0.35
    expect(vResist).toBeGreaterThan(vVel);
  });

  it("al inicio del ciclo (dias restantes = duracion total), ventana siempre plena", () => {
    expect(ventanaDe("velocidad", 100, 100)).toBeCloseTo(1, 5);
    expect(ventanaDe("resistFatiga", 100, 100)).toBeCloseTo(1, 5);
  });

  it("el dia de la carrera (0 dias restantes), ventana en 0 para todos los ejes", () => {
    expect(ventanaDe("base", 0, 100)).toBe(0);
    expect(ventanaDe("resistFatiga", 0, 100)).toBe(0);
  });
});

describe("dosisPermitida — el minimo de varios techos independientes", () => {
  const ctxBase = { readiness: 0, capacidadDemostrada: null, diasDisponibles: 6, enTaper: false, esFondo: false };

  it("cronica cero no da dosis cero: la semilla evita multiplicar por cero", () => {
    const r = dosisPermitida("umbral", 0, ctxBase);
    expect(r.dosis).toBeGreaterThanOrEqual(Math.round(SEMILLA.umbral));
    expect(r.limitante).toBe("rampa");
  });

  it("readiness muy bajo recorta la dosis y queda marcado como limitante", () => {
    const normal = dosisPermitida("base", 200, { ...ctxBase, readiness: 0 });
    const fatigado = dosisPermitida("base", 200, { ...ctxBase, readiness: -30 });
    expect(fatigado.dosis).toBeLessThan(normal.dosis);
    expect(fatigado.limitante).toBe("readiness");
  });

  it("pocos dias disponibles recorta, salvo que sea la sesion de fondo", () => {
    const conPocosDias = dosisPermitida("umbral", 200, { ...ctxBase, diasDisponibles: 3 });
    const fondoConPocosDias = dosisPermitida("umbral", 200, { ...ctxBase, diasDisponibles: 3, esFondo: true });
    expect(conPocosDias.limitante).toBe("días disponibles");
    expect(fondoConPocosDias.limitante).not.toBe("días disponibles");
  });

  it("en taper, el techo del taper siempre bloquea y domina sobre los demas", () => {
    const r = dosisPermitida("umbral", 300, { ...ctxBase, enTaper: true, diaTaper: 1 });
    expect(r.limitante).toBe("taper");
    const techoTaper = r.techos.find(t => t.nombre === "taper")!;
    expect(techoTaper.bloquea).toBe(true);
  });

  it("diaTaper = TAPER.dias (recien entrando al taper, lejos de la carrera) permite mas dosis que diaTaper = 1 (el dia antes de correr)", () => {
    const lejos = dosisPermitida("umbral", 300, { ...ctxBase, enTaper: true, diaTaper: TAPER.dias });
    const cerca = dosisPermitida("umbral", 300, { ...ctxBase, enTaper: true, diaTaper: 1 });
    expect(lejos.dosis).toBeGreaterThanOrEqual(cerca.dosis);
  });

  it("capacidad demostrada nunca es un techo que bloquee (es limite informativo, no duro)", () => {
    const r = dosisPermitida("base", 100, { ...ctxBase, capacidadDemostrada: 50 });
    const techoCD = r.techos.find(t => t.nombre === "capacidad demostrada")!;
    expect(techoCD.bloquea).toBe(false);
  });
});

function filaBase(overrides: Partial<Parameters<typeof rankear>[0][0]> = {}) {
  return {
    eje: "base" as Eje, brechaEfectiva: 0, brecha: 0, peso: 0.5,
    confianza: 0.8, entrenabilidad: 0.7, diasSinEstimulo: 10,
    ...overrides,
  };
}

describe("rankear — ordena de mayor a menor prioridad", () => {
  it("ordena descendente por prioridad", () => {
    const filas = [
      filaBase({ eje: "base", brechaEfectiva: 0.1, peso: 0.2 }),
      filaBase({ eje: "umbral", brechaEfectiva: 0.9, peso: 0.9 }),
    ];
    const r = rankear(filas, 60, 120);
    expect(r[0].eje).toBe("umbral");
    expect(r[0].prioridad).toBeGreaterThanOrEqual(r[1].prioridad);
  });

  it("un eje abandonado hace mucho tiempo lo dice en 'porque'", () => {
    const filas = [filaBase({ eje: "durabilidad", diasSinEstimulo: 200 })];
    const r = rankear(filas, 60, 120);
    expect(r[0].porque).toContain("abandonado hace");
  });

  it("confianza en el piso queda marcada como 'compite amortiguado'", () => {
    const filas = [filaBase({ eje: "vo2", confianza: 0.1, brecha: 0.1, peso: 0.3, diasSinEstimulo: 5 })];
    const r = rankear(filas, 60, 120);
    expect(r[0].porque).toMatch(/amortiguado/);
    // La confianza real (0.1) nunca reduce la prioridad por debajo del piso.
    expect(r[0].confianza).toBe(0.1);
  });

  it("entrenabilidad ausente usa el valor por defecto (0.7), no revienta", () => {
    const filas = [{ eje: "base" as Eje, brechaEfectiva: 0.2, brecha: 0.2, peso: 0.5, confianza: 0.8, diasSinEstimulo: 5 }];
    const r = rankear(filas, 60, 120);
    expect(r[0].entrenabilidad).toBe(0.7);
  });
});
