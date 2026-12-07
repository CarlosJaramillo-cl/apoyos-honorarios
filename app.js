/* ==========================================================================
   Registro de Apoyos a Honorarios — Clínica Costanera
   Frontend (JavaScript sin dependencias)

   Flujo: login -> init (áreas, apoyos, parámetros) -> registrar / listar / anular
   Todas las llamadas van a un único endpoint de Google Apps Script (doPost).
   ========================================================================== */
'use strict';

/* ============================== CONFIGURACIÓN ============================== */
const CONFIG = {
  // URL de la Aplicación Web de Apps Script (termina en /exec).
  // Mientras no se configure, la aplicación funciona en MODO DEMOSTRACIÓN.
  API_URL: 'https://script.google.com/macros/s/AKfycbxordvGJtjat7b4WGF5QL-vMxhEcei-ecx3vF9BMzxsdTXiH7jlYaqWzS1wPmL0LwltAQ/exec',
  TIMEOUT_MS: 25000
};
// Modo demostración: sin API_URL válida, o forzado con ?demo=1 en la dirección (capacitación de jefaturas)
const DEMO = !/^https:\/\/script\.google\.com\/macros\/s\/[\w-]+\/exec$/.test(CONFIG.API_URL) ||
  new URLSearchParams(location.search).has('demo');

/* ================================= ESTADO ================================== */
const state = {
  token: null,
  usuario: null,
  areas: [],
  apoyos: [],
  justificaciones: [],
  params: {},
  ultimoListado: null,
  anularId: null
};

/* ================================ UTILIDADES =============================== */
const $ = (sel, ctx = document) => ctx.querySelector(sel);
const $$ = (sel, ctx = document) => Array.from(ctx.querySelectorAll(sel));

/** Escapa texto antes de insertarlo como HTML (previene XSS). */
function esc(v) {
  return String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
function sinTildes(s) { return String(s).normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase(); }
function aMin(hhmm) { const [h, m] = String(hhmm).split(':').map(Number); return h * 60 + m; }
function pad(n) { return String(n).padStart(2, '0'); }
function hoyLocal() { const d = new Date(); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; }
function fmtNum(n, dec = 2) { return Number(n).toLocaleString('es-CL', { minimumFractionDigits: dec, maximumFractionDigits: dec }); }
function fmtCLP(n) { return '$' + Math.round(n).toLocaleString('es-CL'); }
function fmtFecha(iso) { const [y, m, d] = iso.split('-'); return `${d}-${m}-${y}`; }
function fmtPct(r) { return r == null ? '' : (r * 100).toLocaleString('es-CL', { maximumFractionDigits: 2 }) + '%'; }
function fmtFechaHora(txt) { const [f, h] = String(txt).split(' '); return f && f.includes('-') ? `${fmtFecha(f)}${h ? ' ' + h.slice(0, 5) : ''}` : txt; }
function fmtHM(horas) { const t = Math.round(horas * 60); return `${Math.floor(t / 60)} h ${pad(t % 60)} min`; }
function uuid() {
  if (window.crypto?.randomUUID) return crypto.randomUUID();
  const b = crypto.getRandomValues(new Uint8Array(16));
  return Array.from(b, x => x.toString(16).padStart(2, '0')).join('');
}
function ultimoDiaMes(ym) { const [y, m] = ym.split('-').map(Number); return `${ym}-${pad(new Date(y, m, 0).getDate())}`; }

/** sessionStorage puede no estar disponible (modo privado / políticas): siempre en try/catch. */
const store = {
  get(k) { try { return JSON.parse(sessionStorage.getItem(k)); } catch { return null; } },
  set(k, v) { try { sessionStorage.setItem(k, JSON.stringify(v)); } catch { /* sin persistencia */ } },
  del(k) { try { sessionStorage.removeItem(k); } catch { /* nada */ } }
};

let toastTimer;
function toast(msg, tipo = 'ok') {
  const t = $('#toast');
  t.textContent = msg;
  t.className = 'toast' + (tipo === 'error' ? ' toast--error' : '');
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.hidden = true; }, tipo === 'error' ? 7000 : 4500);
}

function cargando(btn, on) { btn.disabled = on; btn.classList.toggle('is-loading', on); }

function setError(id, msg) {
  const p = $(`.field__error[data-for="${id}"]`);
  if (p) p.textContent = msg || '';
  const el = document.getElementById(id);
  if (el && el.tagName !== 'FIELDSET') el.classList.toggle('is-invalid', !!msg);
}
function limpiarErrores(form) {
  $$('.field__error', form).forEach(p => { p.textContent = ''; });
  $$('.is-invalid', form).forEach(el => el.classList.remove('is-invalid'));
}

/* ================================ CLIENTE API ============================== */
class ApiError extends Error { constructor(msg, code) { super(msg); this.code = code; } }

/**
 * Llama al backend. Se usa Content-Type text/plain para que el navegador no
 * haga preflight CORS (Apps Script no responde OPTIONS).
 */
async function api(action, payload = {}) {
  if (DEMO) return MockApi.handle(action, payload, state.token);

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), CONFIG.TIMEOUT_MS);
  let res;
  try {
    res = await fetch(CONFIG.API_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      body: JSON.stringify({ action, token: state.token, payload }),
      signal: ctrl.signal,
      redirect: 'follow',
      credentials: 'omit',
      cache: 'no-store'
    });
  } catch (e) {
    throw new ApiError(e.name === 'AbortError' ? 'El servidor tardó demasiado en responder. Intente nuevamente.' : 'Sin conexión con el servidor.', 'RED');
  } finally {
    clearTimeout(timer);
  }
  let json;
  try { json = await res.json(); } catch { throw new ApiError('Respuesta inválida del servidor.', 'RED'); }
  if (!json.ok) {
    if (json.code === 'AUTH') { cerrarSesionLocal(); mostrarLogin(); }
    throw new ApiError(json.error || 'Error desconocido.', json.code);
  }
  return json.data;
}

/* ============================== AUTENTICACIÓN ============================== */
let desafioOtp = null;

async function onLogin(ev) {
  ev.preventDefault();
  const form = ev.currentTarget;
  limpiarErrores(form);
  const email = $('#login-email').value.trim().toLowerCase();
  const pin = $('#login-pin').value.trim();
  let ok = true;
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) { setError('login-email', 'Ingrese un correo válido.'); ok = false; }
  if (!/^\d{6}$/.test(pin)) { setError('login-pin', 'El PIN debe tener 6 dígitos.'); ok = false; }
  if (!ok) return;

  const btn = $('#btn-login');
  cargando(btn, true);
  try {
    const r = await api('login', { email, pin });
    $('#login-pin').value = '';
    if (r.otp) {
      desafioOtp = r.desafio;
      $('#form-login').hidden = true;
      $('#form-otp').hidden = false;
      $('#otp-codigo').focus();
      return;
    }
    await iniciarSesion(r);
  } catch (e) {
    toast(e.message, 'error');
  } finally {
    cargando(btn, false);
  }
}

async function onOtp(ev) {
  ev.preventDefault();
  limpiarErrores(ev.currentTarget);
  const codigo = $('#otp-codigo').value.trim();
  if (!/^\d{6}$/.test(codigo)) { setError('otp-codigo', 'Ingrese el código de 6 dígitos.'); return; }
  const btn = $('#btn-otp');
  cargando(btn, true);
  try {
    const r = await api('verificarOtp', { desafio: desafioOtp, codigo });
    await iniciarSesion(r);
  } catch (e) {
    toast(e.message, 'error');
    if (e.code === 'AUTH') volverLogin();
  } finally {
    cargando(btn, false);
  }
}

function volverLogin() {
  desafioOtp = null;
  $('#otp-codigo').value = '';
  $('#form-otp').hidden = true;
  $('#form-login').hidden = false;
}

async function iniciarSesion(r) {
  state.token = r.token;
  state.usuario = r.usuario;
  store.set('apoyos.sesion', { token: r.token, usuario: r.usuario, expira: r.expira });
  volverLogin();
  await cargarDatosIniciales();
}

async function cargarDatosIniciales() {
  const d = await api('init');
  state.usuario = d.usuario;
  state.areas = d.areas;
  state.apoyos = d.apoyos;
  state.justificaciones = d.justificaciones;
  state.params = d.params;
  pintarApp();
}

async function onLogout() {
  try { await api('logout'); } catch { /* la sesión igual se cierra localmente */ }
  cerrarSesionLocal();
  mostrarLogin();
  toast('Sesión cerrada.');
}

function cerrarSesionLocal() {
  state.token = null;
  state.usuario = null;
  state.ultimoListado = null;
  store.del('apoyos.sesion');
}

function mostrarLogin() {
  $('#view-app').hidden = true;
  $('#userbox').hidden = true;
  $('#view-login').hidden = false;
  $('#login-email').focus();
}

/* ================================ INTERFAZ ================================= */
function opciones(select, items, { vacio } = {}) {
  select.innerHTML = (vacio ? `<option value="">${esc(vacio)}</option>` : '') +
    items.map(i => `<option value="${esc(i.value)}">${esc(i.label)}</option>`).join('');
}

function pintarApp() {
  const u = state.usuario;
  $('#user-nombre').textContent = u.nombre || u.email;
  $('#user-rol').textContent = u.rol === 'ADMIN' ? 'RR.HH. / ADMIN' : 'JEFATURA';
  $('#userbox').hidden = false;
  $('#view-login').hidden = true;
  $('#view-app').hidden = false;

  // "Consultar y consolidar" es exclusivo de RR.HH. (ADMIN); las jefaturas solo registran
  const esAdmin = u.rol === 'ADMIN';
  $('#tabs').hidden = !esAdmin;
  if (!esAdmin) cambiarTab('registrar');

  // Formulario de registro
  const areas = state.areas.map(a => ({ value: a, label: a }));
  opciones($('#f-area'), areas, { vacio: areas.length > 1 ? 'Seleccione un área…' : null });
  opciones($('#f-justif'), state.justificaciones.map(j => ({ value: j, label: j })), { vacio: 'Seleccione…' });
  const hoy = state.params.hoy || hoyLocal();
  const fecha = $('#f-fecha');
  fecha.max = hoy;
  fecha.min = state.params.plazoDias == null ? '' : restarDias(hoy, state.params.plazoDias);
  if (!fecha.value) fecha.value = hoy;
  $('#f-min-col').max = state.params.maxMinColacion || 120;

  // Filtros de consulta
  opciones($('#q-area'), areas, { vacio: 'Todas mis áreas' });
  pintarFiltroPersonas();
  const mes = hoy.slice(0, 7);
  $('#q-mes').value = mes;
  aplicarMes();

  actualizarCalculo();
}

function pintarFiltroPersonas() {
  const area = $('#q-area').value;
  const lista = state.apoyos.filter(a => !area || a.areas.includes('*') || a.areas.includes(area));
  opciones($('#q-apoyo'), lista.map(a => ({ value: a.id, label: a.nombre })), { vacio: 'Todas las personas' });
}

function restarDias(iso, n) {
  const [y, m, d] = iso.split('-').map(Number);
  const dt = new Date(y, m - 1, d - n);
  return `${dt.getFullYear()}-${pad(dt.getMonth() + 1)}-${pad(dt.getDate())}`;
}

function cambiarTab(cual) {
  const reg = cual === 'registrar';
  $('#tab-registrar').hidden = !reg;
  $('#tab-consultar').hidden = reg;
  $('#tab-btn-registrar').classList.toggle('is-active', reg);
  $('#tab-btn-consultar').classList.toggle('is-active', !reg);
  $('#tab-btn-registrar').setAttribute('aria-selected', String(reg));
  $('#tab-btn-consultar').setAttribute('aria-selected', String(!reg));
}

/* ======================= BUSCADOR DE APOYOS (combobox) ===================== */
const combo = {
  input: null, hidden: null, list: null, items: [], activo: -1,

  init() {
    this.input = $('#f-apoyo');
    this.hidden = $('#f-apoyo-id');
    this.list = $('#f-apoyo-list');
    this.input.addEventListener('input', () => { this.hidden.value = ''; $('#f-apoyo-cargo').textContent = ''; this.filtrar(); });
    this.input.addEventListener('focus', () => this.filtrar());
    this.input.addEventListener('keydown', e => this.teclado(e));
    this.input.addEventListener('blur', () => setTimeout(() => this.cerrar(), 150));
    this.list.addEventListener('mousedown', e => {
      const li = e.target.closest('li[data-id]');
      if (li) { e.preventDefault(); this.elegir(li.dataset.id); }
    });
  },

  disponibles() {
    const area = $('#f-area').value;
    return state.apoyos.filter(a => !area || a.areas.includes('*') || a.areas.includes(area));
  },

  filtrar() {
    const q = sinTildes(this.input.value.trim());
    const partes = q.split(/\s+/).filter(Boolean);
    this.items = this.disponibles().filter(a => {
      const n = sinTildes(a.nombre + ' ' + a.cargo);
      return partes.every(p => n.includes(p));
    }).slice(0, 50);
    this.activo = this.items.length ? 0 : -1;
    this.pintar();
  },

  pintar() {
    if (!this.items.length) {
      this.list.innerHTML = `<li class="combo__empty">${$('#f-area').value ? 'Sin coincidencias en esta área' : 'Seleccione primero un área'}</li>`;
    } else {
      this.list.innerHTML = this.items.map((a, i) =>
        `<li role="option" id="opt-${esc(a.id)}" data-id="${esc(a.id)}" aria-selected="${i === this.activo}">
           <span>${esc(a.nombre)}</span><small>${esc(a.cargo)}</small></li>`).join('');
    }
    this.list.hidden = false;
    this.input.setAttribute('aria-expanded', 'true');
    if (this.activo >= 0) {
      this.input.setAttribute('aria-activedescendant', 'opt-' + this.items[this.activo].id);
      this.list.children[this.activo]?.scrollIntoView({ block: 'nearest' });
    }
  },

  teclado(e) {
    if (this.list.hidden && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) { this.filtrar(); return; }
    if (e.key === 'ArrowDown') { e.preventDefault(); this.activo = Math.min(this.activo + 1, this.items.length - 1); this.pintar(); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); this.activo = Math.max(this.activo - 1, 0); this.pintar(); }
    else if (e.key === 'Enter') { if (!this.list.hidden && this.activo >= 0) { e.preventDefault(); this.elegir(this.items[this.activo].id); } }
    else if (e.key === 'Escape') { this.cerrar(); }
  },

  elegir(id) {
    const a = state.apoyos.find(x => x.id === id);
    if (!a) return;
    this.input.value = a.nombre;
    this.hidden.value = a.id;
    $('#f-apoyo-cargo').textContent = `${a.cargo} · ${a.id}`;
    setError('f-apoyo', '');
    this.cerrar();
  },

  cerrar() {
    this.list.hidden = true;
    this.input.setAttribute('aria-expanded', 'false');
    this.input.removeAttribute('aria-activedescendant');
  },

  limpiar() { this.input.value = ''; this.hidden.value = ''; $('#f-apoyo-cargo').textContent = ''; }
};

/* ======================== COLACIÓN Y CÁLCULO EN VIVO ======================= */
function colacionElegida() { return $('input[name="colacion"]:checked')?.value || ''; }

function onColacion() {
  const si = colacionElegida() === 'Sí';
  const min = $('#f-min-col');
  min.disabled = !si;
  min.required = si;
  $$('#chips-colacion .chip').forEach(c => { c.disabled = !si; });
  if (!si) { min.value = ''; setError('f-min-col', ''); }
  else if (!min.value) min.focus();
  setError('f-colacion', '');
  actualizarCalculo();
}

/** Calcula horas efectivas = (salida - entrada) - colación. Devuelve {horas} o {error}. */
function calcularHoras() {
  const e = $('#f-entrada').value, s = $('#f-salida').value;
  if (!e || !s) return { pendiente: 'Complete entrada y salida' };
  const dur = aMin(s) - aMin(e);
  if (dur <= 0) return { error: 'La salida debe ser posterior a la entrada' };
  const col = colacionElegida();
  if (!col) return { pendiente: 'Indique si tuvo colación', bruto: dur };
  let minCol = 0;
  if (col === 'Sí') {
    minCol = Number($('#f-min-col').value);
    if (!$('#f-min-col').value) return { pendiente: 'Indique los minutos de colación', bruto: dur };
    if (!Number.isInteger(minCol) || minCol < 1) return { error: 'Minutos de colación inválidos' };
    if (minCol > (state.params.maxMinColacion || 120)) return { error: `Máximo ${state.params.maxMinColacion || 120} min de colación` };
    if (minCol >= dur) return { error: 'La colación supera el tiempo de permanencia' };
  }
  const horas = Math.round((dur - minCol) / 60 * 100) / 100;
  if (horas > (state.params.maxHorasDia || 16)) return { error: `Supera el máximo de ${state.params.maxHorasDia || 16} h diarias` };
  return { horas, dur, minCol };
}

function actualizarCalculo() {
  const r = calcularHoras();
  const box = $('#calc');
  box.classList.toggle('is-error', !!r.error);
  if (r.error) {
    $('#calc-valor').textContent = '—';
    $('#calc-detalle').textContent = r.error;
  } else if (r.pendiente) {
    $('#calc-valor').textContent = r.bruto ? fmtNum(r.bruto / 60) + ' h' : '—';
    $('#calc-detalle').textContent = r.pendiente;
  } else {
    $('#calc-valor').textContent = fmtNum(r.horas) + ' h';
    $('#calc-detalle').textContent = `${fmtHM(r.horas)} · permanencia ${fmtHM(r.dur / 60)}${r.minCol ? ` − ${r.minCol} min colación` : ''}`;
  }
}

function onJustificacion() {
  const otro = $('#f-justif').value === 'Otro';
  $('#obs-opcional').textContent = otro ? '(obligatoria para "Otro")' : '(opcional)';
  $('#f-obs').required = otro;
}

/* ================================ REGISTRO ================================= */
function validarRegistro() {
  const form = $('#form-registro');
  limpiarErrores(form);
  const errores = {};
  const area = $('#f-area').value;
  const idApoyo = $('#f-apoyo-id').value;
  const fecha = $('#f-fecha').value;
  const hoy = state.params.hoy || hoyLocal();

  if (!area) errores['f-area'] = 'Seleccione el área.';
  if (!idApoyo) errores['f-apoyo'] = 'Seleccione un apoyo de la lista (escriba y elija una opción).';
  if (!fecha) errores['f-fecha'] = 'Indique la fecha.';
  else if (fecha > hoy) errores['f-fecha'] = 'No se permiten fechas futuras.';
  else if ($('#f-fecha').min && fecha < $('#f-fecha').min) errores['f-fecha'] = `Solo puede registrar hasta ${state.params.plazoDias} días hacia atrás.`;
  if (!$('#f-entrada').value) errores['f-entrada'] = 'Indique la hora de entrada.';
  if (!$('#f-salida').value) errores['f-salida'] = 'Indique la hora de salida.';
  else if ($('#f-entrada').value && aMin($('#f-salida').value) <= aMin($('#f-entrada').value)) {
    errores['f-salida'] = 'Debe ser posterior a la entrada. Si el turno cruza medianoche, regístrelo en dos tramos.';
  }
  const col = colacionElegida();
  if (!col) errores['f-colacion'] = 'Seleccione Sí o No.';
  if (col === 'Sí' && !$('#f-min-col').value) errores['f-min-col'] = 'Obligatorio si tuvo colación.';
  const calc = calcularHoras();
  if (calc.error && !errores['f-salida']) errores['f-min-col'] = calc.error;
  if (!$('#f-justif').value) errores['f-justif'] = 'Seleccione una justificación.';
  if ($('#f-justif').value === 'Otro' && $('#f-obs').value.trim().length < 5) errores['f-obs'] = 'Describa el motivo (mínimo 5 caracteres).';
  if (!$('#f-declaracion').checked) errores['f-declaracion'] = 'Debe confirmar la certificación.';

  Object.entries(errores).forEach(([id, msg]) => setError(id, msg));
  const primero = Object.keys(errores)[0];
  if (primero) {
    const el = document.getElementById(primero) || $(`[data-for="${primero}"]`);
    el?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    if (el?.focus && el.tagName !== 'FIELDSET') el.focus({ preventScroll: true });
    return null;
  }
  return {
    clientRequestId: uuid(),
    area, idApoyo, fecha,
    entrada: $('#f-entrada').value,
    salida: $('#f-salida').value,
    colacion: col,
    minutosColacion: col === 'Sí' ? Number($('#f-min-col').value) : 0,
    justificacion: $('#f-justif').value,
    observacion: $('#f-obs').value.trim(),
    declaracion: true
  };
}

async function onRegistrar(ev) {
  ev.preventDefault();
  const payload = validarRegistro();
  if (!payload) return;
  const btn = $('#btn-registrar');
  cargando(btn, true);
  try {
    const r = await api('registrar', payload);
    toast(`✔ Registrado: ${r.nombre}, ${fmtFecha(r.fecha)} — ${fmtNum(r.horas)} h efectivas (${r.id})`);
    // Carga rápida: se mantienen área, fecha y justificación; se limpia persona y horario
    combo.limpiar();
    $('#f-entrada').value = '';
    $('#f-salida').value = '';
    $$('input[name="colacion"]').forEach(r2 => { r2.checked = false; });
    onColacion();
    $('#f-obs').value = '';
    $('#f-declaracion').checked = false;
    limpiarErrores($('#form-registro'));
    $('#f-apoyo').focus();
  } catch (e) {
    toast(e.message, 'error');
  } finally {
    cargando(btn, false);
  }
}

function onLimpiar() {
  setTimeout(() => {
    combo.limpiar();
    if (state.areas.length === 1) $('#f-area').value = state.areas[0];
    $('#f-fecha').value = state.params.hoy || hoyLocal();
    onColacion();
    onJustificacion();
    limpiarErrores($('#form-registro'));
  });
}

/* ================================ CONSULTA ================================= */
function aplicarMes() {
  const mes = $('#q-mes').value;
  if (!mes) return;
  $('#q-desde').value = `${mes}-01`;
  $('#q-hasta').value = ultimoDiaMes(mes);
}

async function onBuscar(ev) {
  ev?.preventDefault();
  const desde = $('#q-desde').value, hasta = $('#q-hasta').value;
  if (!desde || !hasta || desde > hasta) { toast('Revise el rango de fechas.', 'error'); return; }
  const btn = $('#btn-buscar');
  cargando(btn, true);
  try {
    const r = await api('listar', {
      desde, hasta,
      area: $('#q-area').value,
      idApoyo: $('#q-apoyo').value,
      incluirAnulados: $('#q-anulados').checked
    });
    state.ultimoListado = { ...r, desde, hasta };
    pintarResultados(r);
  } catch (e) {
    toast(e.message, 'error');
  } finally {
    cargando(btn, false);
  }
}

function pintarResultados(r) {
  const hay = r.registros.length > 0;
  $('#kpis').hidden = !hay;
  $('#card-resumen').hidden = !r.resumen.length;
  $('#card-detalle').hidden = !hay;
  $('#sin-resultados').hidden = hay;
  $('#btn-csv').disabled = !hay;
  if (!hay) return;

  $('#k-horas').textContent = fmtNum(r.totales.horas);
  $('#k-registros').textContent = r.totales.registros;
  $('#k-personas').textContent = r.totales.personas;
  $('#k-monto-box').hidden = !r.verMontos;
  if (r.verMontos) $('#k-monto').textContent = `${fmtCLP(r.totales.liquido)} · ${fmtCLP(r.totales.retencion)} · ${fmtCLP(r.totales.bruto)}`;

  // Consolidado por persona
  const m = r.verMontos;
  const pct = fmtPct(r.retencion);
  $('#tabla-resumen').innerHTML = `
    <thead><tr>
      <th>Nombre</th><th>Cargo</th><th>Área(s)</th><th class="num">Registros</th><th class="num">Horas efectivas</th>
      ${m ? `<th class="num">Valor hora líq.</th><th class="num">Monto líquido</th><th class="num">Retención ${pct}</th><th class="num">Monto bruto</th>` : ''}
    </tr></thead>
    <tbody>${r.resumen.map(x => `
      <tr>
        <td>${esc(x.nombre)}</td><td>${esc(x.cargo)}</td><td>${esc(x.areas)}</td>
        <td class="num">${x.registros}</td><td class="num"><strong>${fmtNum(x.horas)}</strong></td>
        ${m ? `<td class="num">${fmtCLP(x.valorHora)}</td><td class="num">${fmtCLP(x.liquido)}</td><td class="num">${fmtCLP(x.retencion)}</td><td class="num">${fmtCLP(x.bruto)}</td>` : ''}
      </tr>`).join('')}
    </tbody>
    <tfoot><tr>
      <td colspan="3">Total</td><td class="num">${r.totales.registros}</td><td class="num">${fmtNum(r.totales.horas)}</td>
      ${m ? `<td></td><td class="num">${fmtCLP(r.totales.liquido)}</td><td class="num">${fmtCLP(r.totales.retencion)}</td><td class="num">${fmtCLP(r.totales.bruto)}</td>` : ''}
    </tr></tfoot>`;

  // Detalle
  $('#tabla-detalle').innerHTML = `
    <thead><tr>
      <th>Fecha</th><th>Nombre</th><th>Área</th><th>Entrada</th><th>Salida</th><th class="num">Colación</th>
      <th class="num">Horas</th><th>Justificación</th><th>Certificado por</th><th class="estado">Estado</th><th></th>
    </tr></thead>
    <tbody>${r.registros.map(x => {
      const anulado = x.estado !== 'Certificado';
      return `<tr class="${anulado ? 'row--anulado' : ''}">
        <td>${fmtFecha(x.fecha)}</td><td>${esc(x.nombre)}</td><td>${esc(x.area)}</td>
        <td>${esc(x.entrada)}</td><td>${esc(x.salida)}</td>
        <td class="num">${x.colacion === 'Sí' ? x.minColacion + ' min' : 'No'}</td>
        <td class="num">${fmtNum(x.horas)}</td>
        <td title="${esc(x.observacion)}">${esc(x.justificacion)}${x.observacion ? ' <span class="muted">· ' + esc(x.observacion) + '</span>' : ''}</td>
        <td>${esc(x.jefatura)}</td>
        <td class="estado"><span class="estado-chip ${anulado ? 'estado-chip--anulado' : 'estado-chip--ok'}" title="${esc(x.motivoAnulacion)}">${esc(x.estado)}</span></td>
        <td>${x.puedeAnular ? `<button type="button" class="btn btn--ghost btn--sm" data-anular="${esc(x.id)}">Anular</button>` : ''}</td>
      </tr>`;
    }).join('')}</tbody>`;
}

/** Exporta el consolidado y el detalle a CSV (separador ; para Excel en español). */
function exportarCSV() {
  const r = state.ultimoListado;
  if (!r) return;
  const q = v => `"${String(v ?? '').replace(/"/g, '""').replace(/^([=+\-@])/, "'$1")}"`;
  const num = n => String(n).replace('.', ',');
  const lineas = [];
  lineas.push(['CONSOLIDADO POR PERSONA', `${r.desde} a ${r.hasta}`].map(q).join(';'));
  const encR = ['ID_Apoyo', 'Nombre', 'Cargo', 'Empresa', 'Areas', 'Registros', 'Horas_Efectivas'];
  if (r.verMontos) encR.push('Valor_Hora_Liquido', 'Monto_Liquido', 'Retencion', 'Monto_Bruto');
  lineas.push(encR.map(q).join(';'));
  r.resumen.forEach(x => {
    const f = [x.idApoyo, x.nombre, x.cargo, x.empresa, x.areas, x.registros, num(x.horas)];
    if (r.verMontos) f.push(x.valorHora, x.liquido, x.retencion, x.bruto);
    lineas.push(f.map(q).join(';'));
  });
  lineas.push('');
  lineas.push(['DETALLE'].map(q).join(';'));
  lineas.push(['ID_Registro', 'Fecha', 'Area', 'ID_Apoyo', 'Nombre', 'Cargo', 'Entrada', 'Salida', 'Colacion', 'Min_Colacion',
    'Horas_Efectivas', 'Justificacion', 'Observacion', 'Certificado_Por', 'Estado', 'Motivo_Anulacion'].map(q).join(';'));
  r.registros.forEach(x => lineas.push([x.id, x.fecha, x.area, x.idApoyo, x.nombre, x.cargo, x.entrada, x.salida, x.colacion,
    x.minColacion, num(x.horas), x.justificacion, x.observacion, x.jefatura, x.estado, x.motivoAnulacion].map(q).join(';')));

  const blob = new Blob(['﻿' + lineas.join('\r\n')], { type: 'text/csv;charset=utf-8' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `apoyos_honorarios_${r.desde}_${r.hasta}.csv`;
  document.body.appendChild(a);
  a.click();
  setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 0);
}

/* ========================== CERTIFICADO PDF (ADMIN) ======================== */
const DECLARACION = 'Certifico, en mi calidad de jefatura del área, que los servicios indicados fueron efectivamente prestados en la fecha y horario registrados.';

/**
 * Pide al servidor los certificados (un documento por Área + Jefatura) y abre el diálogo
 * de impresión del navegador, donde se elige "Guardar como PDF".
 */
async function onCertificado() {
  const desde = $('#q-desde').value, hasta = $('#q-hasta').value;
  if (!desde || !hasta || desde > hasta) { toast('Revise el rango de fechas.', 'error'); return; }
  const btn = $('#btn-pdf');
  cargando(btn, true);
  try {
    const d = await api('certificado', { desde, hasta, area: $('#q-area').value });
    $('#print-area').innerHTML = d.certificados.map((c, i) => htmlCertificado(d, c, i)).join('');
    const tituloOriginal = document.title;
    const area = d.certificados.length === 1 ? d.certificados[0].area.replace(/\s+/g, '_') : 'Areas';
    document.title = `Certificado_Apoyos_${area}_${d.desde}_${d.hasta}`; // nombre sugerido del PDF
    const restaurar = () => { document.title = tituloOriginal; window.removeEventListener('afterprint', restaurar); };
    window.addEventListener('afterprint', restaurar);
    const img = $('#print-area img');
    if (img && !img.complete) await new Promise(r => { img.onload = img.onerror = r; });
    toast(`${d.certificados.length} certificado(s) listo(s). En el diálogo elija "Guardar como PDF".`);
    window.print();
  } catch (e) {
    toast(e.message, 'error');
  } finally {
    cargando(btn, false);
  }
}

function htmlCertificado(d, c, i) {
  const pct = fmtPct(d.retencion);
  const n = d.certificados.length;
  const alerta = c.alterados
    ? `<div class="cert__alerta">⚠ ${c.alterados} registro(s) presentan diferencias con su sello de certificación (posible edición manual en la planilla). Revise el anexo antes de tramitar.</div>`
    : '';
  return `
  <section class="cert">
    <header class="cert__head">
      <img src="assets/logo-clinica-costanera.png" alt="Clínica Costanera" class="cert__logo">
      <div class="cert__titulo">
        <strong>FORMULARIO DE CERTIFICACIÓN DE SERVICIOS PRESTADOS A HONORARIOS</strong>
        <span>Personal de apoyo · Gestión de Personas</span>
      </div>
      <table class="cert__meta">
        <tr><td>Folio</td><td><strong>${esc(c.folio)}</strong></td></tr>
        <tr><td>Emisión</td><td>${esc(fmtFechaHora(d.emitido.replace('T', ' ')))}</td></tr>
        <tr><td>Documento</td><td>${i + 1} de ${n}</td></tr>
      </table>
    </header>

    <h3 class="cert__sec">ANTECEDENTES</h3>
    <table class="cert__datos">
      <tr><th>Área / Centro de gestión</th><td>${esc(c.area)}</td><th>Periodo</th><td>${fmtFecha(d.desde)} al ${fmtFecha(d.hasta)}</td></tr>
      <tr><th>Jefatura responsable</th><td>${esc(c.jefatura.nombre)}</td><th>Correo</th><td>${esc(c.jefatura.email)}</td></tr>
      <tr><th>N° de personas</th><td>${c.personas.length}</td><th>N° de registros</th><td>${c.totales.registros}</td></tr>
    </table>

    <h3 class="cert__sec">DETALLE DEL PERSONAL DE APOYO</h3>
    <table class="cert__tabla">
      <thead><tr>
        <th>N°</th><th>Nombre</th><th>RUT</th><th>Cargo</th><th class="num">Registros</th><th class="num">Horas efectivas</th>
        <th class="num">Valor hora líq.</th><th class="num">Monto líquido</th><th class="num">Retención ${pct}</th><th class="num">Monto bruto</th>
      </tr></thead>
      <tbody>${c.personas.map((p, k) => `
        <tr><td>${k + 1}</td><td>${esc(p.nombre)}</td><td>${esc(p.rut)}</td><td>${esc(p.cargo)}</td>
          <td class="num">${p.registros}</td><td class="num">${fmtNum(p.horas)}</td><td class="num">${fmtCLP(p.valorHora)}</td>
          <td class="num">${fmtCLP(p.liquido)}</td><td class="num">${fmtCLP(p.retencion)}</td><td class="num"><strong>${fmtCLP(p.bruto)}</strong></td></tr>`).join('')}
      </tbody>
      <tfoot><tr>
        <td colspan="4">TOTALES</td><td class="num">${c.totales.registros}</td><td class="num">${fmtNum(c.totales.horas)}</td><td></td>
        <td class="num">${fmtCLP(c.totales.liquido)}</td><td class="num">${fmtCLP(c.totales.retencion)}</td><td class="num">${fmtCLP(c.totales.bruto)}</td>
      </tr></tfoot>
    </table>

    <div class="cert__resumen">
      <div><span>Total horas efectivas</span><strong>${fmtNum(c.totales.horas)} h</strong></div>
      <div><span>Total líquido</span><strong>${fmtCLP(c.totales.liquido)}</strong></div>
      <div><span>Retención ${pct}</span><strong>${fmtCLP(c.totales.retencion)}</strong></div>
      <div><span>Total bruto</span><strong>${fmtCLP(c.totales.bruto)}</strong></div>
    </div>
    <p class="cert__nota">Bruto = Líquido ÷ ${(1 - d.retencion).toLocaleString('es-CL', { maximumFractionDigits: 4 })} · Retención = Bruto × ${pct}.</p>
    ${alerta}

    <div class="cert__firmas">
      <div class="cert__firma cert__firma--electronica">
        <span class="cert__firma-tit">CERTIFICACIÓN DE LA JEFATURA</span>
        <span class="cert__sello">✔ FIRMADO ELECTRÓNICAMENTE</span>
        <strong>${esc(c.jefatura.nombre)}</strong>
        <span>${esc(c.jefatura.email)}</span>
        <em>"${esc(DECLARACION)}"</em>
        <small>Declaración aceptada en cada uno de los ${c.totales.registros} registros, con autenticación personal (correo + PIN),
          entre el ${esc(fmtFechaHora(c.primeraCertificacion))} y el ${esc(fmtFechaHora(c.ultimaCertificacion))}.
          Firma electrónica simple, Ley N° 19.799.</small>
      </div>
      <div class="cert__firma">
        <span class="cert__firma-tit">V°B° GESTIÓN DE PERSONAS / RR.HH.</span>
        <div class="cert__linea"></div>
        <strong>${esc(d.emitidoPor.nombre)}</strong>
        <span>${esc(d.emitidoPor.email)}</span>
        <small>Timbre y firma</small>
      </div>
    </div>

    <footer class="cert__pie">
      Código de verificación: <strong>${esc(c.codigo)}</strong> · Folio ${esc(c.folio)} · Generado por el Sistema de Registro de Apoyos a Honorarios.
      La emisión queda registrada en la pestaña Auditoría. Este documento no constituye control de asistencia del prestador.
    </footer>
  </section>

  <section class="cert cert--anexo">
    <h3 class="cert__sec">ANEXO · DETALLE DE REGISTROS CERTIFICADOS — ${esc(c.area)} · ${esc(c.folio)}</h3>
    <table class="cert__tabla cert__tabla--anexo">
      <thead><tr><th>Fecha</th><th>Nombre</th><th>Entrada</th><th>Salida</th><th class="num">Colación</th><th class="num">Horas</th>
        <th>Justificación</th><th>Certificado el</th><th>Sello</th></tr></thead>
      <tbody>${c.registros.map(r => `
        <tr class="${r.estadoSello === 'ALTERADO' ? 'is-alterado' : ''}">
          <td>${fmtFecha(r.fecha)}</td><td>${esc(r.nombre)}</td><td>${esc(r.entrada)}</td><td>${esc(r.salida)}</td>
          <td class="num">${r.minColacion ? r.minColacion + ' min' : '—'}</td><td class="num">${fmtNum(r.horas)}</td>
          <td>${esc(r.justificacion)}</td><td>${esc(fmtFechaHora(r.certificadoEl))}</td>
          <td class="mono">${r.estadoSello === 'OK' ? esc(r.sello.slice(0, 10)) + ' ✔' : r.estadoSello === 'ALTERADO' ? '⚠ ALTERADO' : 'previo'}</td>
        </tr>`).join('')}
      </tbody>
    </table>
    <p class="cert__nota">Sello: huella criptográfica generada al momento de la certificación. "✔" = datos íntegros; "⚠" = el registro fue modificado después de certificarse; "previo" = registro anterior a la incorporación del sello.</p>
  </section>`;
}

/* ================================= ANULAR ================================== */
function abrirAnular(id) {
  const x = state.ultimoListado?.registros.find(r => r.id === id);
  if (!x) return;
  state.anularId = id;
  $('#anular-resumen').textContent = `${x.nombre} · ${fmtFecha(x.fecha)} · ${x.entrada}–${x.salida} · ${fmtNum(x.horas)} h (${x.id})`;
  $('#anular-motivo').value = '';
  setError('anular-motivo', '');
  $('#dlg-anular').showModal();
  $('#anular-motivo').focus();
}

async function onAnular(ev) {
  ev.preventDefault();
  const motivo = $('#anular-motivo').value.trim();
  if (motivo.length < 5) { setError('anular-motivo', 'Mínimo 5 caracteres.'); return; }
  const btn = $('#btn-anular-confirmar');
  cargando(btn, true);
  try {
    await api('anular', { id: state.anularId, motivo });
    $('#dlg-anular').close();
    toast('Registro anulado.');
    await onBuscar();
  } catch (e) {
    toast(e.message, 'error');
  } finally {
    cargando(btn, false);
  }
}

/* ============================ EVENTOS E INICIO ============================= */
function enlazarEventos() {
  $('#form-login').addEventListener('submit', onLogin);
  $('#form-otp').addEventListener('submit', onOtp);
  $('#btn-otp-volver').addEventListener('click', volverLogin);
  $('#btn-logout').addEventListener('click', onLogout);
  $('#login-pin').addEventListener('input', e => { e.target.value = e.target.value.replace(/\D/g, '').slice(0, 6); });
  $('#otp-codigo').addEventListener('input', e => { e.target.value = e.target.value.replace(/\D/g, '').slice(0, 6); });

  $('#tab-btn-registrar').addEventListener('click', () => cambiarTab('registrar'));
  $('#tab-btn-consultar').addEventListener('click', () => cambiarTab('consultar'));

  combo.init();
  $('#f-area').addEventListener('change', () => {
    const id = $('#f-apoyo-id').value;
    const a = state.apoyos.find(x => x.id === id);
    const area = $('#f-area').value;
    if (a && !(a.areas.includes('*') || a.areas.includes(area))) combo.limpiar();
    setError('f-area', '');
  });
  ['#f-entrada', '#f-salida', '#f-min-col'].forEach(s => $(s).addEventListener('input', () => {
    setError(s.slice(1), '');
    actualizarCalculo();
  }));
  $$('input[name="colacion"]').forEach(r => r.addEventListener('change', onColacion));
  $$('#chips-colacion .chip').forEach(c => c.addEventListener('click', () => {
    $('#f-min-col').value = c.dataset.min;
    setError('f-min-col', '');
    actualizarCalculo();
  }));
  $('#f-justif').addEventListener('change', onJustificacion);
  $('#f-declaracion').addEventListener('change', () => setError('f-declaracion', ''));
  $('#form-registro').addEventListener('submit', onRegistrar);
  $('#form-registro').addEventListener('reset', onLimpiar);

  $('#q-mes').addEventListener('change', aplicarMes);
  $('#q-desde').addEventListener('change', () => { $('#q-mes').value = ''; });
  $('#q-hasta').addEventListener('change', () => { $('#q-mes').value = ''; });
  $('#q-area').addEventListener('change', pintarFiltroPersonas);
  $('#form-filtros').addEventListener('submit', onBuscar);
  $('#btn-csv').addEventListener('click', exportarCSV);
  $('#btn-pdf').addEventListener('click', onCertificado);
  $('#tabla-detalle').addEventListener('click', e => {
    const b = e.target.closest('[data-anular]');
    if (b) abrirAnular(b.dataset.anular);
  });

  $('#form-anular').addEventListener('submit', onAnular);
  $('#btn-anular-cancelar').addEventListener('click', () => $('#dlg-anular').close());
}

async function arrancar() {
  enlazarEventos();
  if (DEMO) {
    $('#demo-banner').hidden = false;
    $('#login-email').value = 'demo.rrhh@clinicacostanera.cl';
    $('#login-pin').placeholder = 'Demo: 123456';
  }
  // Retoma sesión de la pestaña actual (sessionStorage se borra al cerrar la pestaña)
  const s = store.get('apoyos.sesion');
  if (s && s.token && s.expira > Date.now()) {
    state.token = s.token;
    state.usuario = s.usuario;
    try { await cargarDatosIniciales(); return; } catch { cerrarSesionLocal(); }
  }
  mostrarLogin();
}

document.addEventListener('DOMContentLoaded', arrancar);

/* ==========================================================================
   MOCK API — Solo para MODO DEMOSTRACIÓN (API_URL sin configurar).
   Simula el backend en memoria con datos ficticios. No envía nada a Internet.
   ========================================================================== */
const MockApi = (() => {
  const AREAS = ['Pabellón', 'Recuperación', 'Toma de Muestras', 'Esterilización', 'UDO'];
  const JUST = ['Permiso administrativo', 'Feriado legal', 'Licencia médica', 'Contingencia/Refuerzo', 'Otro'];
  const APOYOS = [
    { id: 'AP-0001', nombre: 'Andrea Paz Muñoz Rojas', cargo: 'Enfermera', areas: ['Pabellón', 'Recuperación'], valorHora: 5682 },
    { id: 'AP-0002', nombre: 'Bastián Ignacio Soto Fuentes', cargo: 'TENS', areas: ['Esterilización'], valorHora: 3096 },
    { id: 'AP-0003', nombre: 'Camila Fernanda Díaz Vera', cargo: 'TENS', areas: ['Toma de Muestras'], valorHora: 3096 },
    { id: 'AP-0004', nombre: 'Diego Alejandro Pérez Lagos', cargo: 'Tecnólogo Médico', areas: ['UDO'], valorHora: 5682 },
    { id: 'AP-0005', nombre: 'Elisa Valentina Contreras Rey', cargo: 'Enfermera', areas: ['*'], valorHora: 5682 }
  ];
  const ses = {};
  const regs = [];
  const hoy = hoyLocal();
  const semilla = [
    ['AP-0001', 'Pabellón', '08:00', '19:30', 60, 'Licencia médica'],
    ['AP-0002', 'Esterilización', '14:00', '20:00', 0, 'Feriado legal'],
    ['AP-0003', 'Toma de Muestras', '07:30', '13:00', 0, 'Contingencia/Refuerzo'],
    ['AP-0001', 'Recuperación', '09:10', '16:00', 30, 'Permiso administrativo']
  ];
  semilla.forEach((s, i) => {
    const dia = restarDias(hoy, i + 1); // registros ficticios en los días previos
    const a = APOYOS.find(x => x.id === s[0]);
    regs.push({ id: 'REG-DEMO' + i, fecha: dia, area: s[1], idApoyo: a.id, nombre: a.nombre, cargo: a.cargo,
      entrada: s[2], salida: s[3], colacion: s[4] ? 'Sí' : 'No', minColacion: s[4],
      horas: Math.round((aMin(s[3]) - aMin(s[2]) - s[4]) / 60 * 100) / 100, justificacion: s[5], observacion: '',
      jefatura: 'jefatura.demo@clinicacostanera.cl', estado: 'Certificado', motivoAnulacion: '' });
  });
  const RET = 0.1525;
  const RUTS = { 'AP-0001': '11.111.111-1', 'AP-0002': '22.222.222-2', 'AP-0003': '33.333.333-3', 'AP-0004': '44.444.444-4', 'AP-0005': '55.555.555-5' };
  const montos = (horas, vh) => { const liquido = Math.round(horas * vh); const bruto = Math.round(liquido / (1 - RET)); return { liquido, bruto, retencion: Math.round(bruto * RET) }; };
  const err = (m, c) => { throw new ApiError(m, c || 'VALIDACION'); };
  const espera = () => new Promise(r => setTimeout(r, 350));
  // Demo: un correo que empiece con "jefatura" entra como JEFATURA (Pabellón y Recuperación); cualquier otro como ADMIN
  const perfil = email => /^jefatura/i.test(email)
    ? { email, nombre: 'Jefatura Demo Pabellón', rol: 'JEFATURA', areas: ['Pabellón', 'Recuperación'] }
    : { email, nombre: 'Usuario Demo RR.HH.', rol: 'ADMIN', areas: AREAS };
  const nombreDe = email => email === 'jefatura.demo@clinicacostanera.cl' ? 'Jefatura Demo Pabellón' : perfil(email).nombre;

  async function handle(action, p, token) {
    await espera();
    if (action === 'login') {
      if (p.pin !== '123456') err('Correo o PIN incorrectos. (Demo: PIN 123456)');
      const t = uuid().replace(/-/g, '') + uuid().replace(/-/g, '');
      ses[t] = p.email;
      const u = perfil(p.email);
      return { token: t, expira: Date.now() + 6 * 3600e3, usuario: { email: u.email, nombre: u.nombre, rol: u.rol } };
    }
    const email = ses[token];
    if (!email) err('Su sesión expiró. Ingrese nuevamente.', 'AUTH');
    const u = perfil(email);
    if (['listar', 'anular', 'certificado'].includes(action) && u.rol !== 'ADMIN') err('Esta sección está disponible solo para RR.HH. (ADMIN).', 'PERMISO');
    switch (action) {
      case 'logout': delete ses[token]; return { ok: true };
      case 'init': return {
        usuario: { email, nombre: u.nombre, rol: u.rol }, areas: u.areas,
        apoyos: APOYOS.filter(a => a.areas.includes('*') || a.areas.some(x => u.areas.includes(x)))
          .map(({ id, nombre, cargo, areas }) => ({ id, nombre, cargo, areas })),
        justificaciones: JUST, params: { plazoDias: u.rol === 'ADMIN' ? null : 7, maxHorasDia: 16, maxMinColacion: 120, hoy }
      };
      case 'certificado': {
        const sel = regs.filter(r => r.estado === 'Certificado' && r.fecha >= p.desde && r.fecha <= p.hasta && (!p.area || r.area === p.area));
        if (!sel.length) err('No hay registros certificados para emitir en ese periodo.');
        const grupos = {};
        sel.forEach(r => { (grupos[r.area + '|' + r.jefatura] ??= { area: r.area, email: r.jefatura, registros: [] }).registros.push(r); });
        const emitido = new Date().toISOString().slice(0, 19);
        const certificados = Object.keys(grupos).sort().map((k, i) => {
          const g = grupos[k];
          const pp = {};
          g.registros.forEach(r => {
            const a = APOYOS.find(x => x.id === r.idApoyo);
            pp[r.idApoyo] ??= { idApoyo: a.id, nombre: a.nombre, rut: RUTS[a.id], cargo: a.cargo, valorHora: a.valorHora, registros: 0, horas: 0 };
            pp[r.idApoyo].registros++; pp[r.idApoyo].horas = Math.round((pp[r.idApoyo].horas + r.horas) * 100) / 100;
          });
          const tot = { horas: 0, liquido: 0, retencion: 0, bruto: 0, registros: g.registros.length };
          const personas = Object.values(pp).map(x => {
            const m = montos(x.horas, x.valorHora);
            tot.horas = Math.round((tot.horas + x.horas) * 100) / 100; tot.liquido += m.liquido; tot.retencion += m.retencion; tot.bruto += m.bruto;
            return { ...x, ...m };
          }).sort((a, b) => a.nombre.localeCompare(b.nombre, 'es'));
          return {
            folio: `CS-${p.desde.slice(0, 7).replace('-', '')}-${String(i + 1).padStart(3, '0')}`,
            codigo: 'DEMO-' + uuid().slice(0, 14).toUpperCase().replace(/-/g, '').replace(/(.{4})(?=.)/g, '$1-'),
            area: g.area, jefatura: { email: g.email, nombre: nombreDe(g.email) },
            primeraCertificacion: `${g.registros[0].fecha} 09:00`, ultimaCertificacion: `${g.registros[g.registros.length - 1].fecha} 18:00`,
            personas, totales: tot, alterados: 0, sinSello: 0,
            registros: g.registros.map(r => ({ ...r, certificadoEl: `${r.fecha} 18:00`, sello: 'A1B2C3D4E5F6A7B8C9D0', estadoSello: 'OK' }))
          };
        });
        return { emitido, desde: p.desde, hasta: p.hasta, retencion: RET, emitidoPor: { email, nombre: u.nombre }, certificados };
      }
      case 'registrar': {
        const a = APOYOS.find(x => x.id === p.idApoyo);
        if (!a) err('Apoyo inexistente.');
        const e = aMin(p.entrada), s = aMin(p.salida);
        const choque = regs.find(r => r.estado === 'Certificado' && r.idApoyo === a.id && r.fecha === p.fecha &&
          e < aMin(r.salida) && aMin(r.entrada) < s);
        if (choque) err(`Ya existe un registro de ${a.nombre} el ${p.fecha} que se cruza con ese horario (${choque.entrada}–${choque.salida}).`);
        const horas = Math.round((s - e - p.minutosColacion) / 60 * 100) / 100;
        const id = 'REG-' + uuid().slice(0, 8).toUpperCase();
        regs.push({ id, fecha: p.fecha, area: p.area, idApoyo: a.id, nombre: a.nombre, cargo: a.cargo, entrada: p.entrada,
          salida: p.salida, colacion: p.colacion, minColacion: p.minutosColacion, horas, justificacion: p.justificacion,
          observacion: p.observacion, jefatura: email, estado: 'Certificado', motivoAnulacion: '' });
        return { id, horas, nombre: a.nombre, fecha: p.fecha };
      }
      case 'listar': {
        const out = regs.filter(r => r.fecha >= p.desde && r.fecha <= p.hasta && (!p.area || r.area === p.area) &&
          (!p.idApoyo || r.idApoyo === p.idApoyo) && (p.incluirAnulados || r.estado === 'Certificado'))
          .map(r => ({ ...r, puedeAnular: r.estado === 'Certificado' }))
          .sort((a, b) => a.fecha.localeCompare(b.fecha));
        const res = {};
        out.filter(r => r.estado === 'Certificado').forEach(r => {
          const a = APOYOS.find(x => x.id === r.idApoyo);
          res[r.idApoyo] ??= { idApoyo: r.idApoyo, nombre: r.nombre, cargo: r.cargo, empresa: 'CMA', areas: new Set(), registros: 0, horas: 0, valorHora: a.valorHora };
          res[r.idApoyo].registros++; res[r.idApoyo].horas += r.horas; res[r.idApoyo].areas.add(r.area);
        });
        const resumen = Object.values(res).map(x => {
          const horas = Math.round(x.horas * 100) / 100;
          return { ...x, horas, areas: [...x.areas].join(', '), ...montos(horas, x.valorHora) };
        }).sort((a, b) => a.nombre.localeCompare(b.nombre, 'es'));
        const sum = k => resumen.reduce((t, x) => t + x[k], 0);
        return { registros: out, resumen, verMontos: true, retencion: RET,
          totales: { horas: Math.round(sum('horas') * 100) / 100, registros: out.filter(r => r.estado === 'Certificado').length,
            personas: resumen.length, liquido: sum('liquido'), bruto: sum('bruto'), retencion: sum('retencion') } };
      }
      case 'anular': {
        const r = regs.find(x => x.id === p.id);
        if (!r || r.estado !== 'Certificado') err('Registro no encontrado o ya anulado.');
        r.estado = 'Anulado'; r.motivoAnulacion = p.motivo;
        return { id: r.id, estado: 'Anulado' };
      }
      default: return err('Acción no reconocida.');
    }
  }
  return { handle };
})();
