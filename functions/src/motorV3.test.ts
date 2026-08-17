import { describe, it, expect } from "vitest";
import { ventanaDe, dosisPermitida, rankear, FilaRanking } from "./motorV3";
import { SEMILLA, TAPER } from "./motorConfig";
import { Eje } from "./perfil";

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
