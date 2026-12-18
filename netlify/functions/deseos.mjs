import { getStore } from "@netlify/blobs";
import { createHash, randomInt } from "node:crypto";

const SALT = "amigo-secreto-2026";
const SORTEO_KEY = "sorteo";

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
const publico = (p) => ({ nombre: p.nombre, genero: p.genero || "", regalos: p.regalos, actualizado: p.actualizado });
const adminPin = () => {
  let v = "";
  try { v = (globalThis.Netlify && Netlify.env.get("ADMIN_PIN")) || ""; } catch {}
  return String(v || process.env.ADMIN_PIN || "").trim();
};
const esAdmin = (pin) => Boolean(adminPin()) && String(pin).trim() === adminPin();

// Mezcla y arma un solo círculo: cada uno le regala al siguiente. Nadie se saca a sí mismo.
function armarSorteo(keys) {
  const a = [...keys];
  for (let i = a.length - 1; i > 0; i--) {
    const j = randomInt(i + 1);
    [a[i], a[j]] = [a[j], a[i]];
  }
  const asignaciones = {};
  a.forEach((k, i) => (asignaciones[k] = a[(i + 1) % a.length]));
  return asignaciones;
}

export default async (req) => {
  const store = getStore({ name: "amigo-secreto", consistency: "strong" });
  const control = getStore({ name: "amigo-secreto-control", consistency: "strong" });
  const sorteo = await control.get(SORTEO_KEY, { type: "json" });

  const leerTodos = async () => {
    const { blobs } = await store.list();
    const out = [];
    for (const b of blobs) {
      const p = await store.get(b.key, { type: "json" });
      if (p) out.push({ key: b.key, ...p });
    }
    return out;
  };

  if (req.method === "GET") {
    const todos = await leerTodos();
    const lista = todos.map(publico).sort((a, b) => a.nombre.localeCompare(b.nombre, "es"));
    return json({
      participantes: lista,
      sorteo: sorteo ? { realizado: true, fecha: sorteo.fecha } : { realizado: false },
    });
  }

  if (req.method !== "POST") return json({ error: "Método no permitido" }, 405);

  let body;
  try {
    body = await req.json();
  } catch {
    return json({ error: "Datos inválidos" }, 400);
  }

  const pin = limpiar(body.pin, 8);

  /* ---------- Acciones del organizador ---------- */
  if (body.accion === "reset-pin") {
    if (!adminPin()) return json({ error: "Falta configurar el PIN de organizador en Netlify." }, 500);
    if (!esAdmin(pin)) return json({ error: "PIN de organizador incorrecto." }, 403);
    const k = clave(limpiar(body.nombre, 40));
    const nuevo = limpiar(body.nuevoPin, 4);
    if (!/^\d{4}$/.test(nuevo)) return json({ error: "El PIN nuevo debe tener 4 números." }, 400);
    const p = k && (await store.get(k, { type: "json" }));
    if (!p) return json({ error: "No encontramos a esa persona." }, 404);
    p.pin = hashPin(nuevo);
    await store.setJSON(k, p);
    return json({ ok: true, nombre: p.nombre });
  }

  if (body.accion === "sorteo" || body.accion === "estado-sorteo") {
    if (!adminPin()) return json({ error: "Falta configurar el PIN de organizador en Netlify." }, 500);
    if (!esAdmin(pin)) return json({ error: "PIN de organizador incorrecto." }, 403);

    const todos = await leerTodos();

    if (body.accion === "estado-sorteo") {
      return json({
        realizado: Boolean(sorteo),
        fecha: sorteo?.fecha || null,
        personas: todos
          .map((p) => ({
            nombre: p.nombre,
            enSorteo: Boolean(sorteo?.asignaciones?.[p.key]),
            visto: Boolean(sorteo?.vistos?.[p.key]),
          }))
          .sort((a, b) => a.nombre.localeCompare(b.nombre, "es")),
      });
    }

    if (sorteo && !body.rehacer) return json({ error: "El sorteo ya está hecho." }, 409);
    if (todos.length < 3) return json({ error: "Se necesitan al menos 3 personas anotadas para sortear." }, 400);

    const nuevo = {
      fecha: new Date().toISOString(),
      asignaciones: armarSorteo(todos.map((p) => p.key)),
      vistos: {},
    };
    await control.setJSON(SORTEO_KEY, nuevo);
    return json({ ok: true, total: todos.length, fecha: nuevo.fecha });
  }

  /* ---------- Acciones de cada participante ---------- */
  const nombre = limpiar(body.nombre, 40);
  const key = clave(nombre);
  if (!nombre || !key) return json({ error: "Escribe tu nombre." }, 400);
  if (!/^\d{4}$/.test(pin)) return json({ error: "El PIN debe tener 4 números." }, 400);

  const existente = await store.get(key, { type: "json" });
  const admin = esAdmin(pin);
  const pinOk = existente && (existente.pin === hashPin(pin) || admin);

  if (body.accion === "mi-amigo") {
    if (!sorteo) return json({ error: "El sorteo todavía no se realiza. Vuelve a revisar más tarde." }, 409);
    if (!existente) return json({ error: "No encontramos ese nombre. Revisa cómo lo escribiste." }, 404);
    if (existente.pin !== hashPin(pin)) return json({ error: "El PIN no coincide." }, 403);
    const destino = sorteo.asignaciones[key];
    if (!destino) return json({ error: "Te anotaste después del sorteo, así que no quedaste incluido. Habla con el organizador." }, 409);
    const amigo = await store.get(destino, { type: "json" });
    if (!amigo) return json({ error: "La persona que te tocó ya no está en la lista. Avísale al organizador." }, 409);
    if (!sorteo.vistos?.[key]) {
      sorteo.vistos = { ...(sorteo.vistos || {}), [key]: new Date().toISOString() };
      await control.setJSON(SORTEO_KEY, sorteo);
    }
    return json({ amigo: publico(amigo) });
  }

  if (body.accion === "cargar") {
    if (!existente) return json({ error: "No encontramos ese nombre. Revisa cómo lo escribiste." }, 404);
    if (!pinOk) return json({ error: "El PIN no coincide." }, 403);
    return json({ participante: publico(existente) });
  }

  if (body.accion === "borrar") {
    if (!existente) return json({ error: "No encontramos ese nombre." }, 404);
    if (!pinOk) return json({ error: "El PIN no coincide." }, 403);
    if (sorteo && !admin) return json({ error: "El sorteo ya se hizo, así que no puedes borrar tu lista. Puedes editarla." }, 409);
    await store.delete(key);
    return json({ ok: true });
  }

  if (body.accion === "guardar") {
    if (existente && !pinOk)
      return json({ error: "Ese nombre ya está registrado. Si eres tú, usa tu PIN; si no, agrega tu apellido." }, 409);
    if (!existente && sorteo && !admin)
      return json({ error: "El sorteo ya se realizó y las inscripciones están cerradas. Habla con el organizador." }, 409);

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
