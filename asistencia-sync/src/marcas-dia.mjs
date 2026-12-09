// Descarga las marcas de GeoVictoria de uno o más días (FECHAS=yyyyMMdd,yyyyMMdd)
// a marcas-<fecha>.json, para armar el informe "MARCAS" (quién marcó ese día,
// con turno, entrada, salida). Uso manual vía workflow marcas-dia.yml.
import { writeFileSync } from "node:fs";
import { gvLogin, gvActiveUsers, gvUserList, gvAttendanceBookAll, normalizeRut } from "./gv.mjs";

const key = process.env.GEOVICTORIA_KEY;
const secret = process.env.GEOVICTORIA_SECRET;
if (!key || !secret) throw new Error("Faltan GEOVICTORIA_KEY / GEOVICTORIA_SECRET");
const fechas = (process.env.FECHAS ?? "").split(",").map((s) => s.trim()).filter(Boolean);
if (!fechas.length || fechas.some((f) => !/^\d{8}$/.test(f))) throw new Error("FECHAS debe ser yyyyMMdd[,yyyyMMdd]");

const token = await gvLogin(key, secret);
const activos = await gvActiveUsers(token);
let lista = [];
try { lista = await gvUserList(token); } catch (e) { console.warn(String(e)); }
const porRut = new Map();
for (const u of [...lista, ...activos]) {
  if (!u.Identifier) continue;
  const rut = normalizeRut(u.Identifier);
  porRut.set(rut, { ...(porRut.get(rut) ?? {}), ...u });
}
console.log(`usuarios: ${porRut.size} (activos ${activos.length}, lista ${lista.length})`);

for (const fecha of fechas) {
  const users = await gvAttendanceBookAll(token, [...porRut.keys()], { desde: fecha, hasta: fecha });
  const salida = [];
  for (const u of users) {
    const extra = porRut.get(normalizeRut(u.Identifier ?? "")) ?? {};
    for (const dia of u.PlannedInterval ?? []) {
      if (!(dia.Punches ?? []).length) continue;
      salida.push({
        Identifier: u.Identifier, Name: u.Name, LastName: u.LastName,
        GroupDescription: u.GroupDescription ?? extra.GroupDescription,
        PositionDescription: extra.PositionDescription, Enabled: extra.Enabled,
        dia,
      });
    }
  }
  writeFileSync(`marcas-${fecha}.json`, JSON.stringify(salida, null, 1));
  if (process.env.DEBUG_RUTS) {
    const quiero = new Set(process.env.DEBUG_RUTS.split(",").map(normalizeRut));
    const crudos = users.filter((u) => quiero.has(normalizeRut(u.Identifier ?? "")));
    writeFileSync(`debug-${fecha}.json`, JSON.stringify(crudos, null, 1));
  }
  console.log(`${fecha}: ${users.length} usuarios consultados, ${salida.length} con marcas`);
}
