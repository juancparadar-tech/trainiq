import { describe, it, expect } from "vitest";
import { paceNatacion, elegirZonaNatacion, construirSesionNatacion } from "./natacion";

// Umbral real del atleta piloto (dado por el coach): 1:50/100m = 110s.
const UMBRAL = 110;

describe("paceNatacion", () => {
  it("umbral es más rápido que base, que es más rápido que recuperación", () => {
    const rec = paceNatacion(UMBRAL, "recuperacion");
    const base = paceNatacion(UMBRAL, "base");
    const umb = paceNatacion(UMBRAL, "umbral");
    expect(rec.min).toBeGreaterThan(base.min);
    expect(base.min).toBeGreaterThan(umb.min);
  });

  it("la zona umbral queda centrada muy cerca del umbral real", () => {
    const umb = paceNatacion(UMBRAL, "umbral");
    expect(umb.min).toBeLessThanOrEqual(UMBRAL);
    expect(umb.max).toBeGreaterThanOrEqual(UMBRAL);
    expect(umb.max - umb.min).toBeLessThan(10);
  });
});

describe("elegirZonaNatacion", () => {
  it("con fatiga (TSB < -10) elige recuperación", () => {
    expect(elegirZonaNatacion(-15).zona).toBe("recuperacion");
  });
  it("sin fatiga elige base aeróbica", () => {
    expect(elegirZonaNatacion(5).zona).toBe("base");
  });
});

describe("construirSesionNatacion", () => {
  it("respeta el tope de 40 minutos aunque el atleta tenga más tiempo", () => {
    const s = construirSesionNatacion(90, 5, UMBRAL);
    expect(s.minTotales).toBe(40);
  });

  it("no baja de 15 minutos aunque el atleta tenga menos tiempo", () => {
    const s = construirSesionNatacion(5, 5, UMBRAL);
    expect(s.minTotales).toBe(15);
  });

  it("siempre trae calentamiento, principal y enfriamiento", () => {
    const s = construirSesionNatacion(30, 5, UMBRAL);
    const tipos = s.pasos.map((p) => p.tipo);
    expect(tipos).toEqual(["calentamiento", "principal", "enfriamiento"]);
  });

  it("en recuperación el bloque principal es continuo (sin repeticiones)", () => {
    const s = construirSesionNatacion(30, -15, UMBRAL);
    const ppal = s.pasos.find((p) => p.tipo === "principal")!;
    expect(ppal.zona).toBe("recuperacion");
    expect(ppal.reps).toBeUndefined();
  });

  it("en base aeróbica el bloque principal viene en repeticiones con descanso", () => {
    const s = construirSesionNatacion(30, 5, UMBRAL);
    const ppal = s.pasos.find((p) => p.tipo === "principal")!;
    expect(ppal.zona).toBe("base");
    expect(ppal.reps).toBeGreaterThan(1);
    expect(ppal.recuperacionSeg).toBeGreaterThan(0);
  });

  it("todas las distancias son múltiplos de 25m (piscina estándar)", () => {
    const s = construirSesionNatacion(35, 5, UMBRAL);
    for (const p of s.pasos) expect(p.distM % 25).toBe(0);
  });

  it("la distancia total es razonable para el tiempo disponible (no 3x ni 0.3x)", () => {
    const s = construirSesionNatacion(30, 5, UMBRAL);
    // A ritmo base (~2:00/100m aprox con este umbral) 30 min rinden bastante
    // menos de 30*100=3000m por el calentamiento/enfriamiento más lentos.
    expect(s.distTotalM).toBeGreaterThan(800);
    expect(s.distTotalM).toBeLessThan(2200);
  });
});
