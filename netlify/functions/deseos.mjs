import { getStore } from "@netlify/blobs";
import { createHash } from "node:crypto";

const SALT = "amigo-secreto-2026";

const json = (data, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });

const clave = (nombre) =>
  nombre
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");

const hashPin = (pin) => createHash("sha256").update(SALT + ":" + pin).digest("hex");

const limpiar = (s, max) => String(s ?? "").trim().slice(0, max);

const publico = (p) => ({
  nombre: p.nombre,
  genero: p.genero || "",
  regalos: p.regalos,
  actualizado: p.actualizado,
});

export default async (req) => {
  const store = getStore({ name: "amigo-secreto", consistency: "strong" });

  if (req.method === "GET") {
    const { blobs } = await store.list();
    const lista = [];
    for (const b of blobs) {
      const p = await store.get(b.key, { type: "json" });
      if (p) lista.push(publico(p));
    }
    lista.sort((a, b) => a.nombre.localeCompare(b.nombre, "es"));
    return json({ participantes: lista });
  }

  if (req.method !== "POST") return json({ error: "Método no permitido" }, 405);

  let body;
  try {
    body = await req.json();
  } catch {
    return json({ error: "Datos inválidos" }, 400);
  }

  const nombre = limpiar(body.nombre, 40);
  const pin = limpiar(body.pin, 8);
  const key = clave(nombre);
  if (!nombre || !key) return json({ error: "Escribe tu nombre." }, 400);
  if (!/^\d{4}$/.test(pin)) return json({ error: "El PIN debe tener 4 números." }, 400);

  const existente = await store.get(key, { type: "json" });
  const admin = process.env.ADMIN_PIN && pin === process.env.ADMIN_PIN;
  const pinOk = existente && (existente.pin === hashPin(pin) || admin);

  if (body.accion === "cargar") {
    if (!existente) return json({ error: "No encontramos ese nombre. Revisa cómo lo escribiste." }, 404);
    if (!pinOk) return json({ error: "El PIN no coincide." }, 403);
    return json({ participante: publico(existente) });
  }

  if (body.accion === "borrar") {
    if (!existente) return json({ error: "No encontramos ese nombre." }, 404);
    if (!pinOk) return json({ error: "El PIN no coincide." }, 403);
    await store.delete(key);
    return json({ ok: true });
  }

  if (body.accion === "guardar") {
    if (existente && !pinOk)
      return json({ error: "Ese nombre ya está registrado. Si eres tú, usa tu PIN; si no, agrega tu apellido." }, 409);

    const regalos = (Array.isArray(body.regalos) ? body.regalos : [])
      .slice(0, 3)
      .map((r) => ({ texto: limpiar(r?.texto, 80), nota: limpiar(r?.nota, 120), link: limpiar(r?.link, 300) }))
      .map((r) => ({ ...r, link: /^https?:\/\//i.test(r.link) ? r.link : "" }));

    if (!regalos.some((r) => r.texto)) return json({ error: "Escribe al menos un regalo." }, 400);

    const registro = {
      nombre,
      genero: ["h", "m"].includes(body.genero) ? body.genero : "",
      regalos,
      pin: existente && admin ? existente.pin : hashPin(pin),
      creado: existente?.creado || new Date().toISOString(),
      actualizado: new Date().toISOString(),
    };
    await store.setJSON(key, registro);
    return json({ ok: true, participante: publico(registro) });
  }

  return json({ error: "Acción no válida" }, 400);
};

export const config = { path: "/api/deseos" };
