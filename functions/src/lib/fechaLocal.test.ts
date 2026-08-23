import { describe, it, expect } from "vitest";
import { hoyLocal, lunesLocal, TZ_APP } from "./fechaLocal";

describe("hoyLocal — hoy del atleta (Bogotá), no del server (UTC)", () => {
  it("devuelve YYYY-MM-DD", () => {
    expect(hoyLocal()).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });

  it("TZ_APP es Bogotá", () => {
    expect(TZ_APP).toBe("America/Bogota");
  });

  it("nunca puede estar un día por delante de la fecha UTC del server", () => {
    // Bogotá es UTC-5 todo el año: la fecha local nunca puede ir por
    // delante de la fecha UTC del server -- si acaso, un día por detrás
    // (entre las 19:00 y las 23:59 hora de Bogotá).
    const utcHoy = new Date().toISOString().slice(0, 10);
    expect(hoyLocal() <= utcHoy).toBe(true);
  });
});

describe("lunesLocal — lunes de la semana en curso, en hora de Bogotá", () => {
  it("devuelve YYYY-MM-DD", () => {
    expect(lunesLocal()).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });

  it("cae siempre en lunes", () => {
    const d = new Date(lunesLocal() + "T12:00:00Z");
    expect(d.getUTCDay()).toBe(1); // 0=domingo, 1=lunes
  });

  it("nunca es posterior a hoy", () => {
    expect(lunesLocal() <= hoyLocal()).toBe(true);
  });

  it("está a lo sumo 6 días antes de hoy", () => {
    const dias = (Date.parse(hoyLocal() + "T12:00:00Z") - Date.parse(lunesLocal() + "T12:00:00Z")) / 86400000;
    expect(dias).toBeGreaterThanOrEqual(0);
    expect(dias).toBeLessThanOrEqual(6);
  });
});
