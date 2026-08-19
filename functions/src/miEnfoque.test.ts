import { describe, it, expect } from "vitest";
import { explicarEnfoque, EJE_NOMBRE_ATLETA, RankingSimple } from "./miEnfoque";

describe("explicarEnfoque — nunca expone jerga ni numeros crudos", () => {
  it("sin ranking, no hay mensaje (silencio mejor que inventar)", () => {
    expect(explicarEnfoque([], null)).toBeNull();
  });

  it("traduce el eje ganador a lenguaje llano", () => {
    const ranking: RankingSimple[] = [{ eje: "resistFatiga", prioridad: 0.445 }];
    const r = explicarEnfoque(ranking, "es la brecha más grande");
    expect(r).not.toBeNull();
    expect(r!.ejeNombre).toBe(EJE_NOMBRE_ATLETA.resistFatiga);
    expect(r!.mensaje).not.toMatch(/\d\.\d/); // sin numeros decimales crudos
    expect(r!.mensaje).not.toMatch(/prioridad|confianza|brechaEfectiva/i);
  });

  it("reconoce el motivo 'abandonado hace N dias' aunque N varie", () => {
    const ranking: RankingSimple[] = [{ eje: "durabilidad", prioridad: 0.4 }];
    const r = explicarEnfoque(ranking, "abandonado hace 26 días");
    expect(r!.mensaje).toContain("sin trabajarlo");
  });

  it("incluye el segundo eje si existe", () => {
    const ranking: RankingSimple[] = [
      { eje: "base", prioridad: 0.5 }, { eje: "umbral", prioridad: 0.3 },
    ];
    const r = explicarEnfoque(ranking, "está cubierto");
    expect(r!.segundoEjeNombre).toBe(EJE_NOMBRE_ATLETA.umbral);
  });

  it("sin segundo eje, no revienta", () => {
    const ranking: RankingSimple[] = [{ eje: "vo2", prioridad: 0.2 }];
    const r = explicarEnfoque(ranking, null);
    expect(r!.segundoEjeNombre).toBeNull();
  });

  it("los siete ejes tienen nombre en lenguaje llano, ninguno vacio", () => {
    const ejes = Object.keys(EJE_NOMBRE_ATLETA);
    expect(ejes.length).toBe(7);
    for (const e of ejes) {
      expect(EJE_NOMBRE_ATLETA[e as keyof typeof EJE_NOMBRE_ATLETA].length).toBeGreaterThan(3);
    }
  });
});
