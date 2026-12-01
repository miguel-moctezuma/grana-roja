const TZ = "America/Monterrey";
const PRIMER_DIA = "2026-11-27";
const TOTAL = 24;
const CODIGO_CON_CUPON_FIGS = "F52";

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
};

function json(data, status = 200, headers = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json", ...CORS, ...headers },
  });
}

function fechaMonterrey(instante) {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit",
  }).format(instante);
}

function numeroDeDia(fecha) {
  const actual = Date.parse(fecha + "T00:00:00Z");
  const inicio = Date.parse(PRIMER_DIA + "T00:00:00Z");
  return Math.floor((actual - inicio) / 86400000) + 1;
}

function leerCalendario(env) {
  const codigos = (env.CODES || "").split(",").map(codigo => codigo.trim()).filter(Boolean);
  const permitidos = new Set(codigos);
  if (codigos.length !== TOTAL || permitidos.size !== TOTAL) return null;

  const inicio = Date.parse(PRIMER_DIA + "T00:00:00Z");
  const plan = Object.fromEntries(codigos.map((codigo, indice) => [
    new Date(inicio + indice * 86400000).toISOString().slice(0, 10),
    codigo,
  ]));
  const fechas = Object.entries(plan).sort(([a], [b]) => a.localeCompare(b));
  if (!Object.hasOwn(plan, PRIMER_DIA)) return null;
  const programados = new Set();
  for (const [fecha, codigo] of fechas) {
    const instante = new Date(fecha + "T00:00:00Z");
    if (!/^\d{4}-\d{2}-\d{2}$/.test(fecha) || !Number.isFinite(+instante) ||
        instante.toISOString().slice(0, 10) !== fecha || fecha < PRIMER_DIA ||
        !permitidos.has(codigo) || programados.has(codigo)) return null;
    programados.add(codigo);
  }
  return { codigos, fechas };
}

function regalosPendientes(calendario, estado, fecha) {
  if (!calendario) return [];
  const usados = new Set(Object.entries(estado.regalos).map(([id, turno]) =>
    estado.codigosApertura[id] || calendario.codigos[turno - 1]
  ));
  return calendario.fechas.filter(([dia, codigo]) => dia <= fecha && !usados.has(codigo));
}

async function leerEstado(env) {
  const raw = await env.PROGRESO.get("estado");
  const estado = raw ? JSON.parse(raw) : {};
  estado.regalos ||= {};
  estado.dias ||= {};
  estado.fechasApertura ||= {};
  estado.codigosApertura ||= {};
  return estado;
}

const MAX_FOTO = 3 * 1024 * 1024;

function esAdmin(acceso, env) {
  return Boolean(env.ADMIN_CODE && env.ADMIN_CODE !== env.ACCESS_CODE && acceso === env.ADMIN_CODE);
}

async function cargarFoto(request, env) {
  const longitud = Number(request.headers.get("Content-Length"));
  if (longitud > MAX_FOTO + 64 * 1024) return json({ ok: false, reason: "tamano" }, 413);
  let datos;
  try {
    datos = await request.formData();
  } catch {
    return json({ ok: false, reason: "cuerpo" }, 400);
  }
  if (!esAdmin(datos.get("acceso"), env)) return json({ ok: false, reason: "acceso" }, 403);
  const turno = Number(datos.get("turno"));
  if (!Number.isInteger(turno) || turno < 1 || turno > TOTAL) return json({ ok: false, reason: "foto" }, 400);
  const archivo = datos.get("foto");
  if (!(archivo instanceof Blob) || !archivo.size) return json({ ok: false, reason: "formato" }, 400);
  if (archivo.size > MAX_FOTO) return json({ ok: false, reason: "tamano" }, 413);
  const bytes = await archivo.arrayBuffer();
  const inicio = new Uint8Array(bytes, 0, Math.min(bytes.byteLength, 12));
  const coincide = (firma, offset = 0) => firma.every((byte, i) => inicio[offset + i] === byte);
  const tipo = coincide([255, 216, 255]) ? "image/jpeg"
    : coincide([137, 80, 78, 71, 13, 10, 26, 10]) ? "image/png"
    : coincide([82, 73, 70, 70]) && coincide([87, 69, 66, 80], 8) ? "image/webp" : null;
  if (!tipo) return json({ ok: false, reason: "formato" }, 400);
  const id = Date.now() + "-" + crypto.randomUUID();
  await env.PROGRESO.put("foto:" + turno + ":" + id, bytes, { metadata: { tipo } });
  return json({ ok: true });
}

export default {
  async fetch(request, env) {
    if (request.method === "OPTIONS") return new Response(null, { headers: CORS });
    if (request.method !== "POST") return json({ ok: false, reason: "metodo" }, 405);

    const ruta = new URL(request.url).pathname;
    if (ruta === "/fotos/subir") return cargarFoto(request, env);

    let body;
    try {
      body = await request.json();
    } catch {
      return json({ ok: false, reason: "cuerpo" }, 400);
    }
    const admin = esAdmin(body?.acceso, env);
    if (ruta === "/fotos/lista" || ruta === "/fotos/ver") {
      if (!admin && (!env.ACCESS_CODE || body?.acceso !== env.ACCESS_CODE))
        return json({ ok: false, reason: "acceso" }, 401);
      const turno = Number(body.turno);
      if (!Number.isInteger(turno) || turno < 1 || turno > TOTAL)
        return json({ ok: false, reason: "foto" }, 400);
      if (!admin) {
        const estado = await leerEstado(env);
        const id = Object.keys(estado.regalos).find(id => estado.regalos[id] === turno);
        const fecha = env.TEST_DATE || fechaMonterrey(new Date());
        if (!id || !estado.fechasApertura[id] || estado.fechasApertura[id] >= fecha)
          return json({ ok: false, reason: "aun_no" }, 403);
      }
      const prefijo = "foto:" + turno + ":";
      if (ruta === "/fotos/lista") {
        const fotos = [];
        let cursor;
        do {
          const resultado = await env.PROGRESO.list({ prefix: prefijo, cursor });
          fotos.push(...resultado.keys.map(({name}) => name.slice(prefijo.length)));
          cursor = resultado.list_complete ? undefined : resultado.cursor;
        } while (cursor);
        return json({ ok: true, fotos });
      }
      if (typeof body.foto !== "string" || !/^\d{13}-[a-f0-9-]{36}$/.test(body.foto))
        return json({ ok: false, reason: "foto" }, 400);
      const { value, metadata } = await env.PROGRESO.getWithMetadata(prefijo + body.foto, "arrayBuffer");
      if (!value) return json({ ok: false, reason: "sin_foto" }, 404);
      return new Response(value, { headers: {
        ...CORS, "Content-Type": metadata.tipo, "Cache-Control": "private, no-store",
        "X-Content-Type-Options": "nosniff",
      } });
    }
    if (admin) {
      if (ruta === "/estado") {
        const calendario = leerCalendario(env);
        const estado = await leerEstado(env);
        const fechasFotos = Object.fromEntries(Object.entries(estado.regalos)
          .map(([id, turno]) => [turno, estado.fechasApertura[id]]));
        return json({ ok: true, modo: "invitado", puedeSubirFotos: true, total: TOTAL,
          fechasFotos,
          fechasRegalos: calendario?.fechas.map(([fecha]) => fecha) ?? [],
          clavesVistaPrevia: calendario?.fechas ?? [],
        }, 200, { "Cache-Control": "private, no-store" });
      }
      return json({ ok: false, reason: "vista_previa" }, 403);
    }

    if (!env.ACCESS_CODE || body?.acceso !== env.ACCESS_CODE) {
      return json({ ok: false, reason: "acceso" }, 401);
    }

    const fecha = env.TEST_DATE || fechaMonterrey(new Date());
    const dia = numeroDeDia(fecha);
    const estado = await leerEstado(env);
    const calendario = leerCalendario(env);

    function estadoPublico() {
      return {
        ok: true,
        fecha,
        dia,
        regalos: estado.regalos,
        fechasApertura: estado.fechasApertura,
        total: TOTAL,
        disponibles: regalosPendientes(calendario, estado, fecha).length,
      };
    }

    if (ruta === "/estado") return json(estadoPublico());

    if (ruta === "/abrir") {
      const regalo = Number(body.regalo);
      if (!Number.isInteger(regalo) || regalo < 1 || regalo > TOTAL) {
        return json({ ok: false, reason: "regalo" }, 400);
      }
      if (estado.regalos[regalo]) {
        return json({ ok: true, yaAbierto: true, diaApertura: estado.regalos[regalo], estado: estadoPublico() });
      }
      if (dia < 1) return json({ ok: false, reason: "aun_no" });
      if (!calendario) return json({ ok: false, reason: "config" }, 500);
      const pendientes = regalosPendientes(calendario, estado, fecha);
      // El regalo fechado para hoy tiene prioridad sobre los acumulados.
      const siguiente = pendientes.find(([dia]) => dia === fecha) || pendientes[0];
      if (!siguiente) return json({ ok: false, reason: "limite" });
      const [, codigo] = siguiente;
      const turno = Object.keys(estado.regalos).length + 1;
      estado.regalos[regalo] = turno;
      estado.dias[turno] = regalo;
      estado.fechasApertura[regalo] = fecha;
      estado.codigosApertura[regalo] = codigo;
      await env.PROGRESO.put("estado", JSON.stringify(estado));
      return json({
        ok: true,
        codigo,
        mensaje: codigo === CODIGO_CON_CUPON_FIGS
          ? "Extra · FIGS. Tu cupón te lo doy en persona." : undefined,
        estado: estadoPublico(),
      });
    }

    return json({ ok: false, reason: "ruta" }, 404);
  },
};
