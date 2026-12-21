/* ══════════════════════════════════════════════════════════════════════
   AQUA LUAN — BODEGA  (v3.0.0 · app nueva, reemplaza por completo la anterior)
   ══════════════════════════════════════════════════════════════════════
   Flujo de 4 etapas + daños:
     1. RECEPCIÓN   (Persona 1) → entra a la bodega de INSUMOS lo que llega del proveedor
     2. PRODUCCIÓN  (Persona 2) → sale de INSUMOS hacia la línea de producción
     3. TERMINADO   (Persona 3) → entra a la bodega de PRODUCTO TERMINADO
     4. CARGA       (Persona 4) → sale de PRODUCTO TERMINADO al camión del asesor
        └ DEVOLUCIÓN (Persona 4) → producto LLENO no vendido regresa a terminado
     ⚠ DAÑOS (cualquiera)       → rotos/dañados, descuentan del stock (insumos o terminado)
     ± AJUSTE (solo admin)      → conteo físico, corrige el stock del sistema

   Los envases vacíos de CAMBIO NO entran a ningún stock (no existe ninguna
   pantalla que los registre, a propósito).

   Firestore:
     bodInsumos/{id}        catálogo de insumos (BULTOS / TAPAS / ETIQUETAS)
     bodMovimientos/{id}    libro único de movimientos; el stock se calcula sumándolos
     productos              el MISMO catálogo de la app de pedidos y el dashboard
     inventarioMovimientos  el MISMO stock del dashboard: aquí se escribe la ENTRADA
                            de producto terminado, los daños de terminado y los ajustes.
                            La carga al camión NO se escribe ahí (es un traslado interno;
                            la venta del asesor ya descuenta ese stock automáticamente).
     usuarios               perfiles con esBodega + rolesBodega
   ══════════════════════════════════════════════════════════════════════ */
'use strict';

const firebaseConfig = {
  apiKey: "AIzaSyBOPI_zviuktXtH68F8NY4mSnbYcF1tE7s",
  authDomain: "luan-aqua.firebaseapp.com",
  projectId: "luan-aqua",
  storageBucket: "luan-aqua.firebasestorage.app",
  messagingSenderId: "1046111203141",
  appId: "1:1046111203141:web:017cd2d14f1db77c9c582c"
};
firebase.initializeApp(firebaseConfig);
const auth = firebase.auth();
const db = firebase.firestore();
db.enablePersistence({ synchronizeTabs: true }).catch(e => console.warn('Sin persistencia offline:', e.code));
/* Instancia secundaria: permite al admin crear usuarios sin cerrar su propia sesión */
const _secApp = firebase.initializeApp(firebaseConfig, 'secundariaBodega');
const _secAuth = _secApp.auth();
const TS = () => firebase.firestore.FieldValue.serverTimestamp();

const APP_VERSION = 'bodega-3.3.12';
const DOMINIO_LOGIN = '@luanaqua.app';
function emailDeUsuario(u) {
  const limpio = String(u || '').trim().toLowerCase().replace(/[^a-z0-9._-]/g, '');
  if (limpio === 'admin') return 'sistemaaqualuan21@gmail.com';
  return limpio + DOMINIO_LOGIN;
}

/* ── Configuración del negocio ───────────────────────────────────────── */
const ETAPAS = {
  RECEPCION:  { n: '1', titulo: 'Recepción en planta',        corto: 'Recepción',    area: 'INSUMOS',   c: 'e1', desc: 'Check-in de todo lo que llega del proveedor: bultos, tapas y etiquetas.' },
  PRODUCCION: { n: '2', titulo: 'Salida a producción',        corto: 'Producción',   area: 'INSUMOS',   c: 'e2', desc: 'Lo que sale de la bodega de insumos hacia la línea de producción.' },
  /* [PRODUCCIÓN→PT] Producción fabrica con la materia prima (se descuenta sola según la receta) y envía a P. terminado */
  PRODUCIDO:  { n: '2➜3', titulo: 'Producción → P. terminado', corto: 'Producido', area: 'TERMINADO', c: 'e3', desc: 'Escribe cuántos productos terminados hiciste. La materia prima se descuenta sola según los insumos de productos.' },
  TERMINADO:  { n: '3', titulo: 'Bodega de producto terminado', corto: 'P. terminado', area: 'TERMINADO', c: 'e3', desc: 'Confirma el producto terminado que envía Producción. Solo lo aceptado entra a la bodega.' },
  /* [P.T.→CARGA] P. terminado entrega producto a Carga; Carga confirma lo que recibe. Solo lo confirmado se puede cargar al camión */
  ENTREGA_CARGA: { n: '3➜4', titulo: 'P. terminado → Carga', corto: 'A Carga', area: 'TERMINADO', c: 'e4', desc: 'P. terminado entrega producto a Carga. Carga confirma lo que recibe y solo eso puede cargar al camión.' },
  CARGA:      { n: '4', titulo: 'Carga al camión',            corto: 'Carga',        area: 'TERMINADO', c: 'e4', desc: 'Producto terminado que se carga al camión de cada asesor.' },
  DEVOLUCION: { n: '↩', titulo: 'Devolución del camión',      corto: 'Devolución',   area: 'TERMINADO', c: 'e5', desc: 'Producto LLENO que el asesor regresa sin vender.' },
  /* [FACTURACIÓN] Oficina completa IVA y total de las recepciones; no registra movimientos de stock */
  FACTURACION: { n: '$', titulo: 'Facturación', corto: 'Facturación', area: null, c: 'e1', desc: 'Oficina ingresa el IVA y el total de las facturas que Recepción registró.' },
  RETORNO_ENVASE: { n: '♻', titulo: 'Retorno de envases prestados', corto: 'Envases', area: 'ENVASES', c: 'ev', desc: 'Envases PRESTADOS que el asesor recuperó de los clientes y entrega vacíos en bodega.' },
  DANO:       { n: '!', titulo: 'Rotos / dañados',            corto: 'Daño',         area: null,        c: 'ed', desc: 'Registra lo que se rompió o dañó. Se descuenta del stock.' },
  AJUSTE:     { n: '±', titulo: 'Ajuste por conteo físico',   corto: 'Ajuste',       area: null,        c: 'ea', desc: 'Escribe lo que contaste físicamente; el sistema registra la diferencia.' }
};
const ROLES_BODEGA = ['RECEPCION', 'PRODUCCION', 'TERMINADO', 'CARGA', 'FACTURACION'];
/* Idea de usuarios: el LOGIN es el puesto (no cambia aunque cambie la persona);
   el NOMBRE empieza como "PERSONA N" y luego se renombra con el nombre real. */
const PLANTILLAS = [
  { n: 1, usuario: 'recepcion',  rol: 'RECEPCION' },
  { n: 2, usuario: 'produccion', rol: 'PRODUCCION' },
  { n: 3, usuario: 'terminado',  rol: 'TERMINADO' },
  { n: 4, usuario: 'carga',      rol: 'CARGA' },
  { n: 5, usuario: 'oficina',    rol: 'FACTURACION' }
];
const CATEGORIAS = ['BULTOS', 'TAPAS', 'ETIQUETAS'];
const CATALOGO_INICIAL = {
  BULTOS: ['PACA 400', 'PACA 600', 'PACA 625', 'PACA 1L', 'GALON', 'PACA 5 LITROS', 'GALON PET'],
  TAPAS: ['PACA 600', 'PACA 625', 'PACA 1L', 'GALON', 'TAPON VERDE', 'TAPON AZUL', 'TAPA ROSCA AZUL PEQUEÑA',
          'TAPA ROSCA AZUL GRANDE', 'TAPA ROSCA PREMIUM', 'TAPA ROSCA VERDE DISPENSADOR', 'TAPA GALON 5 LITRO'],
  ETIQUETAS: ['PACA 400', 'PACA 600', 'PACA 625', 'PACA 1L', 'GALON', 'BOTELLON', 'SELLO LUAN', 'SELLO GENERICO',
              'SELLO PREMIUM', 'ETIQUETA PREMIUM', 'ETIQUETA GALON 5 LITRO', 'ROLLOS DE EMPAQUE']
};
/* [AUTORIZACIÓN] Cuando Producción saca sin Recepción, debe indicar quién autoriza y por qué */
const AUTORIZA_OPCIONES = ['RECEPCIÓN', 'ADMINISTRADOR', 'DUEÑO'];
const AUTORIZA_CON_NOMBRE = ['ADMINISTRADOR', 'DUEÑO']; /* estos dos piden escribir el nombre */
const MOTIVOS_SALIDA = ['RECEPCIÓN AUSENTE', 'URGENCIA DE PRODUCCIÓN', 'FUERA DE HORARIO', 'OTRO'];
function valorAutoriza(f) {
  const a = f.campos.autoriza;
  if (a === 'RECEPCIÓN') return 'RECEPCIÓN';
  if (AUTORIZA_CON_NOMBRE.includes(a)) { const n = upper(f.campos.autorizaOtro, 60); return n ? a + ' - ' + n : ''; } /* vacío si falta el nombre */
  return '';
}
function valorMotivoSalida(f) { return f.campos.motivoSalida === 'OTRO' ? upper(f.campos.motivoSalidaOtro, 120) : (f.campos.motivoSalida || ''); }
const MOTIVOS_DANO = ['ROTO', 'DAÑADO', 'DERRAMADO', 'MAL SELLADO', 'CONTAMINADO', 'OTRO'];

/* [PROVEEDORES] Proveedores fijos de Recepción. Los que se creen con "CREAR OTRO" (o en Admin → Proveedores)
   se guardan en Firestore: bodProveedores/{id} y se suman a esta lista. */
const PROVEEDORES_BASE = ['ALL PLASTIC', 'AGRICOMINSA', 'HERMETICPLAST', 'MAYRA BOTELLONES Y MAS', 'FLEXOVITEC', 'FLEXOFAMA', 'SERVICESMART'];

/* ── Estado ──────────────────────────────────────────────────────────── */
const S = {
  user: null, perfil: null, nombre: '', roles: [], esAdmin: false, soloLectura: false,
  insumos: [], productos: [], movs: [], asesores: [], usuariosBod: [], proveedoresDB: [], pagosProv: [], errPagos: '', /* [CXP] pagos a proveedores */
  recetas: {}, recEdit: {}, /* [PRODUCCIÓN→PT] recetas por producto y borrador de edición (Admin) */
  tab: 'inicio', form: {}, modo: { RECEPCION: 'PROVEEDOR', TERMINADO: 'PRODUCIR_PT', CARGA: 'CARGA', PRODUCCION: 'INSUMOS', DANO: 'INSUMOS', AJUSTE: 'INSUMOS', stock: 'INSUMOS', admin: 'USUARIOS', FACT: 'FACTURAS', cxpProv: '', cxpEstado: 'PENDIENTES' },
  cuadre: { fecha: '', cache: {}, cargando: false, error: '' },
  hist: { desde: '', hasta: '', etapa: '', q: '', limite: 40 },
  unsubs: [], firma: '', renderPendiente: false, errorReglas: false
};

/* ── Utilidades ──────────────────────────────────────────────────────── */
const $ = s => document.querySelector(s);
function esc(s) { return String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }
function hoy(d = new Date()) { return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0'); }
function haceDias(n) { const d = new Date(); d.setDate(d.getDate() - n); return hoy(d); }
function fmtFecha(f) { if (!f) return '-'; const [y, m, d] = f.split('-'); return `${d}/${m}/${y}`; }
function fmtHora(ms) { return ms ? new Date(ms).toLocaleTimeString('es-EC', { hour: '2-digit', minute: '2-digit' }) : ''; }
function num(n) { return (Number(n) || 0).toLocaleString('es-EC'); }
/* [PRECIO] Formato de dinero y redondeo (Recepción: precio unitario y total por producto) */
function money(n) { return '$' + (Number(n) || 0).toLocaleString('es-EC', { minimumFractionDigits: 2, maximumFractionDigits: 2 }); }
function precioTxt(n) { return '$' + (Number(n) || 0).toLocaleString('es-EC', { minimumFractionDigits: 2, maximumFractionDigits: 4 }); }
function r2(n) { return Math.round((Number(n) || 0) * 100) / 100; }
function slug(s) { return String(s).normalize('NFD').replace(/[̀-ͯ]/g, '').toUpperCase().replace(/[^A-Z0-9]+/g, '_').replace(/^_|_$/g, ''); }
function upper(s, max = 120) { return String(s || '').trim().replace(/\s+/g, ' ').slice(0, max).toUpperCase(); }
function msDe(m) { return m.creadoEn?.toMillis?.() || m.creadoLocal || 0; }
function puede(rol) { return S.esAdmin || S.roles.includes(rol); }
function esPersonalBodega() { return S.esAdmin || S.roles.length > 0; }
function toast(t, ms = 2600) {
  const el = document.createElement('div'); el.className = 'toast'; el.textContent = t;
  document.body.appendChild(el); setTimeout(() => el.remove(), ms);
}
function openModal(html) {
  $('#modalRoot').innerHTML = `<div class="overlay" onclick="if(event.target===this)closeModal()"><div class="modal">${html}</div></div>`;
  document.body.style.overflow = 'hidden';
}
function closeModal() { $('#modalRoot').innerHTML = ''; document.body.style.overflow = ''; }
function etapaBadge(et) { const e = ETAPAS[et] || {}; return `<span class="badge" style="background:var(--${e.c}bg);color:var(--${e.c})">${esc(e.n)} · ${esc(e.corto || et)}</span>`; }
function nombreRuta(r) { return String(r || '').split(':')[1]?.trim() || r || ''; }

/* ── Red ─────────────────────────────────────────────────────────────── */
function pintarRed() {
  const b = $('#netBadge'); if (!b) return;
  const on = navigator.onLine; b.textContent = on ? 'EN LÍNEA' : 'SIN INTERNET'; b.classList.toggle('off', !on);
}
window.addEventListener('online', pintarRed); window.addEventListener('offline', pintarRed);

/* ══════════════════════════ LOGIN / SESIÓN ══════════════════════════ */
function errLogin(t) { const m = $('#loginMsg'); m.textContent = t; m.classList.toggle('hidden', !t); }
async function doLogin() {
  const u = $('#loginUser').value.trim(), p = $('#loginPass').value;
  if (!u || !p) return errLogin('Completa usuario y contraseña.');
  const btn = $('#btnLogin'); btn.disabled = true; btn.textContent = 'Verificando…'; errLogin('');
  try {
    await auth.signInWithEmailAndPassword(emailDeUsuario(u), p);
  } catch (e) {
    const c = e.code || '';
    errLogin(c.includes('network') ? 'Sin conexión. Para el primer ingreso necesitas internet.'
      : c.includes('too-many') ? 'Demasiados intentos. Espera unos minutos.'
      : 'Usuario o contraseña incorrectos.');
  } finally { btn.disabled = false; btn.textContent = 'Ingresar'; }
}
$('#btnLogin').addEventListener('click', doLogin);
$('#loginPass').addEventListener('keydown', e => { if (e.key === 'Enter') doLogin(); });
$('#btnLogout').addEventListener('click', async () => {
  if (!confirm('¿Cerrar sesión?')) return;
  detenerListeners(); await auth.signOut();
});

auth.onAuthStateChanged(async user => {
  if (!user) { detenerListeners(); S.user = null; $('#app').classList.add('hidden'); $('#login').classList.remove('hidden'); return; }
  try {
    const snap = await db.collection('usuarios').doc(user.uid).get();
    const p = snap.exists ? snap.data() : null;
    if (!p) throw new Error('Tu cuenta no tiene perfil configurado. Contacta al administrador.');
    const esAdmin = p.esAdmin === true;
    const roles = (p.esBodega === true && p.activoBodega !== false && Array.isArray(p.rolesBodega)) ? p.rolesBodega.filter(r => ROLES_BODEGA.includes(r)) : [];
    const soloLectura = !esAdmin && roles.length === 0 && p.esSecretaria === true;
    if (!esAdmin && roles.length === 0 && !soloLectura) {
      throw new Error(p.esBodega === true && p.activoBodega === false ? 'Tu usuario de bodega está desactivado.' : 'Esta cuenta no tiene acceso a la app de Bodega.');
    }
    Object.assign(S, { user, perfil: p, esAdmin, roles, soloLectura, nombre: upper(p.nombre || p.usuario || 'USUARIO', 60) });
    entrar();
  } catch (e) {
    await auth.signOut();
    $('#app').classList.add('hidden'); $('#login').classList.remove('hidden');
    errLogin(e.message || 'No se pudo cargar tu perfil.');
  }
});

function entrar() {
  $('#login').classList.add('hidden'); $('#app').classList.remove('hidden');
  const rol = S.esAdmin ? 'ADMINISTRADOR' : S.soloLectura ? 'SOLO CONSULTA' : S.roles.map(r => ETAPAS[r].n + ' ' + ETAPAS[r].corto).join(' · ');
  $('#whoami').textContent = `${S.nombre} — ${rol}`;
  pintarRed();
  let guardada = null; try { guardada = localStorage.getItem('bod_tab'); } catch (e) {}
  const tabs = tabsDisponibles().map(t => t.id);
  S.tab = tabs.includes(guardada) ? guardada : (S.roles.length === 1 ? S.roles[0] : 'inicio');
  iniciarListeners();
  render();
}

/* ══════════════════════════ LISTENERS ══════════════════════════ */
function onErr(nombre) {
  return e => {
    console.error('listener ' + nombre, e);
    if (e.code === 'permission-denied' && !S.errorReglas) { S.errorReglas = true; programarRefresco(); }
  };
}
function iniciarListeners() {
  detenerListeners();
  S.unsubs.push(db.collection('bodInsumos').onSnapshot(snap => {
    S.insumos = snap.docs.map(d => ({ id: d.id, ...d.data() }));
    programarRefresco();
  }, onErr('insumos')));
  S.unsubs.push(db.collection('productos').onSnapshot(snap => {
    S.productos = snap.docs.map(d => ({ id: d.id, ...d.data() })).filter(p => p.activo !== false && p.nombre)
      .sort((a, b) => a.nombre.localeCompare(b.nombre));
    programarRefresco();
  }, onErr('productos')));
  /* [PRODUCCIÓN→PT] Recetas: qué materia prima se gasta por 1 unidad de cada producto */
  S.unsubs.push(db.collection('bodRecetas').onSnapshot(snap => {
    S.recetas = {};
    snap.docs.forEach(d => { const r = d.data(); if (r.producto) S.recetas[r.producto] = (r.insumos || []).filter(x => x.id && Number(x.cantidad) > 0); });
    programarRefresco();
  }, onErr('recetas')));
  S.unsubs.push(db.collection('bodMovimientos').onSnapshot({ includeMetadataChanges: true }, snap => {
    S.movs = snap.docs.map(d => ({ _id: d.id, _pend: d.metadata.hasPendingWrites, ...d.data() }));
    programarRefresco();
  }, onErr('movimientos')));
  /* [PROVEEDORES] Si Firestore aún no tiene la regla, solo avisa en consola: Recepción sigue con la lista fija */
  S.unsubs.push(db.collection('bodProveedores').onSnapshot(snap => {
    S.proveedoresDB = snap.docs.map(d => ({ id: d.id, ...d.data() })).filter(p => p.nombre);
    programarRefresco();
  }, e => console.warn('listener proveedores', e.code)));
  /* [CXP] Pagos a proveedores: los ve y registra Facturación (Oficina) y el administrador */
  if (puede('FACTURACION')) {
    S.unsubs.push(db.collection('bodPagosProveedores').onSnapshot({ includeMetadataChanges: true }, snap => {
      S.pagosProv = snap.docs.map(d => ({ _id: d.id, _pend: d.metadata.hasPendingWrites, ...d.data() })); S.errPagos = '';
      programarRefresco();
    }, e => { console.warn('listener pagos proveedores', e.code); S.errPagos = e.code || 'error'; programarRefresco(); }));
  }
  if (puede('CARGA') || S.esAdmin) {
    S.unsubs.push(db.collection('usuarios').where('esAdmin', '==', false).onSnapshot(snap => {
      S.asesores = snap.docs.map(d => d.data()).filter(u => u.ruta && u.esBodega !== true && u.esSecretaria !== true)
        .map(u => u.ruta).sort();
      programarRefresco();
    }, onErr('asesores')));
  }
  if (S.esAdmin) {
    S.unsubs.push(db.collection('usuarios').where('esBodega', '==', true).onSnapshot(snap => {
      S.usuariosBod = snap.docs.map(d => ({ uid: d.id, ...d.data() })).sort((a, b) => String(a.usuario).localeCompare(String(b.usuario)));
      programarRefresco();
    }, onErr('usuariosBodega')));
  }
}
function detenerListeners() { S.unsubs.forEach(u => { try { u(); } catch (e) {} }); S.unsubs = []; }

let _tRefresco = null;
function programarRefresco() { clearTimeout(_tRefresco); _tRefresco = setTimeout(refrescar, 120); }
/* Las pantallas de formulario se actualizan "en sitio" (sin borrar lo que se está
   escribiendo). Las demás se redibujan, salvo que el usuario esté escribiendo. */
function refrescar() {
  if (!S.user) return;
  const scr = SCREENS[S.tab];
  if (scr && scr.form) return refrescarFormulario();
  const a = document.activeElement;
  if (a && $('#main').contains(a) && /INPUT|TEXTAREA|SELECT/.test(a.tagName)) { S.renderPendiente = true; return; }
  renderMain();
}
document.addEventListener('focusout', () => {
  setTimeout(() => {
    const a = document.activeElement;
    if (S.renderPendiente && !(a && $('#main')?.contains(a) && /INPUT|TEXTAREA|SELECT/.test(a.tagName))) { S.renderPendiente = false; renderMain(); }
  }, 50);
});

/* ══════════════════════════ CÁLCULO DE STOCK ══════════════════════════ */
function calcularStock() {
  const ins = {}, pt = {}, env = {}, cg = {};
  const E = n => (env[n] = env[n] || { ret: 0, prod: 0, dano: 0, aj: 0, stock: 0 });
  const I = id => (ins[id] = ins[id] || { rec: 0, prod: 0, dano: 0, perd: 0, aj: 0, stock: 0 });
  const P = n => (pt[n] = pt[n] || { term: 0, ent: 0, carga: 0, dev: 0, dano: 0, falt: 0, aj: 0, stock: 0 });
  /* [P.T.→CARGA] Producto que tiene Carga = lo que recibió de P. terminado (confirmado) − cargado a camiones + devuelto */
  const C = n => (cg[n] = cg[n] || { rec: 0, carga: 0, dev: 0, stock: 0 });
  /* [PRODUCCIÓN→PT] Materia prima EN PRODUCCIÓN = lo que producción recibió de bodega − lo consumido según receta ± ajuste */
  const lin = {}, L = id => (lin[id] = lin[id] || { rec: 0, cons: 0, aj: 0, dano: 0, stock: 0 });
  for (const m of S.movs) {
    if (m.anulado) continue;
    if (m.entrega?.estado === 'CANCELADA') continue; /* [ENTREGA] envío cancelado por Recepción: no salió */
    for (const it of (m.items || [])) {
      const q = Number(it.cantidad) || 0;
      switch (m.etapa) {
        case 'RECEPCION': I(it.id).rec += q; break;
        case 'PRODUCCION': if (m.area === 'ENVASES') E(it.nombre).prod += q;
          else { /* [ENTREGA] lo que producción devolvió dañado cuenta como dañado, no como "a producción" */
            const d = Math.min(q, (Number(m.entrega?.danado?.[it.id]) || 0) + (Number(m.entrega?.roto?.[it.id]) || 0)); /* + lo que volvió roto */
            const r = Math.min(q - d, Number(m.entrega?.encontrado?.[it.id]) || 0);   /* faltante que apareció en bodega: vuelve al stock */
            const p = Math.min(q - d - r, Number(m.entrega?.perdido?.[it.id]) || 0);  /* faltante que no apareció: pérdida */
            I(it.id).prod += q - d - r - p; I(it.id).dano += d; I(it.id).perd += p;
            /* [PRODUCCIÓN→PT] Llega a producción: si lo envió Recepción, solo lo que Producción confirmó recibido */
            if (m.entrega?.origen === 'RECEPCION') L(it.id).rec += Number(m.entrega.recibido?.[it.id]) || 0;
            else if (m.entrega?.destino === 'TERMINADO') { /* [DIRECTO→PT] no pasa por producción: entra a P. terminado cuando Recepción confirma */
              if (m.entrega.estado === 'CONFIRMADA') P(it.nombre).term += q - d - r - p; }
            else L(it.id).rec += q - d - r - p; }
          break;
        case 'RETORNO_ENVASE': E(it.nombre).ret += q; break;
        case 'TERMINADO': P(it.nombre).term += q; break;
        /* [PRODUCCIÓN→PT] Entra a la bodega de terminado solo lo que P. terminado aceptó */
        /* [CUADRE P.T.] Entra EXACTAMENTE lo que envió Producción; lo dañado y lo faltante que reportó P. terminado se descuentan aparte (el stock neto no cambia) */
        case 'PRODUCIDO': if (m.envioPT && m.envioPT.estado !== 'PENDIENTE') { const x = P(it.nombre); x.term += q; x.dano += Number(m.envioPT.danado?.[it.nombre]) || 0; x.falt += Number(m.envioPT.faltante?.[it.nombre]) || 0; } break;
        /* Las cargas/devoluciones nuevas (area 'CARGA') usan el stock de Carga; las ANTERIORES (area 'TERMINADO') siguen descontando de P. terminado como antes */
        case 'CARGA': if (m.area === 'CARGA') C(it.nombre).carga += q; else P(it.nombre).carga += q; break;
        case 'DEVOLUCION': if (m.area === 'CARGA') C(it.nombre).dev += q; else P(it.nombre).dev += q; break;
        case 'ENTREGA_CARGA': if (!m.producido) P(it.nombre).ent += q; /* [PROD→CARGA] lo producido va directo a Carga: no pasa por el stock de P. terminado */ if (m.entregaCarga && m.entregaCarga.estado !== 'PENDIENTE') C(it.nombre).rec += Number(m.entregaCarga.recibido?.[it.nombre]) || 0; break; /* [P.T.→CARGA] sale de P.T. al entregar; entra a Carga al confirmar */
        case 'DANO': if (m.area === 'INSUMOS') I(it.id).dano += q; else if (m.area === 'ENVASES') E(it.nombre).dano += q; else if (m.area === 'LINEA') L(it.id).dano += q; /* [PROD. DIARIO] */ else P(it.nombre).dano += q; break;
        case 'AJUSTE': if (m.area === 'INSUMOS') I(it.id).aj += q; else if (m.area === 'ENVASES') E(it.nombre).aj += q; else if (m.area === 'LINEA') L(it.id).aj += q; else P(it.nombre).aj += q; break;
      }
    }
    if (m.etapa === 'PRODUCIDO' || (m.etapa === 'ENTREGA_CARGA' && m.producido) || (m.etapa === 'TERMINADO' && m.produccionLista)) for (const c of (m.consumo || [])) L(c.id).cons += Number(c.cantidad) || 0; /* [PRODUCCIÓN→PT] */
  }
  Object.values(lin).forEach(s => s.stock = Math.round((s.rec - s.cons + s.aj - s.dano) * 10000) / 10000);
  Object.values(ins).forEach(s => s.stock = s.rec - s.prod - s.dano - s.perd + s.aj); /* [ENTREGA] − pérdida */
  Object.values(pt).forEach(s => s.stock = s.term - s.ent - s.carga + s.dev - s.dano - s.falt + s.aj);
  Object.values(cg).forEach(s => s.stock = s.rec - s.carga + s.dev);
  Object.values(env).forEach(s => s.stock = s.ret - s.prod - s.dano + s.aj);
  return { ins, pt, env, lin, cg };
}
function insumosActivos() {
  return S.insumos.filter(i => i.activo !== false).sort((a, b) =>
    CATEGORIAS.indexOf(a.categoria) - CATEGORIAS.indexOf(b.categoria) || (a.orden ?? 999) - (b.orden ?? 999) || a.nombre.localeCompare(b.nombre));
}
/* [CAMBIO] Envases vacíos: misma lista fija que la app de pedidos (préstamo/retiro de envases),
   para que el cuadre del camión compare los mismos nombres. */
const ENVASES_PRESTAMO = ['ENVASE AZUL', 'ENVASE LLAVE', 'OFICINA - ENVASE'];
function itemsDeArea(area, stock) {
  if (area === 'INSUMOS') return insumosActivos().map(i => ({ id: i.id, nombre: i.nombre, categoria: i.categoria, stock: stock.ins[i.id]?.stock || 0, minimo: Number(i.minimo) || 0 }));
  if (area === 'LINEA') return insumosActivos().map(i => ({ id: i.id, nombre: i.nombre, categoria: i.categoria, stock: stock.lin[i.id]?.stock || 0, minimo: 0 })); /* [PRODUCCIÓN→PT] */
  if (area === 'ENVASES') return ENVASES_PRESTAMO.map(n => ({ id: n, nombre: n, stock: stock.env[n]?.stock || 0, minimo: 0 }));
  if (area === 'CARGA') return S.productos.map(p => ({ id: p.nombre, nombre: p.nombre, stock: stock.cg[p.nombre]?.stock || 0, minimo: 0 })); /* [P.T.→CARGA] */
  return S.productos.map(p => ({ id: p.nombre, nombre: p.nombre, stock: stock.pt[p.nombre]?.stock || 0, minimo: 0 }));
}
function nombreArea(a) { return a === 'INSUMOS' ? 'Insumos' : a === 'ENVASES' ? 'Envases vacíos' : a === 'LINEA' ? 'Materia prima en producción' : a === 'CARGA' ? 'Producto en Carga' : 'Producto terminado'; }

/* ══════════════════════════ NAVEGACIÓN ══════════════════════════ */
const SCREENS = {
  inicio:     { label: 'Inicio',            render: renderInicio },
  RECEPCION:  { label: '1 · Recepción',     form: true, rol: 'RECEPCION' },
  PRODUCCION: { label: '2 · Producción',    form: true, rol: 'PRODUCCION' },
  TERMINADO:  { label: '3 · P. terminado',  form: true, rol: 'TERMINADO' }, /* [PRODUCCIÓN→PT] sin registro manual: confirma envíos de Producción */
  CARGA:      { label: '4 · Carga camión',  form: true, rol: 'CARGA' },
  FACTURACION: { label: '$ Facturación',    render: renderFacturacion, rol: 'FACTURACION' }, /* [FACTURACIÓN] */
  DANO:       { label: '⚠ Daños',           form: true },
  stock:      { label: 'Stock',             render: renderStock },
  historial:  { label: 'Historial',         render: renderHistorial },
  cuadre:     { label: '⚖ Cuadre camión',   render: renderCuadre, staff: true },
  AJUSTE:     { label: '± Ajuste',          form: true, admin: true },
  admin:      { label: '⚙ Admin',           render: renderAdmin, admin: true }
};
function tabsDisponibles() {
  return Object.entries(SCREENS).filter(([id, s]) => {
    if (s.admin) return S.esAdmin;
    if (s.staff) return S.esAdmin || S.soloLectura;
    if (s.rol) return puede(s.rol);
    if (id === 'DANO') return esPersonalBodega() && !soloFacturacion();
    return true;
  }).map(([id, s]) => ({ id, label: id === 'FACTURACION' && facturasPendientes().length ? s.label + ' (' + facturasPendientes().length + ')' : s.label }));
}
function irA(tab) {
  S.tab = tab; try { localStorage.setItem('bod_tab', tab); } catch (e) {}
  closeModal(); render(); window.scrollTo(0, 0);
}
function render() {
  $('#tabs').innerHTML = tabsDisponibles().map(t => `<button class="${t.id === S.tab ? 'on' : ''}" onclick="irA('${t.id}')">${esc(t.label)}</button>`).join('');
  const on = $('#tabs .on'); if (on) on.scrollIntoView({ inline: 'center', block: 'nearest' });
  renderMain();
}
function renderMain() {
  const scr = SCREENS[S.tab] || SCREENS.inicio;
  let html = '';
  if (S.errorReglas) html += `<div class="msg err">Firestore rechazó una lectura (permiso denegado). Falta publicar las reglas nuevas de la bodega en la consola de Firebase.</div>`;
  html += scr.form ? htmlFormulario(S.tab) : scr.render();
  $('#main').innerHTML = html;
  if (scr.form) { S.firma = firmaFormulario(S.tab); pintarResumen(); }
}

/* ══════════════════════════ FACTURACIÓN (Oficina) ══════════════════════════ */
/* Recepción registra lo físico (cantidad y precio unitario) y la recepción queda con factura.estado = 'PENDIENTE'.
   Oficina completa un IVA % para toda la factura y el total que dice la factura del proveedor. */
const IVA_FACTURA = 15; /* [FACTURACIÓN] IVA fijo de las facturas */
function soloFacturacion() { return !S.esAdmin && S.roles.length > 0 && S.roles.every(r => r === 'FACTURACION'); }
function facturasPendientes() { return S.movs.filter(m => !m.anulado && m.etapa === 'RECEPCION' && m.factura?.estado === 'PENDIENTE').sort((a, b) => msDe(a) - msDe(b)); }
function facturasCompletadas() { return S.movs.filter(m => !m.anulado && m.etapa === 'RECEPCION' && m.factura?.estado === 'COMPLETADA').sort((a, b) => msDe(b) - msDe(a)).slice(0, 15); }
function renderFacturacion() {
  const pend = facturasPendientes(), hechas = facturasCompletadas();
  const editables = S.factEdit || (S.factEdit = {});
  const tarjeta = (m, edit) => {
    const f = m.factura || {};
    /* [PRECIO POR PROVEEDOR] Si la línea aún no tiene precio, se toma el último precio facturado por ESE proveedor;
       si ese proveedor nunca lo facturó, el del catálogo (se puede cambiar) */
    const sug = i => precioSugerido(m.proveedor, i.id, m._id);
    const precioIni = i => i.precioUnitario > 0 ? i.precioUnitario : (sug(i).precio > 0 ? sug(i).precio : '');
    const filas = (m.items || []).map((i, k) => `<div class="item" data-k="${k}" style="flex-wrap:wrap">
        <div class="nm">${esc(i.nombre)}${i.categoria ? `<small>${esc(i.categoria)}</small>` : ''}</div>
        <div class="qty" style="min-width:90px;justify-content:flex-end"><b style="font-size:16px">${num(i.cantidad)}</b>&nbsp;<small style="color:var(--muted)">unid.</small></div>
        <div class="pr"><label>Precio por unidad $</label><input type="number" inputmode="decimal" min="0" step="any" data-f="precio" data-q="${Number(i.cantidad) || 0}" data-id="${esc(i.id)}" data-man="${i.precioUnitario > 0 ? '1' : ''}" placeholder="0.00" value="${precioIni(i)}" oninput="this.dataset.man='1';calcFactura('${esc(m._id)}')"><small data-f="pu" style="color:var(--muted);font-weight:700;margin-left:6px">${precioIni(i) !== '' && Number(i.cantidad) > 0 ? '→ Línea $' + r2(precioIni(i) * Number(i.cantidad)).toFixed(2) : ''}</small><small data-f="src">${i.precioUnitario > 0 ? '' : etiquetaPrecio(sug(i))}</small></div></div>`).join('');
    return `<div class="mov" id="fac_${esc(m._id)}">
      <div class="mov-top"><span class="badge" style="background:var(--e1bg);color:var(--e1)">${edit ? 'Corrigiendo' : 'Pendiente de factura'}</span><span class="when">${fmtFecha(m.fecha)} ${fmtHora(msDe(m))}</span></div>
      <div class="mov-meta">Recibió: <b>${esc(m.creadoPorNombre || '-')}</b> · ${num(m.totalUnidades)} unidades${m.nota ? ' · Obs.: ' + esc(m.nota) : ''}</div>
      <div class="grid2" style="margin:8px 0">
        <div><label class="lbl">Proveedor * (confirma o corrige)</label><input class="in" style="text-transform:uppercase" data-f="prov" list="provDL" value="${esc(m.proveedor || '')}" placeholder="Proveedor" onchange="provFacturaCambio('${esc(m._id)}')"></div>
        <div><label class="lbl">Guía / factura N° * (confirma o corrige)</label><input class="in" style="text-transform:uppercase" data-f="doc" value="${esc(m.documento || '')}" placeholder="Obligatorio"></div>
      </div>
      <div style="margin:8px 0">${filas}</div>
      <label style="display:flex;gap:8px;align-items:center;font-size:13px;font-weight:700;margin:8px 0"><input type="checkbox" data-f="conf" ${edit ? 'checked' : ''} onchange="calcFactura('${esc(m._id)}')"> Confirmo que las cantidades coinciden con la factura</label>
      <div class="grid2">
        <div><label class="lbl">IVA de la factura</label><div class="in" style="display:flex;align-items:center;font-weight:800">${IVA_FACTURA} % (fijo)</div></div>
        <div><label class="lbl">Fecha de vencimiento de la deuda *</label><input class="in" type="date" data-f="vence" value="${esc(f.vence || sumarDias(m.fecha, plazoDeProveedor(m.proveedor, m._id)))}" data-man="${f.vence ? '1' : ''}" oninput="this.dataset.man='1'"></div>
        <div><label class="lbl">VALOR TOTAL de la factura (con IVA) $</label><input class="in" type="number" inputmode="decimal" min="0" step="any" data-f="total" placeholder="0.00" value="${edit && f.totalFactura !== undefined ? f.totalFactura : ''}" data-man="${edit && f.totalFactura !== undefined ? '1' : ''}" oninput="this.dataset.man=this.value===''?'':'1';calcFactura('${esc(m._id)}')"></div>
      </div>
      <div class="msg" data-f="dif" style="background:var(--soft);color:var(--muted)">Escribe los precios por unidad y el total para comparar.</div>
      <div class="actions"><button class="btn btn-main btn-sm" onclick="guardarFactura('${esc(m._id)}')">Guardar valores</button>
        ${edit ? `<button class="btn btn-out btn-sm" onclick="S.factEdit['${esc(m._id)}']=false;renderMain()">Cancelar</button>` : ''}</div></div>`;
  };
  const hecha = m => { const f = m.factura || {}; return `<div class="mov">
      <div class="mov-top"><span class="badge" style="background:var(--okbg);color:var(--ok)">✓ Completada</span><span class="when">${fmtFecha(m.fecha)}</span></div>
      <div class="mov-meta">Proveedor: <b>${esc(m.proveedor || '-')}</b>${m.documento ? ' · Doc: <b>' + esc(m.documento) + '</b>' : ''}<br>Subtotal ${money(f.subtotal)} · IVA ${num(f.ivaPct)}% (${money(f.iva)}) · <b>Total factura ${money(f.totalFactura)}</b>${f.vence ? ' · Vence: <b>' + fmtFecha(f.vence) + '</b>' : ''}${Math.abs(f.diferencia || 0) > 0.009 ? ' · <span style="color:var(--amber)">Diferencia ' + money(f.diferencia) + '</span>' : ''}<br>Completó: ${esc(f.completadoPorNombre || '-')}</div>
      <div class="actions"><button class="btn btn-out btn-sm" onclick="S.factEdit['${esc(m._id)}']=true;renderMain()">Corregir</button></div></div>`; };
  /* [PRECIO AUTOMÁTICO] Con los precios del catálogo ya escritos, recalcula líneas y comparación apenas se pinta la pantalla */
  setTimeout(() => pend.concat(hechas.filter(m => editables[m._id])).forEach(m => { try { calcFactura(m._id); } catch (e) {} }), 0);
  const segF = `<div class="seg" style="margin-bottom:12px"><button class="${S.modo.FACT !== 'PAGOS' ? 'on' : ''}" onclick="setModo('FACT','FACTURAS')">Facturas por completar${pend.length ? ' (' + pend.length + ')' : ''}</button><button class="${S.modo.FACT === 'PAGOS' ? 'on' : ''}" onclick="setModo('FACT','PAGOS')">💵 Pagos a proveedores</button></div>`; /* [CXP] */
  if (S.modo.FACT === 'PAGOS') return segF + renderPagosProv();
  return segF + `<datalist id="provDL">${listaProveedores().map(n => `<option value="${esc(n)}">`).join('')}</datalist><div class="card"><h2>$ Facturación</h2>
      <p class="hint">Recepción registra solo las <b>cantidades</b>. Aquí Oficina las <b>confirma</b> contra la factura del proveedor y escribe el <b>precio por unidad</b> de cada producto (sin IVA) y el <b>VALOR TOTAL</b> de la factura. El IVA es <b>15 %</b> fijo y el sistema calcula el resto con las unidades que ingresó Recepción. Las cantidades no se pueden cambiar desde aquí.</p></div>
    <div class="card"><h2>Por completar (${pend.length})</h2>
      ${pend.length ? pend.map(m => tarjeta(m, false)).join('') : '<div class="empty">No hay facturas pendientes. ✓</div>'}</div>
    ${Object.keys(editables).some(k => editables[k]) ? `<div class="card"><h2>En corrección</h2>${hechas.filter(m => editables[m._id]).map(m => tarjeta(m, true)).join('')}</div>` : ''}
    <div class="card"><h2>Completadas recientes</h2>
      ${hechas.filter(m => !editables[m._id]).length ? hechas.filter(m => !editables[m._id]).map(hecha).join('') : '<div class="empty">Aún no hay facturas completadas.</div>'}</div>`;
}
/* Lee lo escrito en la tarjeta: precios por producto (subtotal = Σ cantidad × precio), IVA % y total */
function leerFactura(id) {
  const box = document.getElementById('fac_' + id); if (!box) return null;
  const precios = [...box.querySelectorAll('[data-f=precio]')].map(el => { const n = Number(String(el.value).replace(',', '.')), q = Number(el.dataset.q) || 0; return { txt: el.value, n, q, linea: r2(n * q) }; }); /* n = precio por unidad; linea = n × cantidad */
  const okPrecios = precios.length > 0 && precios.every(x => x.txt !== '' && x.n >= 0 && x.q > 0);
  const sub = r2(precios.reduce((a, x) => a + (x.n >= 0 ? x.linea : 0), 0)); /* subtotal = Σ unidades × precio por unidad (sin IVA) */
  const totIn = box.querySelector('[data-f=total]').value;
  const iva = IVA_FACTURA, tot = Number(String(totIn).replace(',', '.'));
  return { box, precios, okPrecios, sub, okIva: true, okTot: totIn !== '' && tot > 0, iva, tot, conf: box.querySelector('[data-f=conf]').checked };
}
/* Compara en vivo: subtotal + IVA contra el total que escribió Oficina */
function calcFactura(id) {
  let d = leerFactura(id); if (!d) return;
  /* [TOTAL AUTOMÁTICO] Mientras Oficina no escriba el total a mano, se calcula: subtotal + IVA */
  const totEl = d.box.querySelector('[data-f=total]'), auto = !totEl.dataset.man;
  if (auto) {
    totEl.value = d.okPrecios ? r2(d.sub + r2(d.sub * d.iva / 100)).toFixed(2) : '';
    d = leerFactura(id);
  }
  d.box.querySelectorAll('[data-f=precio]').forEach(el => { /* precio unitario calculado = total de la línea ÷ cantidad */
    const q = Number(el.dataset.q) || 0, n = Number(String(el.value).replace(',', '.')), u = el.parentNode.querySelector('[data-f=pu]');
    if (u) u.textContent = el.value !== '' && q > 0 && n >= 0 ? '→ Línea $' + r2(n * q).toFixed(2) : '';
  });
  const msg = d.box.querySelector('[data-f=dif]');
  if (!d.okPrecios || !d.okIva || !d.okTot) { msg.className = 'msg'; msg.style.cssText = 'background:var(--soft);color:var(--muted)'; msg.textContent = 'Escribe los precios por unidad y el total para comparar.'; return; }
  const valIva = r2(d.sub * d.iva / 100), esperado = r2(d.sub + valIva), dif = r2(d.tot - esperado);
  msg.style.cssText = '';
  if (Math.abs(dif) <= 0.02) { msg.className = 'msg ok'; msg.innerHTML = `✓ ${auto ? 'Total calculado' : 'Cuadra'}: subtotal ${money(d.sub)} + IVA ${money(valIva)} = <b>${money(esperado)}</b>${auto ? '. Si la factura del proveedor dice otro valor, escríbelo en el total.' : ''}`; }
  else { msg.className = 'msg warn'; msg.innerHTML = `⚠ No cuadra. Subtotal de las líneas (${money(d.sub)}) + IVA (${money(valIva)}) da <b>${money(esperado)}</b> y escribiste <b>${money(d.tot)}</b> (diferencia <b>${money(dif)}</b>). Revisa los precios por unidad o el total.`; }
}
function guardarFactura(id) {
  const m = S.movs.find(x => x._id === id), d = leerFactura(id); if (!m || !d) return;
  if (!puede('FACTURACION')) return alert('Tu usuario no tiene la etapa Facturación.');
  if (!d.conf) return alert('Marca la casilla para confirmar que las cantidades coinciden con la factura.');
  const prov = upper(d.box.querySelector('[data-f=prov]').value, 80), docNum = upper(d.box.querySelector('[data-f=doc]').value, 40);
  if (!prov) return alert('OBLIGATORIO: confirma el proveedor.');
  if (!docNum) return alert('OBLIGATORIO: escribe la guía o el número de factura.');
  const normDoc = x => upper(x).replace(/[^A-Z0-9]/g, '');
  const repetida = S.movs.find(x => x._id !== id && !x.anulado && x.etapa === 'RECEPCION' && x.documento && normDoc(x.documento) === normDoc(docNum) && upper(x.proveedor) === prov);
  if (repetida) return alert(`La guía / factura N° ${docNum} ya está ingresada (proveedor ${prov}, fecha ${fmtFecha(repetida.fecha)}). No se puede registrar dos veces.`);
  if (!d.okPrecios) return alert('Escribe el precio por unidad de todos los productos.');
  if (!d.okTot) return alert('Escribe el total de la factura.');
  const vence = d.box.querySelector('[data-f=vence]')?.value || ''; /* [CXP] fecha de vencimiento de la deuda */
  if (!vence) return alert('OBLIGATORIO: escribe la fecha de vencimiento de la deuda.');
  if (vence < m.fecha && !confirm(`La fecha de vencimiento (${fmtFecha(vence)}) es anterior a la fecha de llegada (${fmtFecha(m.fecha)}).\n\n¿Guardar de todas formas?`)) return;
  const valIva = r2(d.sub * d.iva / 100), esperado = r2(d.sub + valIva), dif = r2(d.tot - esperado);
  if (Math.abs(dif) > 0.02 && !confirm(`El total escrito (${money(d.tot)}) no cuadra con subtotal + IVA (${money(esperado)}). Diferencia: ${money(dif)}.\n\n¿Guardar de todas formas?`)) return;
  /* [CONFIRMAR AL GUARDAR] 1.º pregunta si está seguro; 2.º pide revisar que el valor coincida con la factura del proveedor */
  if (!confirm('¿Está seguro que desea guardar?')) return;
  if (!confirm(`Revise que coincida con la factura del proveedor:\n\nProveedor: ${prov}\nGuía / factura N°: ${docNum}\nValor total: ${money(d.tot)}\n\nSi coincide, pulse Aceptar para guardar.`)) return;
  const items = (m.items || []).map((i, k) => {
    const x = d.precios[k], pu = Math.round(x.n * 1e6) / 1e6, sub = x.linea, iv = r2(sub * d.iva / 100); /* precio por unidad × cantidad */
    return { ...i, precioUnitario: pu, ivaPct: d.iva, iva: iv, total: r2(sub + iv) };
  });
  db.collection('bodMovimientos').doc(id).update({
    items, valorTotal: d.tot, proveedor: prov, documento: docNum,
    factura: { estado: 'COMPLETADA', cantidadesConfirmadas: true,
      ...((prov !== upper(m.proveedor) || docNum !== upper(m.documento)) ? { datosRecepcion: { proveedor: m.proveedor || '', documento: m.documento || '' } } : {}), subtotal: d.sub, ivaPct: d.iva, iva: valIva, totalFactura: d.tot, totalCalculado: esperado, diferencia: dif, vence, plazoDias: diasEntre(m.fecha, vence),
      completadoPor: S.user.uid, completadoPorNombre: S.nombre, completadoEn: TS(), completadoLocal: Date.now() }
  }).then(() => toast('Factura completada'))
    .catch(e => alert('❌ No se pudo guardar: ' + (e.code === 'permission-denied' ? 'faltan publicar las reglas de Firestore para Facturación.' : e.message)));
  if (S.factEdit) S.factEdit[id] = false;
}

/* ══════════════════════════ [CXP] PRECIO POR PROVEEDOR Y CUENTAS POR PAGAR ══════════════════════════
   · Precio por proveedor: en Facturación, cada línea se llena con el último precio por unidad que ESE proveedor
     facturó de ese insumo (de las facturas ya completadas). Si nunca lo facturó, se usa el del catálogo y se avisa.
   · Deuda: cada recepción con guía/factura es una deuda (desde que llega, aunque solo tenga guía).
     Valor = total de la factura cuando Facturación la completa; mientras solo hay guía, valor ESTIMADO
     (cantidades × precio del proveedor + IVA).
   · Pagos (colección bodPagosProveedores): los registra Facturación o el administrador; se permiten abonos.
     Saldo = valor − pagos no anulados. */
const PLAZO_DEFECTO = 10; /* días de crédito si el proveedor aún no tiene facturas con vencimiento */
const FORMAS_PAGO = ['TRANSFERENCIA', 'DEPÓSITO', 'EFECTIVO', 'CHEQUE'];
function provKey(s) { return provNorm(s).replace(/[^A-Z0-9]/g, ''); } /* "ALL PLASTIC" = "ALLPLASTIC" */
function sumarDias(f, n) { if (!f) return ''; const [y, m, d] = f.split('-').map(Number); return hoy(new Date(y, m - 1, d + (Number(n) || 0))); }
function diasEntre(a, b) { if (!a || !b) return 0; const [y1, m1, d1] = a.split('-').map(Number), [y2, m2, d2] = b.split('-').map(Number); return Math.round((Date.UTC(y2, m2 - 1, d2) - Date.UTC(y1, m1 - 1, d1)) / 86400000); }
function facturasDeProveedor(prov, excluirId) {
  const k = provKey(prov); if (!k) return [];
  return S.movs.filter(m => !m.anulado && m.etapa === 'RECEPCION' && m._id !== excluirId && m.factura?.estado === 'COMPLETADA' && provKey(m.proveedor) === k)
    .sort((a, b) => (b.factura.completadoLocal || msDe(b)) - (a.factura.completadoLocal || msDe(a)));
}
function precioSugerido(prov, insId, excluirId) {
  for (const m of facturasDeProveedor(prov, excluirId)) {
    const it = (m.items || []).find(x => x.id === insId && Number(x.precioUnitario) > 0);
    if (it) return { precio: Number(it.precioUnitario), origen: 'PROVEEDOR', fecha: m.fecha };
  }
  const cat = Number((S.insumos.find(x => x.id === insId) || {}).precio) || 0;
  return { precio: cat, origen: cat > 0 ? 'CATALOGO' : '' };
}
function etiquetaPrecio(sg) {
  if (sg.origen === 'PROVEEDOR') return `<span style="color:var(--ok);font-weight:700;margin-left:6px">último precio de este proveedor (${fmtFecha(sg.fecha)})</span>`;
  if (sg.origen === 'CATALOGO') return `<span style="color:var(--amber);font-weight:800;margin-left:6px">⚠ precio del catálogo: este proveedor aún no tiene precio, verifica con la factura</span>`;
  return `<span style="color:var(--amber);font-weight:800;margin-left:6px">sin precio guardado para este proveedor</span>`;
}
function plazoDeProveedor(prov, excluirId) {
  const m = facturasDeProveedor(prov, excluirId).find(x => x.factura.vence);
  const d = m ? diasEntre(m.fecha, m.factura.vence) : PLAZO_DEFECTO;
  return d > 0 ? d : PLAZO_DEFECTO;
}
/* Al cambiar el proveedor en la tarjeta: se vuelven a sugerir los precios (solo los que no se escribieron a mano) y el vencimiento */
function provFacturaCambio(id) {
  const m = S.movs.find(x => x._id === id), box = document.getElementById('fac_' + id); if (!m || !box) return;
  const prov = upper(box.querySelector('[data-f=prov]').value, 80);
  box.querySelectorAll('[data-f=precio]').forEach(el => {
    if (el.dataset.man) return;
    const sg = precioSugerido(prov, el.dataset.id, id);
    el.value = sg.precio > 0 ? sg.precio : '';
    const src = el.parentNode.querySelector('[data-f=src]'); if (src) src.innerHTML = etiquetaPrecio(sg);
  });
  const v = box.querySelector('[data-f=vence]'); if (v && !v.dataset.man) v.value = sumarDias(m.fecha, plazoDeProveedor(prov, id));
  calcFactura(id);
}
function deudasProveedores() {
  const pagos = {};
  for (const p of S.pagosProv) if (!p.anulado) (pagos[p.movId] = pagos[p.movId] || []).push(p);
  const h = hoy();
  return S.movs.filter(m => !m.anulado && m.etapa === 'RECEPCION' && m.factura).map(m => {
    const comp = m.factura.estado === 'COMPLETADA';
    let valor = 0;
    if (comp) valor = r2(Number(m.valorTotal) || Number(m.factura.totalFactura) || 0);
    else { const sub = (m.items || []).reduce((a, it) => a + (Number(it.cantidad) || 0) * (precioSugerido(m.proveedor, it.id, m._id).precio || 0), 0); valor = r2(sub + sub * IVA_FACTURA / 100); }
    const ps = (pagos[m._id] || []).sort((a, b) => (a.fecha || '').localeCompare(b.fecha || '') || msDe(a) - msDe(b));
    const pagado = r2(ps.reduce((a, p) => a + (Number(p.valor) || 0), 0)), saldo = r2(valor - pagado);
    const vence = m.factura.vence || sumarDias(m.fecha, plazoDeProveedor(m.proveedor, m._id));
    const estado = (valor > 0 && saldo <= 0.009) ? 'PAGADA' : vence < h ? 'VENCIDA' : pagado > 0 ? 'ABONADA' : 'POR PAGAR';
    return { m, id: m._id, proveedor: upper(m.proveedor) || 'SIN PROVEEDOR', doc: m.documento || '', valor, estimado: !comp, pagos: ps, pagado, saldo, vence, estado };
  });
}
const ESTADOS_CXP = { 'POR PAGAR': ['var(--amberbg)', 'var(--amber)'], 'ABONADA': ['#e3eefc', '#1a4f8f'], 'VENCIDA': ['var(--redbg)', 'var(--red)'], 'PAGADA': ['var(--okbg)', 'var(--ok)'] };
function badgeCxp(e) { const c = ESTADOS_CXP[e] || ['var(--soft)', 'var(--muted)']; return `<span class="badge" style="background:${c[0]};color:${c[1]}">${esc(e)}</span>`; }
function renderPagosProv() {
  if (S.errPagos) return `<div class="msg err">No se pudieron leer los pagos a proveedores (${esc(S.errPagos)}). Falta publicar en Firebase la regla de <b>bodPagosProveedores</b>.</div>`;
  const todas = deudasProveedores(), mes = hoy().slice(0, 7);
  const abiertas = todas.filter(d => d.estado !== 'PAGADA');
  const totDeuda = r2(abiertas.reduce((a, d) => a + d.saldo, 0)), totVenc = r2(abiertas.filter(d => d.estado === 'VENCIDA').reduce((a, d) => a + d.saldo, 0));
  const pagMes = r2(S.pagosProv.filter(p => !p.anulado && (p.fecha || '').startsWith(mes)).reduce((a, p) => a + (Number(p.valor) || 0), 0));
  const porProv = {};
  abiertas.forEach(d => { const r = porProv[d.proveedor] = porProv[d.proveedor] || { n: 0, saldo: 0, venc: 0, prox: '' }; r.n++; r.saldo = r2(r.saldo + d.saldo); if (d.estado === 'VENCIDA') r.venc = r2(r.venc + d.saldo); if (!r.prox || d.vence < r.prox) r.prox = d.vence; });
  const provs = [...new Set(todas.map(d => d.proveedor))].sort();
  const fp = S.modo.cxpProv, fe = S.modo.cxpEstado;
  const vis = todas.filter(d => (!fp || d.proveedor === fp) && (fe === 'TODAS' || (fe === 'PAGADAS' ? d.estado === 'PAGADA' : d.estado !== 'PAGADA')))
    .sort((a, b) => fe === 'PAGADAS' ? (b.m.fecha || '').localeCompare(a.m.fecha || '') : (a.vence || '').localeCompare(b.vence || ''));
  const detalle = d => (d.m.items || []).map(i => `${esc(i.nombre)}: ${num(i.cantidad)}`).join(' · ');
  const fila = d => `<div class="mov">
      <div class="mov-top">${badgeCxp(d.estado)}${d.estimado ? ' <span class="badge" style="background:var(--soft);color:var(--muted)">Solo guía · valor estimado</span>' : ''}<span class="when">Llegó ${fmtFecha(d.m.fecha)}</span></div>
      <div class="mov-meta"><b style="font-size:15px">${esc(d.proveedor)}</b> · ${d.estimado ? 'Guía' : 'Factura'} N° <b>${esc(d.doc || '-')}</b> · Vence: <b style="color:${d.estado === 'VENCIDA' ? 'var(--red)' : 'inherit'}">${fmtFecha(d.vence)}</b><br>
        <small>${detalle(d)}</small><br>
        Valor: <b>${money(d.valor)}</b> · Pagado: <b>${money(d.pagado)}</b> · <span style="font-size:15px">Saldo: <b style="color:${d.saldo > 0.009 ? 'var(--red)' : 'var(--ok)'}">${money(d.saldo)}</b></span>
        ${d.pagos.length ? '<br>' + d.pagos.map(p => `<span class="chip">${fmtFecha(p.fecha)} · ${esc(p.forma)}${p.referencia ? ' N° ' + esc(p.referencia) : ''}: ${money(p.valor)}${p._pend ? ' ⏳' : ''}</span>`).join('') : ''}</div>
      ${d.saldo > 0.009 && !S.soloLectura ? `<div class="actions"><button class="btn btn-main btn-sm" onclick="abrirPagoProv('${d.id}')">💵 Registrar pago</button></div>` : ''}</div>`;
  const ultPagos = S.pagosProv.slice().sort((a, b) => msDe(b) - msDe(a)).slice(0, 15);
  return `<div class="kpis">
      <div class="kpi" style="border-color:var(--amber)"><span>Facturas por pagar</span><b>${num(abiertas.length)}</b><small>${num(Object.keys(porProv).length)} proveedor(es)</small></div>
      <div class="kpi" style="border-color:var(--red)"><span>Deuda total</span><b>${money(totDeuda)}</b><small>saldo pendiente</small></div>
      <div class="kpi" style="border-color:var(--red)"><span>Vencido</span><b>${money(totVenc)}</b><small>${num(abiertas.filter(d => d.estado === 'VENCIDA').length)} factura(s)</small></div>
      <div class="kpi" style="border-color:var(--ok)"><span>Pagado este mes</span><b>${money(pagMes)}</b></div></div>
    <div class="card"><h2>Deuda por proveedor</h2>
      ${Object.keys(porProv).length ? `<div class="tbl-wrap"><table class="tbl"><thead><tr><th>Proveedor</th><th class="n">Facturas</th><th class="n">Vencido</th><th class="n">Deuda</th><th>Próx. vence</th></tr></thead><tbody>
      ${Object.entries(porProv).sort((a, b) => b[1].saldo - a[1].saldo).map(([p, r]) => `<tr style="cursor:pointer" onclick="S.modo.cxpProv='${esc(p)}';renderMain()"><td><b>${esc(p)}</b></td><td class="n">${num(r.n)}</td><td class="n" style="color:${r.venc ? 'var(--red)' : 'inherit'}">${money(r.venc)}</td><td class="n"><b>${money(r.saldo)}</b></td><td>${fmtFecha(r.prox)}</td></tr>`).join('')}</tbody>
      <tfoot><tr><td><b>TOTAL</b></td><td class="n"><b>${num(abiertas.length)}</b></td><td class="n"><b>${money(totVenc)}</b></td><td class="n"><b>${money(totDeuda)}</b></td><td></td></tr></tfoot></table></div>` : '<div class="empty">No se debe nada a proveedores. ✓</div>'}</div>
    <div class="card"><h2>Facturas y guías</h2>
      <div class="grid2" style="margin-bottom:10px">
        <div><label class="lbl">Proveedor</label><select class="in" onchange="S.modo.cxpProv=this.value;renderMain()"><option value="">Todos</option>${provs.map(p => `<option ${p === fp ? 'selected' : ''}>${esc(p)}</option>`).join('')}</select></div>
        <div><label class="lbl">Mostrar</label><select class="in" onchange="S.modo.cxpEstado=this.value;renderMain()">${[['PENDIENTES', 'Por pagar (con saldo)'], ['PAGADAS', 'Pagadas'], ['TODAS', 'Todas']].map(([v, l]) => `<option value="${v}" ${v === fe ? 'selected' : ''}>${l}</option>`).join('')}</select></div></div>
      ${vis.length ? vis.slice(0, 150).map(fila).join('') : '<div class="empty">Sin facturas con ese filtro.</div>'}</div>
    <div class="card"><h2>Últimos pagos registrados</h2>
      ${ultPagos.length ? ultPagos.map(p => `<div class="mov ${p.anulado ? 'anulado' : ''}"><div class="mov-top"><span class="badge" style="background:var(--okbg);color:var(--ok)">💵 ${money(p.valor)}</span><span class="when">${fmtFecha(p.fecha)}</span></div>
        <div class="mov-meta">${esc(p.proveedor)} · Fact./guía N° <b>${esc(p.documento || '-')}</b> · ${esc(p.forma)}${p.referencia ? ' N° ' + esc(p.referencia) : ''}${p.nota ? ' · ' + esc(p.nota) : ''}<br>Registró: ${esc(p.creadoPorNombre || '-')}${p.anulado ? ` · <span style="color:var(--red)">ANULADO por ${esc(p.anuladoPorNombre || '-')}: ${esc(p.motivoAnulacion || '')}</span>` : ''}</div>
        ${S.esAdmin && !p.anulado ? `<div class="actions"><button class="btn btn-out btn-sm" onclick="anularPagoProv('${p._id}')">Anular pago</button></div>` : ''}</div>`).join('') : '<div class="empty">Todavía no hay pagos registrados.</div>'}</div>`;
}
function abrirPagoProv(id) {
  const d = deudasProveedores().find(x => x.id === id); if (!d) return;
  openModal(`<h3>💵 Registrar pago al proveedor</h3>
    <div class="mov-meta"><b>${esc(d.proveedor)}</b> · ${d.estimado ? 'Guía' : 'Factura'} N° <b>${esc(d.doc || '-')}</b><br>Valor: <b>${money(d.valor)}</b> · Pagado: ${money(d.pagado)} · Saldo: <b style="color:var(--red)">${money(d.saldo)}</b></div>
    ${d.estimado ? '<div class="msg warn">Esta guía aún no tiene factura completada: el valor es un <b>estimado</b>.</div>' : ''}
    <div class="grid2">
      <div><label class="lbl">Fecha de pago / depósito *</label><input class="in" type="date" id="pgFecha" value="${hoy()}" max="${hoy()}"></div>
      <div><label class="lbl">Forma de pago *</label><select class="in" id="pgForma">${FORMAS_PAGO.map(f => `<option>${f}</option>`).join('')}</select></div>
      <div><label class="lbl">N° de comprobante / cheque</label><input class="in" id="pgRef" style="text-transform:uppercase" placeholder="Obligatorio salvo efectivo"></div>
      <div><label class="lbl">Valor pagado $ *</label><input class="in" type="number" inputmode="decimal" min="0" step="any" id="pgValor" value="${d.saldo.toFixed(2)}"></div>
    </div>
    <label class="lbl">Observación</label><input class="in" id="pgNota" style="text-transform:uppercase" placeholder="Opcional">
    <div class="actions"><button class="btn btn-out" style="flex:1" onclick="closeModal()">Cancelar</button>
      <button class="btn btn-main" style="flex:2" onclick="guardarPagoProv('${id}')">Guardar pago</button></div>`);
}
function guardarPagoProv(id) {
  const d = deudasProveedores().find(x => x.id === id); if (!d) return closeModal();
  if (!puede('FACTURACION')) return alert('Tu usuario no tiene la etapa Facturación.');
  const fecha = $('#pgFecha').value, forma = $('#pgForma').value, ref = upper($('#pgRef').value, 40), nota = upper($('#pgNota').value, 200);
  const valor = r2(Number(String($('#pgValor').value).replace(',', '.')));
  if (!fecha) return alert('Escribe la fecha del pago.');
  if (fecha > hoy()) return alert('La fecha del pago no puede ser futura.');
  if (!(valor > 0)) return alert('Escribe el valor pagado.');
  if (valor > d.saldo + 0.01) return alert(`El valor (${money(valor)}) es mayor al saldo de esta factura (${money(d.saldo)}).`);
  if (forma !== 'EFECTIVO' && !ref) return alert('Escribe el N° de comprobante o de cheque.');
  if (!confirm(`¿Registrar este pago?\n\nProveedor: ${d.proveedor}\nFactura / guía N°: ${d.doc || '-'}\n${forma}${ref ? ' N° ' + ref : ''} · ${fmtFecha(fecha)}\nValor: ${money(valor)}\nSaldo que queda: ${money(r2(d.saldo - valor))}`)) return;
  db.collection('bodPagosProveedores').doc().set({
    movId: id, proveedor: d.proveedor, documento: d.doc, fecha, forma, referencia: ref, valor, nota,
    creadoPor: S.user.uid, creadoPorNombre: S.nombre, creadoEn: TS(), creadoLocal: Date.now(), anulado: false, app: APP_VERSION
  }).catch(e => alert('❌ No se guardó el pago: ' + (e.code === 'permission-denied' ? 'falta publicar en Firebase la regla de bodPagosProveedores.' : e.message)));
  closeModal(); toast('Pago registrado');
}
function anularPagoProv(id) {
  if (!S.esAdmin) return;
  const p = S.pagosProv.find(x => x._id === id); if (!p || p.anulado) return;
  const mot = prompt(`Anular pago de ${money(p.valor)} a ${p.proveedor} (N° ${p.documento || '-'}).\nEscribe el motivo:`);
  if (mot === null) return; if (!mot.trim()) return alert('Escribe el motivo.');
  db.collection('bodPagosProveedores').doc(id).update({ anulado: true, anuladoPor: S.user.uid, anuladoPorNombre: S.nombre, anuladoEn: TS(), motivoAnulacion: upper(mot, 200) })
    .then(() => toast('Pago anulado')).catch(e => alert('❌ No se pudo anular: ' + e.message));
}

/* ══════════════════════════ INICIO ══════════════════════════ */
function renderInicio() {
  const st = calcularStock(), f = hoy();
  const deHoy = S.movs.filter(m => !m.anulado && m.fecha === f);
  const tot = et => deHoy.filter(m => m.etapa === et).reduce((a, m) => a + (Number(m.totalUnidades) || 0), 0);
  /* [TERMINADO-HOY] desglose por producto de lo producido hoy (mismos nombres del catálogo de productos) */
  const prodHoy = {};
  for (const m of deHoy) if (m.etapa === 'TERMINADO' || m.etapa === 'PRODUCIDO' || (m.etapa === 'ENTREGA_CARGA' && m.producido)) for (const it of (m.items || [])) prodHoy[it.nombre] = (prodHoy[it.nombre] || 0) + (Number(it.cantidad) || 0);
  const detProd = Object.entries(prodHoy).filter(([, q]) => q > 0).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0], 'es'))
    .map(([n, q]) => `${esc(n)}: <b>${num(q)}</b>`).join(' · ');
  const bajos = itemsDeArea('INSUMOS', st).filter(i => i.minimo > 0 && i.stock <= i.minimo);
  const negativos = [...itemsDeArea('INSUMOS', st), ...itemsDeArea('TERMINADO', st)].filter(i => i.stock < 0);
  const quick = ['RECEPCION', 'PRODUCCION', 'TERMINADO', 'CARGA'].filter(puede).map(et => {
    const e = ETAPAS[et];
    return `<button style="background:var(--${e.c}bg);color:var(--${e.c})" onclick="irA('${et}')">${e.n} · ${esc(e.titulo)}<small>${esc(e.desc)}</small></button>`;
  }).join('');
  const ultimos = [...deHoy].sort((a, b) => msDe(b) - msDe(a)).slice(0, 6);
  const sinCatalogo = S.insumos.length === 0;
  return `
  <div class="card">
    <h2>Hola, ${esc(S.nombre)}</h2>
    <p class="hint">Hoy ${fmtFecha(f)}. Así fluye el producto en la planta:</p>
    <div class="flow">
      <span class="badge" style="background:var(--e1bg);color:var(--e1)">1 Recepción</span><span class="arrow">→</span>
      <span class="badge" style="background:var(--e2bg);color:var(--e2)">2 Producción</span><span class="arrow">→</span>
      <span class="badge" style="background:var(--e3bg);color:var(--e3)">3 P. terminado</span><span class="arrow">→</span>
      <span class="badge" style="background:var(--e4bg);color:var(--e4)">4 Camión</span>
    </div>
  </div>
  ${sinCatalogo && S.esAdmin ? `<div class="msg warn">Todavía no hay catálogo de insumos. Ve a <b>⚙ Admin → Catálogo</b> y pulsa “Cargar lista inicial”.</div>` : ''}
  ${avisoEntregasInicio()}${avisoPTInicio()}${avisoCargaInicio()}
  ${quick ? `<div class="quick" style="margin-bottom:12px">${quick}</div>` : ''}
  <div class="kpis">
    <div class="kpi" style="border-color:var(--e1)"><span>Recibido hoy</span><b>${num(tot('RECEPCION'))}</b><small>unidades de insumos</small></div>
    <div class="kpi" style="border-color:var(--e2)"><span>A producción hoy</span><b>${num(tot('PRODUCCION'))}</b><small>unidades de insumos</small></div>
    <div class="kpi" style="border-color:var(--e3)"><span>Terminado hoy</span><b>${num(tot('TERMINADO') + tot('PRODUCIDO') + deHoy.filter(m => m.etapa === 'ENTREGA_CARGA' && m.producido).reduce((a, m) => a + (Number(m.totalUnidades) || 0), 0))}</b><small>producidos hoy</small>${detProd ? `<small style="display:block;margin-top:4px;line-height:1.4">${detProd}</small>` : ''}</div>
    <div class="kpi" style="border-color:var(--e4)"><span>Cargado hoy</span><b>${num(tot('CARGA') - tot('DEVOLUCION'))}</b><small>neto (carga − devolución)</small></div>
    <div class="kpi" style="border-color:var(--ev)"><span>Envases recuperados hoy</span><b>${num(tot('RETORNO_ENVASE'))}</b><small>préstamos devueltos</small></div>
    <div class="kpi" style="border-color:var(--ed)"><span>Daños hoy</span><b>${num(tot('DANO'))}</b><small>unidades</small></div>
  </div>
  ${bajos.length ? `<div class="card"><h2 style="color:var(--red)">Insumos en o bajo el mínimo (${bajos.length})</h2>
    <div class="mov-items" style="margin-top:8px">${bajos.map(i => `<span class="chip">${esc(i.categoria)} · ${esc(i.nombre)}: <b>${num(i.stock)}</b> / mín ${num(i.minimo)}</span>`).join('')}</div></div>` : ''}
  ${negativos.length ? `<div class="msg err">Hay ${negativos.length} ítem(s) con stock negativo — revisa el historial o haz un ajuste por conteo físico.</div>` : ''}
  <div class="card"><h2>Movimientos de hoy</h2>
    ${ultimos.length ? ultimos.map(m => htmlMov(m)).join('') + `<button class="btn btn-out btn-sm" onclick="irA('historial')">Ver historial completo</button>` : `<div class="empty">Todavía no hay movimientos hoy.</div>`}
  </div>`;
}

/* ══════════════════════════ FORMULARIOS DE ETAPA ══════════════════════════ */
function cfgDe(tab) {
  switch (tab) {
    case 'RECEPCION': {
      /* [ENTREGA] Recepción puede además ENVIAR insumos a producción (producción confirma lo que recibe) */
      const segR = { modo: 'RECEPCION', ops: [['PROVEEDOR', '1 · Recibir del proveedor'], ['ENVIO', '➜ Enviar a producción']] };
      if (S.modo.RECEPCION === 'ENVIO') return { key: 'ENVIO_PROD', etapa: 'PRODUCCION', area: 'INSUMOS', limitar: true, envio: true, campos: ['fecha', 'nota'], seg: segR };
      return { key: 'RECEPCION', etapa: 'RECEPCION', area: 'INSUMOS', limitar: false, factura: true, campos: ['proveedor', 'documento', 'fecha', 'nota'], seg: segR };
    }
    case 'PRODUCCION': {
      /* [PROD→CARGA] Producción ya no envía a P. terminado: P. terminado registra lo producido y lo envía directo a Carga */
      const segP = { modo: 'PRODUCCION', ops: [['INSUMOS', 'Insumos']] };
      if (S.modo.PRODUCCION === 'PRODUCIR') S.modo.PRODUCCION = 'INSUMOS';
      const env = S.modo.PRODUCCION === 'ENVASES';
      return { key: env ? 'PRODUCCION_ENV' : 'PRODUCCION', etapa: 'PRODUCCION', area: env ? 'ENVASES' : 'INSUMOS', limitar: true,
        campos: !env && requiereAvisoRecepcion() ? ['autoriza', 'motivoSalida', 'directoPT', 'fecha', 'nota'] : ['fecha', 'nota'],
        seg: segP };
    }
    case 'TERMINADO': { /* [P.T. 2 PASOS] 1) Producción lista → entra a P. terminado  2) Enviar producción a Carga (sale de lo confirmado) */
      const segT = { modo: 'TERMINADO', ops: [['PRODUCIR_PT', '✔ Producción lista → P. terminado'], ['ENTREGAR', '➜ Enviar producción a Carga']] };
      if (S.modo.TERMINADO !== 'ENTREGAR') S.modo.TERMINADO = 'PRODUCIR_PT'; /* se quitaron "Recibir de Producción" y "Entregar a Carga" */
      /* [PROD→CARGA] Envía a Carga solo lo que ya confirmó como producción lista (stock de P. terminado); Carga confirma lo que recibe */
      if (S.modo.TERMINADO === 'ENTREGAR') return { key: 'ENTREGA_CARGA', etapa: 'ENTREGA_CARGA', area: 'TERMINADO', limitar: true, entregaCarga: true, campos: ['fecha', 'nota'], seg: segT };
      /* [PROD LISTA→PT] Confirma lo producido durante el día (incluye botellones llenados): la materia prima se descuenta según la receta y entra a P. terminado */
      return { key: 'PRODUCIR_PT', etapa: 'TERMINADO', area: 'TERMINADO', limitar: false, produce: true, produceT: true, campos: ['fecha', 'nota'], seg: segT };
    }
    case 'CARGA': {
      const segC = { modo: 'CARGA', ops: [['CARGA', '4 · Cargar'], ['DEVOLUCION', '↩ Devolución'], ['RETORNO_ENVASE', '♻ Envases']] };
      if (S.modo.CARGA === 'RETORNO_ENVASE') return { key: 'RETORNO_ENVASE', etapa: 'RETORNO_ENVASE', area: 'ENVASES', limitar: false, campos: ['asesor', 'fecha', 'nota'], seg: segC };
      const dev = S.modo.CARGA === 'DEVOLUCION';
      return { key: dev ? 'DEVOLUCION' : 'CARGA', etapa: dev ? 'DEVOLUCION' : 'CARGA', area: 'CARGA', limitar: !dev, campos: ['asesor', 'fecha', 'nota'], seg: segC };
    }
    case 'DANO': {
      /* [DAÑOS-RECEPCIÓN] Quien solo tiene la etapa Recepción no registra daños de P. terminado (Insumos y Envases vacíos sí) */
      const sinTerminado = !S.esAdmin && S.roles.length > 0 && S.roles.every(r => r === 'RECEPCION');
      if (sinTerminado && S.modo.DANO === 'TERMINADO') S.modo.DANO = 'INSUMOS';
      if (S.modo.DANO === 'ENVASES') S.modo.DANO = 'INSUMOS'; /* ya no hay daños de envases vacíos */
      const veLinea = puede('PRODUCCION'); /* [PROD. DIARIO] solo Producción y admin registran daños de la línea */
      if (S.modo.DANO === 'LINEA' && !veLinea) S.modo.DANO = 'INSUMOS';
      const a = S.modo.DANO;
      const opsDano = [['INSUMOS', 'Insumos'], ...(veLinea ? [['LINEA', 'Prod. Diario']] : []), ['TERMINADO', 'P. terminado']];
      return { key: 'DANO_' + a, etapa: 'DANO', area: a, limitar: true, campos: ['motivo', 'fecha', 'nota'],
        seg: { modo: 'DANO', ops: sinTerminado ? opsDano.filter(o => o[0] !== 'TERMINADO') : opsDano } };
    }
    case 'AJUSTE': {
      const a = S.modo.AJUSTE;
      return { key: 'AJUSTE_' + a, etapa: 'AJUSTE', area: a, conteo: true, campos: ['fecha', 'nota'],
        seg: { modo: 'AJUSTE', ops: [['INSUMOS', 'Insumos'], ['LINEA', 'En producción'], ['TERMINADO', 'P. terminado'], ['ENVASES', 'Envases vacíos']] } };
    }
  }
}
function estadoForm(key) {
  if (!S.form[key]) S.form[key] = { qty: {}, campos: { fecha: hoy(), motivo: 'ROTO' }, q: '' };
  if (!S.form[key].precio) S.form[key].precio = {}; /* [PRECIO] */
  if (!S.form[key].iva) S.form[key].iva = {}; /* [IVA] % de IVA por producto */
  if (!S.esAdmin) S.form[key].campos.fecha = hoy(); /* [FECHA] solo el administrador puede cambiar la fecha; el resto siempre usa la de hoy */
  return S.form[key];
}
function firmaFormulario(tab) {
  const c = cfgDe(tab);
  const ids = (c.area === 'INSUMOS' || c.area === 'LINEA') ? insumosActivos().map(i => i.id + i.nombre) : S.productos.map(p => p.nombre + c.area);
  return c.key + '|' + ids.join(',') + '|' + S.asesores.join(',') + '|' + S.errorReglas + '|' + firmaEntregas(tab) +
    (c.campos.includes('proveedor') ? '|' + listaProveedores().join(',') : '') + /* [PROVEEDORES] */
    (c.produce ? '|' + JSON.stringify(S.recetas) + '|' + firmaPT() : '') + /* [PRODUCCIÓN→PT] */
    (c.produceT ? '|' + S.movs.filter(m => m.produccionLista).map(m => m._id + (m.anulado ? 'x' : '')).join(',') : '') + /* [PROD LISTA→PT] refresca el resumen del día */
    ((tab === 'TERMINADO' || tab === 'CARGA') ? '|' + firmaPT() + '|' + firmaCargaEnt() : ''); /* [P.T.→CARGA] */
}
function refrescarFormulario() {
  if (firmaFormulario(S.tab) !== S.firma) { renderMain(); return; }
  /* Solo actualiza las etiquetas de stock, sin tocar los campos */
  const c = cfgDe(S.tab), st = calcularStock(), f = estadoForm(c.key);
  for (const it of itemsDeArea(c.area, st)) {
    const row = document.querySelector(`.item[data-id="${CSS.escape(it.id)}"]`); if (!row) continue;
    const sm = row.querySelector('small'); if (sm) { sm.innerHTML = etiquetaStock(c, it, st); sm.classList.toggle('low', it.minimo > 0 && it.stock <= it.minimo || it.stock < 0); }
    marcarInput(c, it, row.querySelector('input'), f.qty[it.id]);
  }
  pintarResumen();
}
/* [ALCANZA] Cuántas unidades completas se pueden producir con la materia prima EN PRODUCCIÓN y qué insumo limita */
function alcanzaPara(nombre, st) {
  const r = recetaDe(nombre); if (!r.length) return null;
  let min = Infinity, lim = null;
  for (const x of r) {
    const disp = st.lin[x.id]?.stock || 0, q = Number(x.cantidad) || 0; if (!(q > 0)) continue;
    const n = Math.max(0, Math.floor(disp / q + 1e-9));
    if (n < min) { min = n; lim = { id: x.id, disp }; }
  }
  if (!lim) return null;
  const ins = S.insumos.find(i => i.id === lim.id) || {};
  return { n: min, limita: ins.nombre || lim.id, disp: lim.disp };
}
/* [RECEPCIÓN→PRODUCCIÓN] Lo que Recepción envió a producción: conf = recibido y confirmado por Producción HOY; pend = enviado y aún por confirmar */
function enviosRecepcion() {
  const hoyS = hoy(), conf = {}, pend = {};
  for (const m of S.movs) {
    if (m.anulado || m.etapa !== 'PRODUCCION' || m.area === 'ENVASES' || m.entrega?.origen !== 'RECEPCION') continue;
    if (m.entrega.estado === 'CANCELADA') continue;
    if (m.entrega.estado === 'PENDIENTE_PRODUCCION') {
      for (const it of (m.items || [])) pend[it.id] = (pend[it.id] || 0) + (Number(it.cantidad) || 0);
    } else if (m.entrega.recibido && m.fecha === hoyS) {
      for (const it of (m.items || [])) conf[it.id] = (conf[it.id] || 0) + (Number(m.entrega.recibido[it.id]) || 0);
    }
  }
  return { conf, pend };
}
function etiquetaStock(c, it, st) {
  if (c.produce) { /* [PRODUCCIÓN→PT] [ALCANZA] */
    const a = alcanzaPara(it.nombre, st || calcularStock());
    if (!a) return '<span style="color:var(--red)">Sin insumos de productos — pídelos al administrador</span>';
    return `<span style="color:${a.n > 0 ? 'var(--ok)' : 'var(--red)'}">Alcanza para: <b>${num(a.n)}</b></span> · limita: ${esc(a.limita)} (${num(a.disp)} en producción)`;
  }
  if (c.conteo) return `Sistema: <b>${num(it.stock)}</b>`;
  if (c.limitar && c.etapa === 'PRODUCCION' && c.area === 'INSUMOS' && !c.envio) { /* [RECEPCIÓN→PRODUCCIÓN] lo que Recepción manda a la planta */
    st = st || calcularStock();
    const r = st._recep || (st._recep = enviosRecepcion());
    const pill = (txt, v, bg, fg) => `<span style="display:inline-block;margin:3px 6px 0 0;padding:3px 9px;border-radius:999px;background:${bg};color:${fg};font-size:13px;font-weight:700">${txt}: <b style="font-size:14px">${num(v)}</b></span>`;
    return `<span style="display:block;font-size:15px;font-weight:800;color:var(--navy)">Disponible en bodega: <b style="font-size:17px">${num(it.stock)}</b></span>`
      + pill('Recepción envió hoy', r.conf[it.id] || 0, '#e6f4ea', '#0d6b3a')
      + pill('Por confirmar', r.pend[it.id] || 0, '#fff4d6', '#8a5a00')
      + pill('En producción', st.lin[it.id]?.stock || 0, '#e3eefc', '#1a4f8f');
  }
  if (c.etapa === 'CARGA') { /* [P.T.→CARGA] se carga solo lo que Carga ya recibió; se muestra dónde está el resto */
    const enPT = st.pt[it.nombre]?.stock || 0, porConf = entregasCarga().filter(m => m.entregaCarga.estado === 'PENDIENTE').reduce((a, m) => a + (m.items || []).filter(x => x.nombre === it.nombre).reduce((b, x) => b + (Number(x.cantidad) || 0), 0), 0);
    const pill = (t, v, bg, c2) => `<span style="display:inline-block;margin:3px 6px 0 0;padding:3px 8px;border-radius:999px;font-size:12px;font-weight:700;background:${bg};color:${c2}">${t}: ${num(v)}</span>`;
    return `<span style="display:block;font-size:15px;font-weight:800;color:var(--navy)">Disponible en Carga: <b style="font-size:17px">${num(it.stock)}</b></span>`
      + pill('En P. terminado (sin entregar)', enPT, '#e3eefc', '#1a4f8f') + (porConf ? pill('Por confirmar en Carga', porConf, '#fff4d6', '#8a5a00') : '');
  }
  if (c.entregaCarga) { const pd = pendientesPT()[it.nombre] || 0; /* [P.T.→CARGA] lo que llegó a P. terminado pero aún no se confirma */
    return `Disponible: <b>${num(it.stock)}</b>` + (pd ? ` · <span style="color:var(--amber);font-weight:800">Por confirmar: ${num(pd)}</span>` : ''); }
  if (c.limitar) return `Disponible: <b>${num(it.stock)}</b>`;
  return `En bodega: ${num(it.stock)}${it.minimo ? ` · mín ${num(it.minimo)}` : ''}`;
}
function marcarInput(c, it, inp, v) {
  if (!inp) return;
  const tiene = v !== undefined && v !== null && (c.conteo || v > 0);
  inp.classList.toggle('has', tiene);
  inp.classList.toggle('over', !!(c.limitar && v > it.stock));
}
function campoHTML(c, f, campo) {
  const v = f.campos[campo] ?? '';
  const on = `oninput="setCampo('${c.key}','${campo}',this.value)"`;
  switch (campo) {
    case 'fecha': return S.esAdmin
      ? `<div><label class="lbl">Fecha</label><input class="in" type="date" value="${esc(v)}" max="${hoy()}" ${on}></div>`
      : `<div><label class="lbl">Fecha</label><input class="in" type="date" value="${hoy()}" disabled title="La fecha solo la cambia el administrador"></div>`; /* [FECHA] */
    case 'proveedor': { /* [PROVEEDORES] buscador + CREAR OTRO */
      const vU = upper(v), crear = !!f.provNuevo;
      return `<div style="position:relative"><label class="lbl">Proveedor *</label>
        ${crear ? `<input class="in" id="provNuevoIn" style="text-transform:uppercase" placeholder="Nombre del nuevo proveedor" value="${esc(f.provTexto || '')}"
            oninput="estadoForm('${c.key}').provTexto=this.value" onkeydown="if(event.key==='Enter'){event.preventDefault();guardarProveedorNuevo('${c.key}')}">
          <div class="actions" style="margin-top:8px"><button type="button" class="btn btn-main btn-sm" onclick="guardarProveedorNuevo('${c.key}')">Guardar proveedor</button>
            <button type="button" class="btn btn-out btn-sm" onclick="cancelarProveedorNuevo('${c.key}')">Cancelar</button></div>`
        : `<input class="in" id="provIn" autocomplete="off" style="text-transform:uppercase" placeholder="🔍 Buscar proveedor…" value="${esc(vU || f.provQ || '')}"
            onfocus="provAbrir('${c.key}',this)" oninput="provFiltrar('${c.key}',this.value)" onkeydown="provTecla(event,'${c.key}',this)" onblur="provCerrar('${c.key}')">
          <div class="provlista" id="provLista" style="display:none"></div>`}</div>`;
    }
    case 'documento': return `<div><label class="lbl">Guía / factura N° *</label><input class="in" style="text-transform:uppercase" value="${esc(v)}" placeholder="Obligatorio" ${on}></div>`;
    case 'nota': return `<div style="grid-column:1/-1"><label class="lbl">Observación</label><textarea class="in" style="text-transform:uppercase" placeholder="Lote, turno, placa del camión, novedad…" ${on}>${esc(v)}</textarea></div>`;
    case 'asesor': return `<div><label class="lbl">Asesor / ruta *</label><select class="in" onchange="setCampo('${c.key}','asesor',this.value)">
        <option value="">— Selecciona el asesor —</option>${S.asesores.map(r => `<option value="${esc(r)}" ${r === v ? 'selected' : ''}>${esc(r)}</option>`).join('')}</select>
        ${S.asesores.length ? '' : '<div class="msg warn">No se pudo cargar la lista de asesores.</div>'}</div>`;
    case 'autoriza': case 'motivoSalida': {
      const esAut = campo === 'autoriza';
      const ops = esAut ? AUTORIZA_OPCIONES : MOTIVOS_SALIDA, otro = campo + 'Otro';
      const pideTexto = x => esAut ? AUTORIZA_CON_NOMBRE.includes(x) : x === 'OTRO'; /* Administrador / Dueño: escribir el nombre */
      return `<div><label class="lbl">${esAut ? 'Autorizado por *' : 'Motivo de la salida *'}</label>
        <select class="in" onchange="setCampo('${c.key}','${campo}',this.value);this.nextElementSibling.style.display=${esAut ? "(this.value==='ADMINISTRADOR'||this.value==='DUEÑO')" : "this.value==='OTRO'"}?'':'none'">
          <option value="">— Selecciona —</option>${ops.map(o => `<option value="${esc(o)}" ${o === v ? 'selected' : ''}>${esc(esAut && pideTexto(o) ? o + ' (escribir el nombre)' : o === 'OTRO' ? 'OTRO (escribir)' : o)}</option>`).join('')}</select>
        <input class="in" style="margin-top:6px;text-transform:uppercase;${pideTexto(v) ? '' : 'display:none'}" value="${esc(f.campos[otro] || '')}" placeholder="${esAut ? 'Nombre del administrador o del dueño' : 'Escribe el motivo'}" oninput="setCampo('${c.key}','${otro}',this.value)"></div>`;
    }
    case 'directoPT': return `<div style="grid-column:1/-1"><label style="display:flex;gap:10px;align-items:flex-start;padding:10px;border:2px solid var(--line);border-radius:10px;cursor:pointer"><input type="checkbox" style="width:22px;height:22px;flex:none" ${f.campos.directoPT ? 'checked' : ''} onchange="setCampo('${c.key}','directoPT',this.checked)"><span><b>➜ Va directo a Producto terminado</b></span></label></div>`;
    case 'motivo': return `<div><label class="lbl">Motivo</label><select class="in" onchange="setCampo('${c.key}','motivo',this.value)">
        ${MOTIVOS_DANO.map(m => `<option ${m === v ? 'selected' : ''}>${m}</option>`).join('')}</select></div>`;
  }
  return '';
}
function htmlFormulario(tab) {
  const c = cfgDe(tab), f = estadoForm(c.key), st = calcularStock();
  const e = c.envio ? { ...ETAPAS.PRODUCCION, n: '➜', titulo: 'Enviar a producción', desc: 'Recepción entrega insumos a la línea de producción. Producción confirmará producto por producto lo que recibe.' }
    : c.aCarga ? { ...ETAPAS.ENTREGA_CARGA, n: '3➜4', titulo: 'Producción → Carga', desc: 'Escribe cuántos productos terminados se hicieron. La materia prima se descuenta sola según los insumos de productos y el producto va directo a Carga.' } /* [PROD→CARGA] */
    : (c.entregaCarga && c.key === 'ENTREGA_CARGA') ? { ...ETAPAS.ENTREGA_CARGA, titulo: 'Enviar producción a Carga', desc: 'Escribe cuánto producto terminado mandas a Carga. Solo puedes enviar lo que ya confirmaste como producción lista. Carga confirma lo que recibe.' }
    : c.produceT ? { ...ETAPAS.TERMINADO, n: '2➜3', titulo: 'Producción lista → P. terminado', desc: 'Escribe cuántos productos terminados están listos. La materia prima se descuenta sola según los insumos de productos y el producto entra directo a la bodega de P. terminado.' } /* [PROD LISTA→PT] */
    : ETAPAS[c.etapa];
  let avisoProd = c.produce ? `<div class="msg info">Escribe cuántas unidades de cada producto terminado hiciste. La materia prima se descuenta <b>sola</b> según los insumos de productos, de lo que tienes en producción. ${c.produceT ? 'Al guardar, tú confirmas que la producción está <b>lista</b> y entra directo a <b>Producto terminado</b>.' : `El envío queda <b>pendiente</b> hasta que ${c.aCarga ? 'Carga' : 'Producto terminado'} lo confirme.`}</div>` : ''; /* [PRODUCCIÓN→PT] */
  const items = itemsDeArea(c.area, st);
  let aviso = '';
  if (c.etapa === 'CARGA') aviso = `<div class="msg info">Solo puedes cargar lo que P. terminado te <b>entregó y tú confirmaste</b>. Los envases vacíos de CAMBIO <b>no</b> se registran.</div>`;
  if (c.entregaCarga) aviso = `<div class="msg info">Lo que entregues sale de P. terminado y queda <b>pendiente de confirmar</b> por Carga. Carga solo podrá cargar al camión lo que confirme.</div>`;
  if (c.etapa === 'DEVOLUCION') aviso = `<div class="msg info">Solo producto <b>LLENO</b> que regresa sin vender. Los envases vacíos de CAMBIO <b>no</b> entran al stock.</div>`;
  if (c.etapa === 'RETORNO_ENVASE') aviso = `<div class="msg info">Solo envases <b>PRESTADOS</b> que el asesor recuperó de los clientes (los que marcó como “devolvió” en la app de pedidos). Entran al stock de <b>envases vacíos</b> para luego ir a producción. Los envases de CAMBIO <b>no</b> se registran.</div>`;
  if (c.etapa === 'PRODUCCION' && c.area === 'ENVASES') aviso = `<div class="msg info">Envases vacíos (devueltos de préstamos) que pasan a producción para llenarse.</div>`;
  if (c.envio) aviso = `<div class="msg info">Lo que envíes sale de la bodega de insumos y queda <b>pendiente de confirmar</b> por Producción. Si algo llega dañado, Producción lo devuelve y tú confirmas que lo recibiste.</div>`;
  else if (c.etapa === 'PRODUCCION' && c.area === 'INSUMOS' && requiereAvisoRecepcion()) aviso = `<div class="msg warn">Estás sacando insumos de la bodega de <b>Recepción</b>. Al guardar, Recepción recibirá un aviso para confirmar la salida.</div>`;
  if (c.etapa === 'DANO' && c.area === 'LINEA') aviso = `<div class="msg info">Rotos o dañados de la <b>producción del día</b>. Se descuentan de la <b>materia prima en producción</b>, no de la bodega de insumos.</div>`;
  if (c.etapa === 'TERMINADO') aviso = `<div class="msg info">Estos son los mismos productos de la app del asesor. Esta entrada también suma al Inventario del dashboard.</div>`;
  if (avisoProd) aviso = avisoProd;
  if (c.etapa === 'AJUSTE' && c.area === 'LINEA') aviso = `<div class="msg warn">Escribe lo que contaste físicamente de materia prima que está en la línea de producción (sin usar). Lo que dejes vacío no se toca.</div>`;
  else if (c.etapa === 'AJUSTE') aviso = `<div class="msg warn">Escribe solo lo que contaste. Lo que dejes vacío no se toca. ${c.area === 'TERMINADO' ? 'La diferencia también se registra en el Inventario del dashboard.' : ''}</div>`;
  const seg = c.seg ? `<div class="seg" style="margin-bottom:12px">${c.seg.ops.map(([v, l]) => `<button class="${S.modo[c.seg.modo] === v ? 'on' : ''}" onclick="setModo('${c.seg.modo}','${v}')">${esc(l)}</button>`).join('')}</div>` : '';
  if (c.recibirPT) return renderTerminado(seg); /* [P.T.→CARGA] modo: recibir de Producción */
  const resumenCarga = (tab === 'CARGA') ? htmlResumenCargas() : '';
  let lista;
  if (!items.length) {
    lista = `<div class="empty">${c.area === 'INSUMOS' ? 'No hay insumos en el catálogo.' + (S.esAdmin ? ' Cárgalos en ⚙ Admin → Catálogo.' : ' Pide al administrador que cargue el catálogo.') : 'No hay productos activos en el catálogo de la app de pedidos.'}</div>`;
  } else {
    let grupos = (c.area === 'INSUMOS' || c.area === 'LINEA') ? CATEGORIAS.map(cat => [cat, items.filter(i => i.categoria === cat)]).filter(g => g[1].length) : [['PRODUCTOS', items]];
    lista = `<input class="in picker-search" ${c.factura ? 'style="position:sticky;top:0;z-index:5;border:2px solid var(--navy)"' : ''} placeholder="${c.factura ? '🔍 Buscar producto…' : 'Buscar…'}" value="${esc(f.q)}" oninput="filtrar('${c.key}',this.value)">` +
      grupos.map(([cat, arr]) => `<div class="cat" data-cat><div class="cat-title"><span>${esc((tab === 'RECEPCION' || tab === 'PRODUCCION' || tab === 'DANO') && CATEGORIAS.includes(cat) ? cat + ' POR UNIDADES' : cat)}</span><span>${arr.length}</span></div>
        ${arr.map(it => {
          const v = f.qty[it.id];
          const visible = !f.q || it.nombre.includes(f.q.toUpperCase());
          const low = (it.minimo > 0 && it.stock <= it.minimo) || it.stock < 0;
          const dis = c.produce && !recetaDe(it.nombre).length ? 'disabled' : ''; /* [PRODUCCIÓN→PT] sin receta no se puede producir */
          return `<div class="item" data-id="${esc(it.id)}" data-nm="${esc(it.nombre)}" ${visible ? '' : 'style="display:none"'}>
            <div class="nm">${esc(it.nombre)}<small class="${low ? 'low' : ''}">${etiquetaStock(c, it, st)}</small></div>
            <div class="qty">
              ${c.conteo ? '' : `<button type="button" ${dis} onclick="paso('${c.key}',this,-1)">−</button>`}
              <input type="number" inputmode="numeric" min="0" step="1" value="${v ?? ''}" placeholder="${c.conteo ? 'conteo' : '0'}" ${dis}
                class="${(v !== undefined && (c.conteo || v > 0)) ? 'has' : ''} ${c.limitar && v > it.stock ? 'over' : ''}"
                oninput="setQty('${c.key}',this)">
              ${c.conteo ? '' : `<button type="button" ${dis} onclick="paso('${c.key}',this,1)">+</button>`}
            </div>${c.precio ? htmlPrecioItem(c, f, it) : ''}</div>`;
        }).join('')}</div>`).join('');
  }
  const soloLect = S.soloLectura || (c.etapa !== 'DANO' && c.etapa !== 'AJUSTE' && !puede(c.envio ? 'RECEPCION' : (c.entregaCarga || c.produceT) ? 'TERMINADO' : c.produce ? 'PRODUCCION' : c.etapa === 'DEVOLUCION' || c.etapa === 'RETORNO_ENVASE' ? 'CARGA' : c.etapa));
  const pendEnt = (tab === 'RECEPCION' || tab === 'PRODUCCION') ? htmlPendientesEntrega(tab) + (c.produce ? htmlEnviosPTProduccion() : '') : ((tab === 'CARGA' || (tab === 'TERMINADO' && c.entregaCarga)) ? htmlPendientesCarga(tab) : (c.produceT ? htmlProdListaHoy() : ''));
  return `${pendEnt}
  <div class="card">
    <div class="step-head"><div class="step-num" style="background:var(--${e.c}bg);color:var(--${e.c})">${esc(e.n)}</div>
      <div><h2>${esc(e.titulo)}</h2><p>${esc(e.desc)}</p></div></div>
    ${seg}${aviso}
    <div class="grid2">${c.campos.map(k => campoHTML(c, f, k)).join('')}</div>
  </div>
  <div class="card">${lista}
    ${items.length && !soloLect ? `<div class="sticky-save"><div class="sum" id="resumenForm"></div>
      <button class="btn btn-out btn-sm" onclick="limpiarForm('${c.key}')">Limpiar</button>
      <button class="btn btn-main" id="btnRevisar" onclick="revisar('${tab}')">Revisar y guardar</button></div>` : ''}
  </div>
  ${c.produce ? '<div class="card" id="consumoProd"></div>' : ''}
  ${resumenCarga}`;
}
/* [PRECIO] Recepción: precio unitario y total por producto, para cuadrar la factura del proveedor */
function htmlPrecioItem(c, f, it) {
  const p = f.precio[it.id], q = f.qty[it.id] || 0;
  return `<div class="pr"><label>P. unit. $</label>
    <input type="number" inputmode="decimal" min="0" step="any" value="${p ?? ''}" placeholder="0.00" class="${p > 0 ? 'has' : ''}" oninput="setPrecio('${c.key}',this)"></div>`;
}
/* [IVA] Subtotal (cantidad × precio), valor del IVA y total con IVA */
function subtotalLinea(f, id) { return r2((f.qty[id] || 0) * (f.precio[id] || 0)); }
function ivaLinea(f, id) { return r2(subtotalLinea(f, id) * (((f.iva || {})[id] || 0) / 100)); }
function ivaTxt(i) { return i.iva > 0 ? ' + IVA ' + num(i.ivaPct) + '% (' + money(i.iva) + ')' : ''; } /* [IVA] texto para historial/comprobantes */
function totalLinea(f, id) { return r2(subtotalLinea(f, id) + ivaLinea(f, id)); }
function pintarTotalItem(key, row) {
  if (!row) return; const t = row.querySelector('.pr-tot b'); if (!t) return;
  t.textContent = money(totalLinea(estadoForm(key), row.dataset.id));
}
function setPrecio(key, inp) {
  const row = inp.closest('.item'), id = row.dataset.id, f = estadoForm(key);
  const n = Number(String(inp.value).replace(',', '.'));
  if (inp.value === '' || !(n > 0)) delete f.precio[id]; else f.precio[id] = Math.round(n * 10000) / 10000;
  inp.classList.toggle('has', f.precio[id] > 0);
  pintarTotalItem(key, row); pintarResumen();
}
/* [IVA] Porcentaje de IVA por producto (ej. 15) */
function setIva(key, inp) {
  const row = inp.closest('.item'), id = row.dataset.id, f = estadoForm(key);
  const n = Number(String(inp.value).replace(',', '.'));
  if (inp.value === '' || !(n > 0)) delete f.iva[id]; else f.iva[id] = Math.min(100, Math.round(n * 100) / 100);
  inp.classList.toggle('has', f.iva[id] > 0);
  pintarTotalItem(key, row); pintarResumen();
}
function htmlResumenCargas() {
  const f = hoy(), por = {};
  S.movs.filter(m => !m.anulado && m.fecha === f && (m.etapa === 'CARGA' || m.etapa === 'DEVOLUCION')).forEach(m => {
    const r = por[m.ruta] = por[m.ruta] || {};
    (m.items || []).forEach(it => { r[it.nombre] = (r[it.nombre] || 0) + (m.etapa === 'CARGA' ? 1 : -1) * (Number(it.cantidad) || 0); });
  });
  const rutas = Object.keys(por).sort();
  return `<div class="card"><h2>Cargado hoy por asesor (neto)</h2><p class="hint">Carga menos devolución, ${fmtFecha(f)}.</p>
    ${rutas.length ? rutas.map(r => `<div class="mov"><b>${esc(r)}</b><div class="mov-items" style="margin-top:6px">
      ${Object.entries(por[r]).filter(([, q]) => q !== 0).map(([n, q]) => `<span class="chip">${esc(n)}: ${num(q)}</span>`).join('') || '<span class="chip">Sin saldo</span>'}</div></div>`).join('')
      : '<div class="empty">Sin cargas hoy.</div>'}</div>`;
}
function pintarResumen() {
  const el = $('#resumenForm'); if (!el) return;
  const c = cfgDe(S.tab), f = estadoForm(c.key);
  const vals = Object.values(f.qty).filter(v => v !== undefined && (c.conteo || v > 0));
  el.innerHTML = c.conteo ? `<b>${vals.length}</b> ítem(s) contados` : `<b>${num(vals.reduce((a, b) => a + b, 0))}</b> unidades · ${vals.length} ítem(s)`;
  const b = $('#btnRevisar'); if (b) b.disabled = vals.length === 0;
  const cp = $('#consumoProd'); if (cp && c.produce) cp.innerHTML = htmlConsumo(consumoDe(f.qty), calcularStock(), true, f.qty); /* [PRODUCCIÓN→PT] */
}

/* Handlers del formulario (globales, usados desde el HTML) */
function setCampo(key, campo, v) { estadoForm(key).campos[campo] = v; }

/* [PROVEEDORES] Lista = fijos + creados (Firestore) + usados antes en Recepción; sin los desactivados en Admin */
function listaProveedores() {
  const inactivos = new Set(S.proveedoresDB.filter(p => p.activo === false).map(p => upper(p.nombre)));
  const todos = [...PROVEEDORES_BASE,
    ...S.proveedoresDB.filter(p => p.activo !== false).map(p => upper(p.nombre)),
    ...S.movs.filter(m => m.etapa === 'RECEPCION' && m.proveedor).map(m => upper(m.proveedor))];
  return [...new Set(todos)].filter(n => n && (PROVEEDORES_BASE.includes(n) || !inactivos.has(n)))
    .sort((a, b) => a.localeCompare(b, 'es'));
}
/* Guarda el proveedor en Firestore sin esperar al servidor (funciona también sin internet). */
function guardarProveedorDB(nombre) {
  const id = slug(nombre);
  db.collection('bodProveedores').doc(id).set({ nombre, activo: true, creadoPor: S.user.uid, creadoPorNombre: S.nombre, creadoEn: TS() }, { merge: true })
    .catch(e => {
      console.error('bodProveedores', e);
      toast(e.code === 'permission-denied' ? 'El proveedor se usará en este registro, pero falta la regla de bodProveedores en Firebase.' : 'No se pudo guardar el proveedor en la lista.', 5000);
    });
}
/* [PROVEEDORES] Buscador de proveedor en Recepción (se filtra al escribir; sin acentos ni mayúsculas) */
function provNorm(s) { return String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toUpperCase().trim(); }
function provCoincidencias(q) { const nq = provNorm(q); return listaProveedores().filter(n => !nq || provNorm(n).includes(nq)); }
function provPintarLista(key, q) {
  const box = document.getElementById('provLista'); if (!box) return;
  const res = provCoincidencias(q);
  box.innerHTML = res.map(n => `<div class="provop" data-n="${esc(n)}" onmousedown="event.preventDefault();provElegir('${key}',this.dataset.n)">${esc(n)}</div>`).join('')
    + (res.length ? '' : '<div class="provop provnada">Sin resultados</div>')
    + `<div class="provop provnew" onmousedown="event.preventDefault();provCrearOtro('${key}')">➕ CREAR OTRO…</div>`;
  box.style.display = 'block';
}
function provAbrir(key, inp) { inp.select(); provPintarLista(key, ''); }
function provFiltrar(key, q) {
  const f = estadoForm(key); f.campos.proveedor = ''; f.provQ = q; /* mientras escribe no hay proveedor elegido */
  provPintarLista(key, q);
}
function provElegir(key, nombre) {
  const f = estadoForm(key); f.campos.proveedor = nombre; f.provQ = ''; f.provNuevo = false;
  const i = document.getElementById('provIn'); if (i) { i.value = nombre; i.blur(); }
  const b = document.getElementById('provLista'); if (b) b.style.display = 'none';
}
function provCerrar(key) {
  setTimeout(() => {
    const i = document.getElementById('provIn'), b = document.getElementById('provLista'); if (!i) return;
    const f = estadoForm(key);
    if (!f.campos.proveedor) { /* si lo escrito coincide exacto con un proveedor, lo toma; si no, deja el campo vacío */
      const n = provNorm(i.value), ex = n && listaProveedores().find(p => provNorm(p) === n);
      if (ex) f.campos.proveedor = ex;
    }
    i.value = f.campos.proveedor || ''; if (f.campos.proveedor) f.provQ = '';
    if (b) b.style.display = 'none';
  }, 150);
}
function provTecla(e, key, inp) {
  if (e.key === 'Escape') { inp.blur(); return; }
  if (e.key !== 'Enter') return;
  e.preventDefault();
  if (!provNorm(inp.value)) return;
  const res = provCoincidencias(inp.value);
  if (res.length) provElegir(key, res[0]); else provCrearOtro(key);
}
function provCrearOtro(key) {
  const f = estadoForm(key);
  f.provTexto = upper(f.provQ || '', 80); f.provNuevo = true; f.campos.proveedor = ''; f.provQ = '';
  renderMain(); setTimeout(() => { const i = document.getElementById('provNuevoIn'); if (i) i.focus(); }, 50);
}
function cancelarProveedorNuevo(key) {
  const f = estadoForm(key); f.provNuevo = false; f.provTexto = ''; f.campos.proveedor = ''; renderMain();
}
function guardarProveedorNuevo(key) {
  const f = estadoForm(key), nombre = upper(f.provTexto, 80);
  if (!nombre || !slug(nombre)) return toast('Escribe el nombre del proveedor.');
  const yaEsta = listaProveedores().includes(nombre);
  if (!yaEsta) guardarProveedorDB(nombre);
  f.provNuevo = false; f.provTexto = ''; f.provQ = ''; f.campos.proveedor = nombre;
  toast(yaEsta ? 'Ese proveedor ya existía: quedó seleccionado.' : 'Proveedor creado y seleccionado.');
  renderMain();
}
function setModo(modo, v) { S.modo[modo] = v; renderMain(); }
function filtrar(key, q) {
  const f = estadoForm(key); f.q = q.trim().toUpperCase();
  document.querySelectorAll('.item').forEach(r => { r.style.display = !f.q || r.dataset.nm.includes(f.q) ? '' : 'none'; });
  document.querySelectorAll('.cat[data-cat]').forEach(g => { g.style.display = !f.q || [...g.querySelectorAll('.item')].some(r => r.style.display !== 'none') ? '' : 'none'; }); /* oculta categorías sin resultados */
}
function setQty(key, inp) {
  const id = inp.closest('.item').dataset.id, raw = inp.value;
  const c = cfgDe(S.tab), f = estadoForm(key);
  if (raw === '' || raw === null) delete f.qty[id];
  else { const n = Math.max(0, Math.floor(Number(raw) || 0)); if (!c.conteo && n === 0) delete f.qty[id]; else f.qty[id] = n; }
  const it = itemsDeArea(c.area, calcularStock()).find(i => i.id === id);
  if (it) marcarInput(c, it, inp, f.qty[id]);
  if (c.precio) pintarTotalItem(key, inp.closest('.item')); /* [PRECIO] */
  pintarResumen();
}
function paso(key, btn, d) {
  const inp = btn.closest('.item').querySelector('input'), id = btn.closest('.item').dataset.id;
  const n = Math.max(0, (estadoForm(key).qty[id] || 0) + d);
  inp.value = n || '';
  setQty(key, inp);
}
function limpiarForm(key) {
  if (!confirm('¿Borrar todas las cantidades de este formulario?')) return;
  const f = estadoForm(key); f.qty = {}; f.precio = {}; f.iva = {}; f.campos.nota = ''; renderMain();
}

/* ── Revisar → confirmar → guardar ─────────────────────────────────── */
function revisar(tab) {
  const c = cfgDe(tab), f = estadoForm(c.key), st = calcularStock(), e = ETAPAS[c.etapa];
  const items = itemsDeArea(c.area, st);
  const elegidos = items.filter(it => f.qty[it.id] !== undefined && (c.conteo || f.qty[it.id] > 0));
  const errores = [];
  if (!elegidos.length) errores.push('No hay cantidades.');
  if (!f.campos.fecha) errores.push('Falta la fecha.');
  if (f.campos.fecha > hoy()) errores.push('La fecha no puede ser futura.');
  if (c.campos.includes('proveedor') && !upper(f.campos.proveedor)) errores.push('Selecciona el proveedor.');
  /* [OBLIGATORIO] Recepción debe escribir la guía / factura N° */
  if (c.campos.includes('proveedor') && c.campos.includes('documento') && !upper(f.campos.documento)) errores.push('OBLIGATORIO: escribe la guía o el número de factura del proveedor.');
  /* [DUPLICADOS] La misma guía / factura N° del mismo proveedor no se puede registrar dos veces (se ignoran las anuladas) */
  if (c.campos.includes('proveedor') && c.campos.includes('documento') && upper(f.campos.documento)) {
    const normDoc = x => upper(x).replace(/[^A-Z0-9]/g, ''), dn = normDoc(f.campos.documento), pv = upper(f.campos.proveedor);
    const rep = S.movs.find(m => !m.anulado && m.etapa === 'RECEPCION' && m.documento && normDoc(m.documento) === dn && upper(m.proveedor) === pv);
    if (rep) errores.push(`La guía / factura N° ${upper(f.campos.documento)} ya está ingresada (proveedor ${pv}, fecha ${fmtFecha(rep.fecha)}). No se puede registrar dos veces.`);
  }
  if (c.campos.includes('asesor') && !f.campos.asesor) errores.push('Selecciona el asesor.');
  if (c.campos.includes('autoriza') && !valorAutoriza(f)) errores.push('Falta quién autoriza la salida: elige Recepción, o Administrador / Dueño y escribe su nombre.');
  if (c.campos.includes('motivoSalida') && !valorMotivoSalida(f)) errores.push('Falta el motivo de la salida.');
  if (c.limitar && c.etapa === 'CARGA') { /* [CARGA] debe coincidir con lo que P. terminado entregó y Carga confirmó */
    const fuera = elegidos.filter(it => f.qty[it.id] > it.stock);
    if (fuera.length) {
      errores.push('⚠ NO COINCIDE con los productos que P. terminado te entregó y tú confirmaste. Detalle:');
      fuera.forEach(it => {
        const pend = entregasCarga().filter(m => m.entregaCarga.estado === 'PENDIENTE').reduce((a, m) => a + (m.items || []).filter(x => x.nombre === it.nombre).reduce((b, x) => b + (Number(x.cantidad) || 0), 0), 0);
        const hay = Math.max(0, Number(it.stock) || 0), pides = Number(f.qty[it.id]) || 0;
        errores.push(`• ${it.nombre}: quieres cargar ${num(pides)} y ${hay <= 0 ? 'NO has recibido ninguno de P. terminado' : 'solo has recibido ' + num(hay)} (faltan ${num(pides - hay)}).${pend ? ` P. terminado entregó ${num(pend)} que aún no confirmas.` : ''}`);
      });
    }
  } else if (c.limitar) elegidos.filter(it => f.qty[it.id] > it.stock).forEach(it =>
    errores.push(`${it.categoria ? it.categoria + ' · ' : ''}${it.nombre}: pides ${num(f.qty[it.id])} pero solo hay ${num(it.stock)}.`));
  /* [PRODUCCIÓN→PT] Receta obligatoria y no consumir más materia prima de la que hay en producción */
  if (c.produce) {
    elegidos.filter(it => !recetaDe(it.nombre).length).forEach(it => errores.push(`${it.nombre}: no tiene insumos de productos. Pide al administrador que los registre en ⚙ Admin → Insumos de productos.`));
    const cons = consumoDe(f.qty);
    Object.entries(cons).forEach(([id, q]) => { const disp = st.lin[id]?.stock || 0, ins = S.insumos.find(x => x.id === id) || { nombre: id };
      if (q > disp) errores.push(`${ins.categoria ? ins.categoria + ' · ' : ''}${ins.nombre}: se necesitan ${num(q)} pero en producción solo hay ${num(disp)}.`); });
  }
  const ajustes = c.conteo ? elegidos.map(it => ({ it, delta: f.qty[it.id] - it.stock })).filter(x => x.delta !== 0) : null;
  if (c.conteo && elegidos.length && !ajustes.length) errores.push('Todo lo contado coincide con el sistema; no hay nada que ajustar.');
  if (errores.length) { openModal(`<h3>Revisa antes de guardar</h3>${errores.map(t => `<div class="msg err">${esc(t)}</div>`).join('')}<div class="actions"><button class="btn btn-main btn-block" onclick="closeModal()">Entendido</button></div>`); return; }

  let avisoDev = '';
  if (c.etapa === 'DEVOLUCION') {
    const neto = {};
    S.movs.filter(m => !m.anulado && m.fecha === f.campos.fecha && m.ruta === f.campos.asesor && (m.etapa === 'CARGA' || m.etapa === 'DEVOLUCION'))
      .forEach(m => (m.items || []).forEach(it => neto[it.nombre] = (neto[it.nombre] || 0) + (m.etapa === 'CARGA' ? 1 : -1) * it.cantidad));
    const raros = elegidos.filter(it => f.qty[it.id] > (neto[it.nombre] || 0));
    if (raros.length) avisoDev = `<div class="msg warn">Ojo: devuelve más de lo que se le cargó ese día en: ${raros.map(it => esc(it.nombre)).join(', ')}. Verifica antes de confirmar.</div>`;
  }
  const filas = c.conteo
    ? ajustes.map(({ it, delta }) => `<tr><td>${esc(it.nombre)}${it.categoria ? `<br><small style="color:var(--muted)">${esc(it.categoria)}</small>` : ''}</td><td class="n">${num(it.stock)}</td><td class="n">${num(f.qty[it.id])}</td><td class="n" style="font-weight:800;color:${delta < 0 ? 'var(--red)' : 'var(--ok)'}">${delta > 0 ? '+' : ''}${num(delta)}</td></tr>`).join('')
    : elegidos.map(it => `<tr><td>${esc(it.nombre)}${it.categoria ? `<br><small style="color:var(--muted)">${esc(it.categoria)}</small>` : ''}</td><td class="n"><b>${num(f.qty[it.id])}</b></td>${c.precio ? `<td class="n">${f.precio[it.id] ? precioTxt(f.precio[it.id]) : '<span style="color:var(--amber)">—</span>'}</td><td class="n">${f.iva[it.id] ? num(f.iva[it.id]) + '%<br><small>' + money(ivaLinea(f, it.id)) + '</small>' : '0%'}</td><td class="n"><b>${money(totalLinea(f, it.id))}</b></td>` : ''}</tr>`).join('');
  const total = elegidos.reduce((a, it) => a + (f.qty[it.id] || 0), 0);
  /* [PRECIO] Total de la factura y aviso de productos sin precio */
  const totalValor = c.precio ? r2(elegidos.reduce((a, it) => a + totalLinea(f, it.id), 0)) : 0;
  const totalSub = c.precio ? r2(elegidos.reduce((a, it) => a + subtotalLinea(f, it.id), 0)) : 0; /* [IVA] */
  const totalIva = c.precio ? r2(elegidos.reduce((a, it) => a + ivaLinea(f, it.id), 0)) : 0; /* [IVA] */
  const sinPrecio = c.precio ? elegidos.filter(it => !f.precio[it.id]) : [];
  if (sinPrecio.length) avisoDev += `<div class="msg warn">Sin precio unitario: ${sinPrecio.map(it => esc(it.nombre)).join(', ')}. Se guardarán con total $0,00.</div>`;
  /* [ENTREGA] Avisos de confirmación entre Recepción y Producción */
  const tituloEnvio = c.envio ? '➜ · Enviar a producción' : '';
  const sacaSolo = !c.envio && c.etapa === 'PRODUCCION' && c.area === 'INSUMOS' && requiereAvisoRecepcion();
  if (sacaSolo) avisoDev += `<div class="msg warn"><b>¿Está seguro que va a sacar estos productos de la bodega de Recepción?</b><br>Recepción recibirá un aviso para confirmar esta salida.</div>`;
  if (c.envio) avisoDev += `<div class="msg info">Producción deberá confirmar producto por producto lo que recibe. Quedará <b>pendiente</b> hasta entonces.</div>`;
  if (c.produce) avisoDev += htmlConsumo(consumoDe(f.qty), st, false, f.qty) + (c.produceT ? `<div class="msg warn"><b>¿Confirmas que esta producción ya está lista?</b><br>Entra directo a la bodega de Producto terminado.</div>` : `<div class="msg info">Quedará <b>pendiente</b> hasta que ${c.aCarga ? 'Carga' : 'Producto terminado'} confirme lo que recibe.</div>`); /* [PRODUCCIÓN→PT] [PROD LISTA→PT] */
  const txtBoton = sacaSolo ? 'Sí, sacar y avisar a Recepción' : c.envio ? 'Enviar a producción' : c.aCarga ? 'Enviar a Carga' : c.produceT ? 'Sí, producción lista' : c.produce ? 'Enviar a P. terminado' : 'Confirmar y guardar';
  openModal(`
    <h3>${tituloEnvio ? tituloEnvio : esc(e.n) + ' · ' + esc(e.titulo)}${c.etapa === 'DANO' || c.etapa === 'AJUSTE' || (c.etapa === 'PRODUCCION' && c.area === 'ENVASES') ? ' — ' + nombreArea(c.area) : ''}</h3>
    <div class="mov-meta">Fecha: <b>${fmtFecha(f.campos.fecha)}</b>
      ${f.campos.asesor ? `<br>Asesor: <b style="font-size:16px">${esc(f.campos.asesor)}</b>` : ''}
      ${c.campos.includes('proveedor') ? `<br>Proveedor: <b>${esc(upper(f.campos.proveedor))}</b>${f.campos.documento ? ' · Doc: <b>' + esc(upper(f.campos.documento)) + '</b>' : ''}` : ''}
      ${c.etapa === 'DANO' ? `<br>Motivo: <b>${esc(f.campos.motivo)}</b>` : ''}
      ${c.campos.includes('autoriza') ? `<br>Autorizó: <b>${esc(valorAutoriza(f))}</b> · Motivo: <b>${esc(valorMotivoSalida(f))}</b>` : ''}
      ${f.campos.nota ? `<br>Obs.: ${esc(upper(f.campos.nota, 300))}` : ''}</div>
    ${avisoDev}
    <div class="tbl-wrap"><table class="tbl"><thead><tr>${c.conteo ? '<th>Ítem</th><th class="n">Sistema</th><th class="n">Conteo</th><th class="n">Ajuste</th>' : '<th>Ítem</th><th class="n">Cantidad</th>' + (c.precio ? '<th class="n">P. unit.</th><th class="n">IVA</th><th class="n">Total</th>' : '')}</tr></thead>
      <tbody>${filas}</tbody>${c.conteo ? '' : `<tfoot><tr><td><b>TOTAL</b></td><td class="n"><b>${num(total)}</b></td>${c.precio ? `<td></td><td class="n"><b>${money(totalIva)}</b></td><td class="n"><b style="font-size:15px">${money(totalValor)}</b></td>` : ''}</tr></tfoot>`}</table></div>
    ${c.factura ? `<div class="msg info">Se guardan solo las cantidades. Oficina (Facturación) confirmará estas cantidades e ingresará los precios, el IVA y el total de la factura.</div>` : ''}
    <div class="actions"><button class="btn btn-out" style="flex:1" onclick="closeModal()">Corregir</button>
      <button class="btn btn-main" style="flex:2" id="btnConfirmar" onclick="confirmarGuardar('${tab}')">${txtBoton}</button></div>`);
}

function confirmarGuardar(tab) {
  const btn = $('#btnConfirmar'); if (btn) { btn.disabled = true; btn.textContent = 'Guardando…'; }
  const c = cfgDe(tab), f = estadoForm(c.key), st = calcularStock();
  const elegidos = itemsDeArea(c.area, st).filter(it => f.qty[it.id] !== undefined && (c.conteo || f.qty[it.id] > 0));
  let items;
  if (c.conteo) {
    items = elegidos.map(it => ({ id: it.id, nombre: it.nombre, ...(it.categoria ? { categoria: it.categoria } : {}), sistema: it.stock, conteo: f.qty[it.id], cantidad: f.qty[it.id] - it.stock }))
      .filter(x => x.cantidad !== 0);
  } else {
    items = elegidos.map(it => ({ id: it.id, nombre: it.nombre, ...(it.categoria ? { categoria: it.categoria } : {}), cantidad: f.qty[it.id],
      ...(c.precio ? { precioUnitario: f.precio[it.id] || 0, ivaPct: f.iva[it.id] || 0, iva: ivaLinea(f, it.id), total: totalLinea(f, it.id) } : {}) })); /* [PRECIO] [IVA] total incluye IVA */
  }
  const doc = {
    etapa: c.etapa, area: c.area, fecha: f.campos.fecha, items,
    totalUnidades: c.conteo ? 0 : items.reduce((a, i) => a + i.cantidad, 0),
    nota: upper(f.campos.nota, 300),
    creadoPor: S.user.uid, creadoPorNombre: S.nombre, creadoPorUsuario: S.perfil.usuario || '',
    creadoEn: TS(), creadoLocal: Date.now(), anulado: false, app: APP_VERSION
  };
  if (c.campos.includes('proveedor')) { doc.proveedor = upper(f.campos.proveedor, 80); doc.documento = upper(f.campos.documento, 40); }
  if (c.factura) doc.factura = { estado: 'PENDIENTE' }; /* [FACTURACIÓN] Oficina confirma cantidades e ingresa precios, IVA y total */
  /* [PRODUCCIÓN→PT] Materia prima consumida (según receta) y envío pendiente de confirmar por P. terminado */
  if (c.produce) {
    doc.consumo = Object.entries(consumoDe(f.qty)).map(([id, q]) => { const i = S.insumos.find(x => x.id === id) || {}; return { id, nombre: i.nombre || id, categoria: i.categoria || '', cantidad: q }; });
    if (c.aCarga) doc.producido = true; /* [PROD→CARGA] producido y enviado directo a Carga */
    else if (c.produceT) doc.produccionLista = true; /* [PROD LISTA→PT] confirmado por P. terminado: entra directo a su bodega */
    else doc.envioPT = { estado: 'PENDIENTE' };
  }
  if (c.entregaCarga) doc.entregaCarga = { estado: 'PENDIENTE' }; /* [P.T.→CARGA] Carga debe confirmar lo que recibe */
  if (c.campos.includes('asesor')) doc.ruta = f.campos.asesor;
  if (c.etapa === 'DANO') doc.motivo = f.campos.motivo || 'OTRO';
  /* [ENTREGA] Recepción envía → Producción confirma; Producción saca sola → Recepción confirma */
  if (c.envio) doc.entrega = { origen: 'RECEPCION', estado: 'PENDIENTE_PRODUCCION' };
  else if (c.etapa === 'PRODUCCION' && c.area === 'INSUMOS' && requiereAvisoRecepcion()) doc.entrega = { origen: 'PRODUCCION', estado: 'PENDIENTE_RECEPCION', autorizadoPor: valorAutoriza(f), motivoSalida: valorMotivoSalida(f), ...(f.campos.directoPT ? { destino: 'TERMINADO' } : {}) };

  const ref = db.collection('bodMovimientos').doc();
  const errGuardar = err => {
    console.error(err);
    alert('❌ El servidor rechazó el registro ' + (ETAPAS[c.etapa].titulo) + ' del ' + fmtFecha(doc.fecha) + '.\n\n' +
      (err.code === 'permission-denied' ? 'Tu usuario no tiene permiso para esta etapa, o faltan publicar las reglas de Firestore.' : err.message));
  };
  if (doc.producido) {
    /* [PROD→CARGA] Registro + entrada al Inventario del dashboard en UNA sola operación (lote atómico):
       si Firestore rechaza el registro, tampoco se graba la entrada al dashboard (no quedan entradas fantasma). */
    const lote = db.batch();
    lote.set(ref, doc);
    agregarMovsPT(lote, ref.id, Object.fromEntries(items.map(i => [i.nombre, i.cantidad])), doc.fecha, false);
    lote.commit().catch(errGuardar);
  } else {
    ref.set(doc).catch(errGuardar);
    sincronizarDashboard(ref.id, doc, false);
  }

  /* Limpia el formulario y muestra comprobante (funciona igual sin internet) */
  S.form[c.key] = { qty: {}, campos: { fecha: f.campos.fecha, motivo: f.campos.motivo, asesor: c.etapa === 'CARGA' || c.etapa === 'DEVOLUCION' ? '' : undefined }, q: '' };
  renderMain();
  const offline = !navigator.onLine;
  openModal(`<h3>✓ Guardado</h3>
    <div class="msg ${offline ? 'warn' : 'ok'}">${offline ? 'Estás sin internet: quedó guardado en este celular y se enviará solo al volver la conexión. No cierres sesión.' : 'Registro enviado.'}</div>
    <div class="mov-meta">${esc(c.envio ? 'Envío a producción' : ETAPAS[c.etapa].titulo)} · ${items.length} ítem(s)${doc.totalUnidades ? ' · ' + num(doc.totalUnidades) + ' unidades' : ''}${doc.valorTotal !== undefined ? ' · Total: <b>' + money(doc.valorTotal) + '</b>' : ''}${doc.ruta ? '<br>Asesor: <b>' + esc(doc.ruta) + '</b>' : ''}</div>
    ${doc.entrega ? `<div class="msg info">${doc.entrega.origen === 'RECEPCION' ? 'Queda pendiente hasta que Producción confirme lo que recibió.' : (doc.entrega.destino === 'TERMINADO' ? 'Recepción recibirá un aviso. Luego confirmas tú lo que retiraste y, al final, entra directo a Producto terminado.' : 'Recepción recibirá un aviso para confirmar esta salida. Luego confirmas tú lo que retiraste.')}</div>` : ''}
    ${doc.envioPT ? `<div class="msg info">Enviado a Producto terminado. Queda pendiente hasta que lo confirme.</div>` : ''}
    ${doc.produccionLista ? `<div class="msg ok">Producción confirmada como lista: ya entró a Producto terminado.</div>` : ''}
    ${doc.producido ? `<div class="msg info">Enviado a Carga. Queda pendiente hasta que Carga lo confirme.</div>` : ''}
    <div class="actions"><button class="btn btn-out" style="flex:1" onclick="elegirImpresion('${ref.id}')">🖨 Imprimir comprobante</button>
      <button class="btn btn-main" style="flex:1" onclick="closeModal()">Listo</button></div>`);
}

/* ── Sincronización con el Inventario del dashboard (inventarioMovimientos) ──
   Se envía en un lote APARTE: si fallara, el registro de bodega no se pierde. */
function sincronizarDashboard(movId, doc, reversa) {
  let tipoBase = null, origen = null, motivo = '';
  if (doc.etapa === 'TERMINADO') { tipoBase = 'entrada'; origen = 'bodega_terminado'; motivo = 'Bodega: ingreso de producto terminado'; }
  else if (doc.etapa === 'DANO' && doc.area === 'TERMINADO') { tipoBase = 'salida'; origen = 'bodega_dano'; motivo = 'Bodega: producto ' + (doc.motivo || 'dañado').toLowerCase(); }
  else if (doc.etapa === 'AJUSTE' && doc.area === 'TERMINADO') { tipoBase = 'ajuste'; origen = 'bodega_ajuste'; motivo = 'Bodega: ajuste por conteo físico'; }
  if (!tipoBase) return;
  const lote = db.batch();
  for (const it of doc.items) {
    let q = Number(it.cantidad) || 0; if (!q) continue;
    let tipo = tipoBase === 'ajuste' ? (q > 0 ? 'entrada' : 'salida') : tipoBase;
    q = Math.abs(q);
    if (reversa) tipo = tipo === 'entrada' ? 'salida' : 'entrada';
    lote.set(db.collection('inventarioMovimientos').doc(), {
      producto: it.nombre, tipo, cantidad: q,
      motivo: reversa ? 'Bodega: anulación — ' + motivo.replace('Bodega: ', '') : motivo,
      fecha: doc.fecha, usuario: S.nombre, origen: reversa ? 'bodega_anulacion' : origen, bodegaMovId: movId,
      creadoPor: S.user.uid, creadoEn: TS()
    });
  }
  lote.commit().catch(err => console.warn('No se pudo sincronizar con el Inventario del dashboard:', err));
}

/* ══════════════════════════ STOCK ══════════════════════════ */
function renderStock() {
  const st = calcularStock(), a = S.modo.stock;
  const seg = `<div class="seg" style="margin-bottom:12px">${[['INSUMOS', 'Insumos'], ['LINEA', 'En producción'], ['TERMINADO', 'P. terminado'], ['CARGA', 'En Carga'], ['ENVASES', 'Envases vacíos']].map(([v, l]) => `<button class="${a === v ? 'on' : ''}" onclick="S.modo.stock='${v}';renderMain()">${l}</button>`).join('')}</div>`;
  let cuerpo;
  if (a === 'INSUMOS') {
    const items = insumosActivos();
    const bajos = items.filter(i => (Number(i.minimo) || 0) > 0 && (st.ins[i.id]?.stock || 0) <= i.minimo).length;
    // Totales (solo suman lo que ya se muestra en cada fila; no cambian ninguna fórmula)
    const sumar = arr => arr.reduce((t, i) => { const s = st.ins[i.id] || { rec: 0, prod: 0, dano: 0, perd: 0, aj: 0, stock: 0 }; t.rec += s.rec; t.prod += s.prod; t.dano += s.dano; t.perd += s.perd || 0; t.aj += s.aj; t.stock += s.stock; return t; }, { rec: 0, prod: 0, dano: 0, perd: 0, aj: 0, stock: 0 });
    const fmtAj = v => v ? (v > 0 ? '+' : '') + num(v) : '0';
    const sumMin = arr => arr.reduce((t, i) => t + (Number(i.minimo) || 0), 0);
    const totCat = CATEGORIAS.map(cat => ({ cat, arr: items.filter(i => i.categoria === cat) })).filter(x => x.arr.length).map(x => ({ cat: x.cat, t: sumar(x.arr) }));
    const totGen = sumar(items);
    const recibidos = items.filter(i => (st.ins[i.id]?.rec || 0) > 0).length;
    cuerpo = `<div class="actions" style="justify-content:flex-end;margin:0 0 10px"><button class="btn btn-out" onclick="imprimirStockPDF()">📄 Imprimir PDF</button></div>
      <div class="kpis"><div class="kpi"><span>Ítems de insumos recibidos</span><b>${num(totGen.rec)}</b></div>
      <div class="kpi" style="border-color:var(--red)"><span>En o bajo mínimo</span><b>${bajos}</b></div>
      <div class="kpi"><span>Stock total de insumos</span><b>${num(totGen.stock)}</b><small>${totCat.map(x => esc(x.cat) + ': ' + num(x.t.stock)).join(' · ')}</small></div></div>` +
      (items.length ? CATEGORIAS.map(cat => {
        const arr = items.filter(i => i.categoria === cat); if (!arr.length) return '';
        return `<div class="card"><h2>${cat} POR UNIDADES</h2><div class="tbl-wrap"><table class="tbl"><thead><tr><th>Ítem</th><th class="n">Recibido</th><th class="n">A prod.</th><th class="n">Dañado</th><th class="n">Pérdida</th><th class="n">Ajuste</th><th class="n">Stock</th><th class="n">Mín.</th></tr></thead><tbody>
          ${arr.map(i => { const s = st.ins[i.id] || { rec: 0, prod: 0, dano: 0, perd: 0, aj: 0, stock: 0 }; const low = (i.minimo > 0 && s.stock <= i.minimo) || s.stock < 0;
            return `<tr class="${low ? 'low' : ''}"><td><b>${esc(i.nombre)}</b></td><td class="n">${num(s.rec)}</td><td class="n">${num(s.prod)}</td><td class="n">${num(s.dano)}</td><td class="n">${num(s.perd || 0)}</td><td class="n">${s.aj ? (s.aj > 0 ? '+' : '') + num(s.aj) : '0'}</td><td class="n" style="font-weight:800;color:${low ? 'var(--red)' : 'var(--text)'}">${num(s.stock)}</td><td class="n">${i.minimo ? num(i.minimo) : '-'}</td></tr>`; }).join('')}
          </tbody>${(() => { const t = sumar(arr); return `<tfoot><tr class="tot"><td>TOTAL ${esc(cat)}</td><td class="n">${num(t.rec)}</td><td class="n">${num(t.prod)}</td><td class="n">${num(t.dano)}</td><td class="n">${num(t.perd)}</td><td class="n">${fmtAj(t.aj)}</td><td class="n">${num(t.stock)}</td><td class="n">${num(sumMin(arr))}</td></tr></tfoot>`; })()}</table></div></div>`;
      }).join('') + `<div class="card"><h2>Total general de insumos</h2><div class="tbl-wrap"><table class="tbl"><thead><tr><th>Categoría</th><th class="n">Recibido</th><th class="n">A prod.</th><th class="n">Dañado</th><th class="n">Pérdida</th><th class="n">Ajuste</th><th class="n">Stock</th><th class="n">Mín.</th></tr></thead><tbody>
          ${totCat.map(x => `<tr><td><b>${esc(x.cat)}</b></td><td class="n">${num(x.t.rec)}</td><td class="n">${num(x.t.prod)}</td><td class="n">${num(x.t.dano)}</td><td class="n">${num(x.t.perd)}</td><td class="n">${fmtAj(x.t.aj)}</td><td class="n" style="font-weight:800">${num(x.t.stock)}</td><td class="n">${num(sumMin(items.filter(i => i.categoria === x.cat)))}</td></tr>`).join('')}
          </tbody><tfoot><tr class="tot"><td>TOTAL GENERAL</td><td class="n">${num(totGen.rec)}</td><td class="n">${num(totGen.prod)}</td><td class="n">${num(totGen.dano)}</td><td class="n">${num(totGen.perd)}</td><td class="n">${fmtAj(totGen.aj)}</td><td class="n">${num(totGen.stock)}</td><td class="n">${num(sumMin(items))}</td></tr></tfoot></table></div></div>` : '<div class="card empty">No hay catálogo de insumos todavía.</div>');
  } else if (a === 'CARGA') { /* [P.T.→CARGA] */
    cuerpo = htmlStockCarga(st);
  } else if (a === 'LINEA') { /* [PRODUCCIÓN→PT] */
    cuerpo = htmlStockLinea(st);
  } else if (a === 'ENVASES') {
    const nombres = [...new Set([...Object.keys(st.env)])].sort();
    const total = nombres.reduce((x, n) => x + (st.env[n]?.stock || 0), 0);
    cuerpo = `<div class="kpis"><div class="kpi" style="border-color:var(--ev)"><span>Envases vacíos en bodega</span><b>${num(total)}</b><small>de préstamos recuperados</small></div></div>
      <div class="card"><h2>Envases vacíos</h2><p class="hint">Envases prestados que los asesores recuperaron de clientes. En bodega = recuperados − a producción − dañados ± ajuste. Los envases de CAMBIO no se cuentan.</p>
      ${nombres.length ? `<div class="tbl-wrap"><table class="tbl"><thead><tr><th>Envase</th><th class="n">Recuperados</th><th class="n">A producción</th><th class="n">Dañados</th><th class="n">Ajuste</th><th class="n">En bodega</th></tr></thead><tbody>
      ${nombres.map(n => { const e = st.env[n];
        return `<tr class="${e.stock < 0 ? 'low' : ''}"><td><b>${esc(n)}</b></td><td class="n">${num(e.ret)}</td><td class="n">${num(e.prod)}</td><td class="n">${num(e.dano)}</td><td class="n">${e.aj ? (e.aj > 0 ? '+' : '') + num(e.aj) : '0'}</td><td class="n" style="font-weight:800">${num(e.stock)}</td></tr>`; }).join('')}
      </tbody></table></div>` : '<div class="empty">Todavía no hay envases recuperados.</div>'}</div>`;
  } else {
    const nombres = [...new Set([...S.productos.map(p => p.nombre), ...Object.keys(st.pt), ...Object.keys(pendientesPT())])].sort();
    const total = nombres.reduce((a, n) => a + (st.pt[n]?.stock || 0), 0);
    cuerpo = `<div class="kpis"><div class="kpi" style="border-color:var(--e3)"><span>Unidades en bodega de terminado</span><b>${num(total)}</b></div></div>
      <div class="card"><h2>Producto terminado</h2><p class="hint">Por confirmar = ya llegó pero falta que P. terminado lo confirme (aún no cuenta). En bodega = terminado (lo que envió Producción) − entregado a Carga − dañado − faltante ± ajuste. Lo que ya está en Carga o en los camiones ya no cuenta aquí.</p>
      <div class="tbl-wrap"><table class="tbl"><thead><tr><th>Producto</th><th class="n">Terminado</th><th class="n">Entregado a Carga</th><th class="n">Dañado</th><th class="n">Faltante</th><th class="n">Ajuste</th><th class="n">En bodega</th><th class="n">Por confirmar</th></tr></thead><tbody>
      ${nombres.map(n => { const pdt = pendientesPT()[n] || 0; const s = st.pt[n] || { term: 0, ent: 0, carga: 0, dev: 0, dano: 0, falt: 0, aj: 0, stock: 0 };
        return `<tr class="${s.stock < 0 ? 'low' : ''}"><td><b>${esc(n)}</b></td><td class="n">${num(s.term)}</td><td class="n">${num(s.ent + s.carga - s.dev)}</td><td class="n">${num(s.dano)}</td><td class="n">${num(s.falt)}</td><td class="n">${s.aj ? (s.aj > 0 ? '+' : '') + num(s.aj) : '0'}</td><td class="n" style="font-weight:800;color:${s.stock < 0 ? 'var(--red)' : 'var(--text)'}">${num(s.stock)}</td><td class="n" style="color:var(--amber);font-weight:800">${pdt ? num(pdt) : '—'}</td></tr>`; }).join('')}
      </tbody></table></div></div>`;
  }
  return `<div class="card"><h2>Stock actual</h2><p class="hint">Se calcula en vivo con todos los movimientos no anulados.</p>${seg}</div>${cuerpo}`;
}

/* ══════════════════════════ HISTORIAL ══════════════════════════ */
function movsFiltrados() {
  const h = S.hist, q = h.q.trim().toUpperCase();
  return S.movs.filter(m => (!h.desde || m.fecha >= h.desde) && (!h.hasta || m.fecha <= h.hasta) && (!h.etapa || m.etapa === h.etapa) &&
    (!q || [m.ruta, m.proveedor, m.creadoPorNombre, m.nota, m.documento, ...(m.items || []).map(i => i.nombre)].join(' ').toUpperCase().includes(q)))
    .sort((a, b) => (b.fecha || '').localeCompare(a.fecha || '') || msDe(b) - msDe(a));
}
function htmlMov(m, sinAcciones) {
  const area = (m.etapa === 'DANO' || m.etapa === 'AJUSTE' || (m.etapa === 'PRODUCCION' && m.area === 'ENVASES')) ? ` <span class="badge" style="background:var(--soft);color:var(--muted)">${nombreArea(m.area)}</span>` : '';
  const meta = [
    m.ruta ? `Asesor: <b>${esc(m.ruta)}</b>` : '',
    m.proveedor ? `Proveedor: <b>${esc(m.proveedor)}</b>${m.documento ? ' · Doc ' + esc(m.documento) : ''}` : '',
    m.valorTotal !== undefined ? `Total factura: <b>${money(m.valorTotal)}</b>` : '', /* [PRECIO] */
    m.entregaCarga?.confirmadoPorNombre ? `Recibió Carga: <b>${esc(m.entregaCarga.confirmadoPorNombre)}</b>${m.entregaCarga.nota ? ' (' + esc(m.entregaCarga.nota) + ')' : ''}` : '',
    m.envioPT?.confirmadoPorNombre ? `Recibió P. terminado: <b>${esc(m.envioPT.confirmadoPorNombre)}</b>${m.envioPT.nota ? ' (' + esc(m.envioPT.nota) + ')' : ''}` : '', /* [PRODUCCIÓN→PT] */
    m.motivo ? `Motivo: <b>${esc(m.motivo)}</b>` : '',
    m.entrega?.autorizadoPor ? `Autorizó: <b>${esc(m.entrega.autorizadoPor)}</b> (${esc(m.entrega.motivoSalida || '')})` : '',
    m.producido ? `<b style="color:var(--ok)">➜ PRODUCIDO, DIRECTO A CARGA</b>` : '', /* [PROD→CARGA] */
    m.produccionLista ? `<b style="color:var(--ok)">✔ PRODUCCIÓN LISTA, ENTRÓ A P. TERMINADO</b>` : '', /* [PROD LISTA→PT] */
    m.entrega?.destino === 'TERMINADO' ? `<b style="color:var(--ok)">➜ DIRECTO A P. TERMINADO</b>${m.entrega.estado === 'CONFIRMADA' ? '' : ' (entra al confirmar Recepción)'}` : '',
    `Por: <b>${esc(m.creadoPorNombre || '-')}</b>`,
    m.nota ? `Obs.: ${esc(m.nota)}` : '',
    m.entrega?.estado === 'CANCELADA' ? `<span style="color:var(--muted)">ENVÍO CANCELADO por ${esc(m.entrega.canceladoPorNombre || '-')}: ${esc(m.entrega.motivoCancelacion || '')} (no cuenta en el stock)</span>` : '',
    m.anulado ? `<span style="color:var(--red)">ANULADO por ${esc(m.anuladoPorNombre || '-')}: ${esc(m.motivoAnulacion || '')}</span>` : ''
  ].filter(Boolean).join(' · ');
  const ptC = m.etapa === 'PRODUCIDO' && m.envioPT && m.envioPT.estado !== 'PENDIENTE' ? m.envioPT : null; /* [PRODUCCIÓN→PT] */
  const ecC = m.etapa === 'ENTREGA_CARGA' && m.entregaCarga && m.entregaCarga.estado !== 'PENDIENTE' ? m.entregaCarga : null; /* [P.T.→CARGA] */
  const chips = m.etapa === 'ENTREGA_CARGA' ? (m.items || []).map(i => `<span class="chip">${esc(i.nombre)}: ${num(i.cantidad)}${ecC && (Number(ecC.recibido?.[i.nombre]) || 0) !== Number(i.cantidad) ? ' → recibió ' + num(ecC.recibido?.[i.nombre] || 0) : ''}</span>`).join('') +
    (m.producido && (m.consumo || []).length ? `<div style="flex-basis:100%;font-size:11px;color:var(--muted);font-weight:700;margin-top:4px">Materia prima consumida:</div>` + m.consumo.map(x => `<span class="chip" style="opacity:.8">${esc((x.categoria || '').slice(0, 3))} · ${esc(x.nombre)}: ${num(x.cantidad)}</span>`).join('') : '') /* [PROD→CARGA] */
    : m.etapa === 'PRODUCIDO' ? (m.items || []).map(i => `<span class="chip">${esc(i.nombre)}: ${num(i.cantidad)}${ptC && (Number(ptC.recibido?.[i.nombre]) || 0) !== Number(i.cantidad) ? ' → recibió ' + num(ptC.recibido?.[i.nombre] || 0) : ''}</span>`).join('') +
    ((m.consumo || []).length ? `<div style="flex-basis:100%;font-size:11px;color:var(--muted);font-weight:700;margin-top:4px">Materia prima consumida:</div>` + m.consumo.map(x => `<span class="chip" style="opacity:.8">${esc((x.categoria || '').slice(0, 3))} · ${esc(x.nombre)}: ${num(x.cantidad)}</span>`).join('') : '')
    : (m.items || []).map(i => `<span class="chip">${i.categoria ? esc(i.categoria.slice(0, 3)) + ' · ' : ''}${esc(i.nombre)}: ${m.etapa === 'AJUSTE' ? (i.cantidad > 0 ? '+' : '') : ''}${num(i.cantidad)}${i.precioUnitario ? ' × ' + precioTxt(i.precioUnitario) + ivaTxt(i) + ' = ' + money(i.total) : ''}</span>`).join('');
  return `<div class="mov ${m.anulado ? 'anulado' : ''}">
    <div class="mov-top">${etapaBadge(m.etapa)}${area}${m.entrega && !m.anulado ? badgeEntrega(m) : ''}${m.envioPT && !m.anulado ? badgePT(m) : ''}${m.entregaCarga && !m.anulado ? badgeCarga(m) : ''}${m._pend ? '<span class="pend">⏳ pendiente de enviar</span>' : ''}
      <span class="when">${fmtFecha(m.fecha)} ${fmtHora(msDe(m))}</span></div>
    <div class="mov-meta">${meta}</div>
    <div class="mov-items">${chips}</div>
    ${sinAcciones ? '' : `<div class="actions" style="margin-top:8px">
      <button class="btn btn-out btn-sm" onclick="elegirImpresion('${m._id}')">🖨 Imprimir</button>
      ${m.entrega && puedeCancelarEnvio(m) ? `<button class="btn btn-out btn-sm" style="color:var(--red)" onclick="pedirCancelarEnvio('${m._id}')">✖ Cancelar envío</button>` : ''}
      ${m.entrega && !m.anulado && accionEntrega(m) ? `<button class="btn btn-main btn-sm" onclick="abrirConfirmarEntrega('${m._id}')">${esc(accionEntrega(m))}</button>` : ''}
      ${puedeConfirmarCarga(m) ? `<button class="btn btn-main btn-sm" onclick="abrirConfirmarCarga('${m._id}')">✔ Confirmar lo recibido</button>` : ''}
      ${puedeConfirmarPT(m) ? `<button class="btn btn-main btn-sm" onclick="abrirConfirmarPT('${m._id}')">✔ Confirmar lo recibido</button>` : ''}
      ${S.esAdmin && !m.anulado ? `<button class="btn btn-out btn-sm" style="color:var(--red)" onclick="pedirAnular('${m._id}')">Anular</button>` : ''}
    </div>`}</div>`;
}
function renderHistorial() {
  const h = S.hist; if (!h.desde) { h.desde = haceDias(7); h.hasta = hoy(); }
  const lista = movsFiltrados(), vis = lista.slice(0, h.limite);
  const etOpts = Object.entries(ETAPAS).filter(([k]) => k !== 'FACTURACION').map(([k, e]) => `<option value="${k}" ${h.etapa === k ? 'selected' : ''}>${e.n} · ${e.titulo}</option>`).join('');
  return `<div class="card"><h2>Historial de movimientos</h2>
    <div class="grid2">
      <div><label class="lbl">Desde</label><input class="in" type="date" value="${h.desde}" onchange="S.hist.desde=this.value;S.hist.limite=40;renderMain()"></div>
      <div><label class="lbl">Hasta</label><input class="in" type="date" value="${h.hasta}" onchange="S.hist.hasta=this.value;S.hist.limite=40;renderMain()"></div>
      <div><label class="lbl">Etapa</label><select class="in" onchange="S.hist.etapa=this.value;renderMain()"><option value="">Todas</option>${etOpts}</select></div>
      <div><label class="lbl">Buscar</label><input class="in" value="${esc(h.q)}" placeholder="Asesor, proveedor, producto…" onchange="S.hist.q=this.value;renderMain()"></div>
    </div>
    <div class="actions"><span class="hint" style="margin:auto 0;flex:1">${lista.length} movimiento(s)</span>
      <button class="btn btn-out btn-sm" onclick="exportarCSV()">⬇ Exportar CSV</button></div>
  </div>
  ${vis.length ? vis.map(m => htmlMov(m)).join('') : '<div class="card empty">Sin movimientos con esos filtros.</div>'}
  ${lista.length > vis.length ? `<button class="btn btn-out btn-block" onclick="S.hist.limite+=40;renderMain()">Mostrar más (${lista.length - vis.length})</button>` : ''}`;
}
function exportarCSV() {
  const filas = [['Fecha', 'Hora', 'Etapa', 'Área', 'Categoría', 'Ítem', 'Cantidad', 'Precio unitario', 'IVA %', 'Valor IVA', 'Total', 'Asesor', 'Proveedor', 'Documento', 'Motivo', 'Registrado por', 'Observación', 'Anulado']];
  movsFiltrados().forEach(m => (m.consumo || []).forEach(i => filas.push([m.fecha, fmtHora(msDe(m)), 'Consumo de producción (insumos de productos)', 'LINEA', i.categoria || '', i.nombre, i.cantidad, '', '', '', '',
    '', '', '', '', m.creadoPorNombre || '', m.nota || '', m.anulado ? 'SI' : '']))); /* [PRODUCCIÓN→PT] */
  movsFiltrados().forEach(m => (m.items || []).forEach(i => filas.push([m.fecha, fmtHora(msDe(m)), ETAPAS[m.etapa]?.titulo || m.etapa, m.area, i.categoria || '', i.nombre, i.cantidad,
    i.precioUnitario !== undefined ? String(i.precioUnitario).replace('.', ',') : '',
    i.ivaPct !== undefined ? String(i.ivaPct).replace('.', ',') : '', i.iva !== undefined ? String(i.iva).replace('.', ',') : '', /* [IVA] */
    i.total !== undefined ? String(i.total).replace('.', ',') : '',
    m.ruta || '', m.proveedor || '', m.documento || '', m.motivo || '', m.creadoPorNombre || '', m.nota || '', m.anulado ? 'SI' : ''])));
  const csv = '﻿' + filas.map(r => r.map(v => `"${String(v ?? '').replace(/"/g, '""')}"`).join(';')).join('\r\n');
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8' }));
  a.download = `bodega_${S.hist.desde}_${S.hist.hasta}.csv`; a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 2000);
}

/* ── Anulación (solo admin) ─────────────────────────────────────────── */
function pedirAnular(id) {
  const m = S.movs.find(x => x._id === id); if (!m) return;
  /* Si se anula una ENTRADA, avisa qué ítems quedarían en negativo */
  let avisoNeg = '';
  const entrada = ['RECEPCION', 'TERMINADO', 'DEVOLUCION', 'RETORNO_ENVASE'].includes(m.etapa) || (m.etapa === 'AJUSTE')
    || (m.etapa === 'PRODUCIDO' && m.envioPT && m.envioPT.estado !== 'PENDIENTE'); /* [PRODUCCIÓN→PT] */
  if (m.etapa === 'ENTREGA_CARGA' && m.entregaCarga && m.entregaCarga.estado !== 'PENDIENTE') { /* [P.T.→CARGA] lo que Carga ya recibió no puede quedar en negativo */
    const st = calcularStock();
    const neg = (m.items || []).filter(i => (st.cg[i.nombre]?.stock || 0) - (Number(m.entregaCarga.recibido?.[i.nombre]) || 0) < 0);
    if (neg.length) avisoNeg = `<div class="msg err">Al anular, Carga quedaría en negativo: ${neg.map(i => esc(i.nombre)).join(', ')} (ese producto ya se cargó a camiones). Revisa antes de continuar.</div>`;
  }
  if (entrada) {
    const st = calcularStock();
    const neg = (m.items || []).filter(i => {
      const q = m.etapa === 'PRODUCIDO' ? Number(m.envioPT.recibido?.[i.nombre]) || 0 : Number(i.cantidad) || 0; if (q <= 0) return false;
      const s = m.area === 'INSUMOS' ? (st.ins[i.id]?.stock || 0) : m.area === 'ENVASES' ? (st.env[i.nombre]?.stock || 0) : m.area === 'LINEA' ? (st.lin[i.id]?.stock || 0) : m.area === 'CARGA' ? (st.cg[i.nombre]?.stock || 0) : (st.pt[i.nombre]?.stock || 0);
      return s - q < 0;
    });
    if (neg.length) avisoNeg = `<div class="msg err">Al anular, quedarían en negativo: ${neg.map(i => esc(i.nombre)).join(', ')} (esa mercadería ya salió). Revisa antes de continuar.</div>`;
  }
  openModal(`<h3>Anular movimiento</h3>${htmlMov(m, true)}${avisoNeg}
    <div class="msg warn">El registro no se borra: queda marcado como ANULADO y deja de contar en el stock.${['TERMINADO', 'DANO', 'AJUSTE'].includes(m.etapa) && m.area === 'TERMINADO' ? ' También se revierte en el Inventario del dashboard.' : ''}${m.etapa === 'PRODUCIDO' ? ' La materia prima consumida vuelve a producción' + (m.envioPT?.estado !== 'PENDIENTE' ? ' y lo recibido sale de P. terminado y del Inventario del dashboard.' : '.') : ''}${m.etapa === 'ENTREGA_CARGA' && m.producido ? ' La materia prima consumida vuelve a producción y lo producido sale del Inventario del dashboard.' : ''}</div>
    <label class="lbl">Motivo de la anulación *</label><input class="in" id="motAnular" style="text-transform:uppercase" placeholder="Ej. cantidad digitada mal">
    <div class="actions"><button class="btn btn-out" style="flex:1" onclick="closeModal()">Cancelar</button>
      <button class="btn btn-red" style="flex:1" onclick="anular('${id}')">Anular</button></div>`);
}
function anular(id) {
  const mot = upper($('#motAnular')?.value, 200); if (!mot) { alert('Escribe el motivo.'); return; }
  const m = S.movs.find(x => x._id === id); if (!m || m.anulado) return closeModal();
  db.collection('bodMovimientos').doc(id).update({ anulado: true, anuladoPor: S.user.uid, anuladoPorNombre: S.nombre, anuladoEn: TS(), motivoAnulacion: mot })
    .catch(e => alert('❌ No se pudo anular: ' + e.message));
  sincronizarDashboard(id, m, true);
  if (m.etapa === 'PRODUCIDO' && m.envioPT && m.envioPT.estado !== 'PENDIENTE') sincronizarPT(id, m.envioPT.recibido, m.envioPT.fechaConfirmacion || m.fecha, true); /* [PRODUCCIÓN→PT] */
  if (m.etapa === 'ENTREGA_CARGA' && m.producido) sincronizarPT(id, Object.fromEntries((m.items || []).map(i => [i.nombre, i.cantidad])), m.fecha, true); /* [PROD→CARGA] */
  closeModal(); toast('Movimiento anulado');
}

/* ── Comprobante térmico 58 mm ──────────────────────────────────────── */
function imprimirMov(id) {
  const m = S.movs.find(x => x._id === id); if (!m) { toast('Espera un momento y vuelve a intentar.'); return; }
  const e = ETAPAS[m.etapa] || {};
  const conPrecio = m.valorTotal !== undefined; /* [PRECIO] */
  const filas = (m.items || []).map(i => `<tr><td>${esc(i.nombre)}${i.categoria ? ' <i>(' + esc(i.categoria) + ')</i>' : ''}</td><td class="r">${m.etapa === 'AJUSTE' && i.cantidad > 0 ? '+' : ''}${num(i.cantidad)}</td></tr>` +
    (conPrecio ? `<tr><td style="font-size:11px">&nbsp;× ${precioTxt(i.precioUnitario)}${ivaTxt(i)}</td><td class="r">${money(i.total)}</td></tr>` : '')).join('');
  const quien = m.creadoPorNombre || '', ase = nombreRuta(m.ruta);
  const firmas = m.etapa === 'CARGA' ? [['ENTREGA BODEGA', quien], ['RECIBE ASESOR', ase]]
    : (m.etapa === 'DEVOLUCION' || m.etapa === 'RETORNO_ENVASE') ? [['ENTREGA ASESOR', ase], ['RECIBE BODEGA', quien]]
    : m.etapa === 'RECEPCION' ? [['ENTREGA PROVEEDOR', m.proveedor || ''], ['RECIBE BODEGA', quien]]
    : m.etapa === 'ENTREGA_CARGA' ? [['ENTREGA P. TERMINADO', quien], ['RECIBE CARGA', m.entregaCarga?.confirmadoPorNombre || '']] /* [P.T.→CARGA] */
    : m.etapa === 'PRODUCIDO' ? [['ENTREGA PRODUCCIÓN', quien], ['RECIBE P. TERMINADO', m.envioPT?.confirmadoPorNombre || '']] /* [PRODUCCIÓN→PT] */
    : [['RESPONSABLE', quien]];
  const consumoTk = (m.consumo || []).length ? `<div><b>MATERIA PRIMA CONSUMIDA</b></div><table>${m.consumo.map(x => `<tr><td>${esc(x.nombre)} <i>(${esc(x.categoria || '')})</i></td><td class="r">${num(x.cantidad)}</td></tr>`).join('')}</table><hr>` : '';
  const html = `<!doctype html><html><head><meta charset="utf-8"><title>Comprobante</title><style>
    @page{size:58mm auto;margin:2mm}*{margin:0;padding:0}body{width:48mm;font:12px/1.35 Arial,sans-serif;color:#000}
    h1{font-size:15px;text-align:center}h2{font-size:12px;text-align:center;margin:2px 0 4px}.c{text-align:center}
    hr{border:0;border-top:1px dashed #000;margin:4px 0}table{width:100%;border-collapse:collapse}td{padding:1px 0;vertical-align:top;font-size:12px}
    .r{text-align:right;font-weight:bold;white-space:nowrap;padding-left:4px}.f{margin-top:26px;border-top:1px solid #000;text-align:center;font-size:10px;padding-top:2px}.f b{display:block;font-size:12px}
    .logo{display:block;width:40mm;max-width:100%;height:auto;margin:0 auto 3px}
    </style></head><body>
    <img class="logo" src="${new URL('logo-luanaqua.png', location.href).href}" alt="AQUA LUAN" onerror="this.outerHTML='<h1>AQUA LUAN</h1>'"><h2>BODEGA · ${esc((e.titulo || m.etapa).toUpperCase())}</h2>
    <div>Fecha: <b>${fmtFecha(m.fecha)}</b> ${fmtHora(msDe(m))}</div><div>N°: ${esc(m._id.slice(0, 8).toUpperCase())}</div>
    ${m.ruta ? `<div>Asesor: <b>${esc(m.ruta)}</b></div>` : ''}${m.proveedor ? `<div>Proveedor: <b>${esc(m.proveedor)}</b></div>` : ''}${m.documento ? `<div>Doc: ${esc(m.documento)}</div>` : ''}
    ${m.motivo ? `<div>Motivo: ${esc(m.motivo)}</div>` : ''}${m.area && (m.etapa === 'DANO' || m.etapa === 'AJUSTE' || m.area === 'ENVASES') ? `<div>Área: ${nombreArea(m.area).toUpperCase()}</div>` : ''}
    <div>Registró: ${esc(m.creadoPorNombre || '')}</div>${m.anulado ? '<div><b>*** ANULADO ***</b></div>' : ''}
    <hr><table>${filas}</table><hr>${m.totalUnidades ? `<table><tr><td><b>TOTAL</b></td><td class="r">${num(m.totalUnidades)}</td></tr>${conPrecio ? `<tr><td><b>TOTAL $</b></td><td class="r">${money(m.valorTotal)}</td></tr>` : ''}</table>` : ''}
    ${consumoTk}${m.nota ? `<div>Obs.: ${esc(m.nota)}</div>` : ''}
    ${firmas.map(([t, n]) => `<div class="f"><b>${esc(n || ' ')}</b>${t}</div>`).join('')}<br><div class="c">.</div>
    <script>window.onload=function(){setTimeout(function(){window.print()},300)}<\/script></body></html>`;
  const w = window.open('', '_blank');
  if (!w) { alert('El navegador bloqueó la ventana de impresión. Permite ventanas emergentes para esta app.'); return; }
  w.document.open(); w.document.write(html); w.document.close();
}

/* ── Selector de impresión: ticket térmico 58 mm o PDF / impresión normal A4 ── */
function elegirImpresion(id) {
  openModal(`<h3>🖨 Imprimir comprobante</h3>
    <div class="actions" style="flex-direction:column;gap:8px">
      <button class="btn btn-main btn-block" onclick="closeModal();imprimirMov('${id}')">🧾 Ticket térmico (58 mm)</button>
      <button class="btn btn-out btn-block" onclick="closeModal();imprimirMovPDF('${id}')">📄 PDF / Impresión normal (A4)</button>
      ${S.movs.find(x => x._id === id)?.entrega ? `<button class="btn btn-out btn-block" onclick="closeModal();imprimirActaEntrega('${id}')">📋 Acta de entrega Recepción ↔ Producción (PDF)</button>` : ''}
      <button class="btn btn-out btn-block" onclick="closeModal()">Cancelar</button></div>`);
}

/* ── Comprobante PDF / impresión normal A4 ──────────────────────────── */
function imprimirMovPDF(id) {
  const m = S.movs.find(x => x._id === id); if (!m) { toast('Espera un momento y vuelve a intentar.'); return; }
  const e = ETAPAS[m.etapa] || {};
  const conPrecio = m.valorTotal !== undefined; /* [PRECIO] */
  const filas = (m.items || []).map((i, k) => `<tr><td class="c">${k + 1}</td><td>${esc(i.nombre)}</td><td>${esc(i.categoria || '')}</td><td class="r">${m.etapa === 'AJUSTE' && i.cantidad > 0 ? '+' : ''}${num(i.cantidad)}</td>${conPrecio ? `<td class="r">${precioTxt(i.precioUnitario)}</td><td class="r">${i.iva > 0 ? num(i.ivaPct) + '% · ' + money(i.iva) : '—'}</td><td class="r">${money(i.total)}</td>` : ''}</tr>`).join('');
  const totalIvaPDF = r2((m.items || []).reduce((a, i) => a + (Number(i.iva) || 0), 0)); /* [IVA] */
  const quien = m.creadoPorNombre || '', ase = nombreRuta(m.ruta);
  const firmas = m.etapa === 'CARGA' ? [['ENTREGA BODEGA', quien], ['RECIBE ASESOR', ase]]
    : (m.etapa === 'DEVOLUCION' || m.etapa === 'RETORNO_ENVASE') ? [['ENTREGA ASESOR', ase], ['RECIBE BODEGA', quien]]
    : m.etapa === 'RECEPCION' ? [['ENTREGA PROVEEDOR', m.proveedor || ''], ['RECIBE BODEGA', quien]]
    : m.etapa === 'PRODUCIDO' ? [['ENTREGA PRODUCCIÓN', quien], ['RECIBE P. TERMINADO', m.envioPT?.confirmadoPorNombre || '']] /* [PRODUCCIÓN→PT] */
    : [['RESPONSABLE', quien]];
  const dato = (l, v) => v ? `<div class="d"><span>${l}</span><b>${v}</b></div>` : '';
  /* [PRODUCCIÓN→PT] Enviado vs recibido por P. terminado, y materia prima consumida */
  const esPT = m.etapa === 'PRODUCIDO', pt = m.envioPT || {}, ptConf = esPT && pt.estado && pt.estado !== 'PENDIENTE';
  const vPT = (mapa, i) => ptConf ? num(Number(mapa?.[i.nombre]) || 0) : '—';
  const tablaPT = esPT ? `<table><thead><tr><th class="c">#</th><th>Producto</th><th class="r">Enviado</th><th class="r">Recibido</th><th class="r">Dañado</th><th class="r">Faltante</th></tr></thead><tbody>
      ${(m.items || []).map((i, k) => `<tr><td class="c">${k + 1}</td><td>${esc(i.nombre)}</td><td class="r">${num(i.cantidad)}</td><td class="r">${vPT(pt.recibido, i)}</td><td class="r">${vPT(pt.danado, i)}</td><td class="r">${vPT(pt.faltante, i)}</td></tr>`).join('')}</tbody>
      <tfoot><tr class="tot"><td></td><td>TOTAL</td><td class="r">${num(m.totalUnidades)}</td><td class="r">${ptConf ? num(pt.totalRecibido) : '—'}</td><td class="r">${ptConf ? num(pt.totalDanado) : '—'}</td><td class="r">${ptConf ? num(pt.totalFaltante) : '—'}</td></tr></tfoot></table>
    ${(m.consumo || []).length ? `<h3 style="font-size:13px;color:#0b4f4a;margin:16px 0 6px">Materia prima consumida (según insumos de productos)</h3><table><thead><tr><th class="c">#</th><th>Insumo</th><th>Categoría</th><th class="r">Cantidad</th></tr></thead><tbody>
      ${m.consumo.map((x, k) => `<tr><td class="c">${k + 1}</td><td>${esc(x.nombre)}</td><td>${esc(x.categoria || '')}</td><td class="r">${num(x.cantidad)}</td></tr>`).join('')}</tbody></table>` : ''}
    ${pt.nota ? `<div class="obs"><b>Obs. P. terminado:</b> ${esc(pt.nota)}</div>` : ''}` : '';
  const html = `<!doctype html><html><head><meta charset="utf-8"><title>Comprobante ${esc(m._id.slice(0, 8).toUpperCase())}</title><style>
    @page{size:A4;margin:15mm}*{margin:0;padding:0;box-sizing:border-box}body{font:13px/1.45 Arial,sans-serif;color:#000}
    .head{display:flex;align-items:center;justify-content:space-between;border-bottom:2px solid #0b4f4a;padding-bottom:10px;margin-bottom:14px}
    .logo{height:60px;width:auto}.tt{text-align:right}.tt h1{font-size:18px;color:#0b4f4a}.tt h2{font-size:14px;font-weight:normal;margin-top:2px}
    .datos{display:grid;grid-template-columns:1fr 1fr;gap:6px 24px;margin-bottom:16px}.d span{display:block;font-size:10px;color:#555;text-transform:uppercase;letter-spacing:.04em}.d b{font-size:13px}
    table{width:100%;border-collapse:collapse}th{background:#0b4f4a;color:#fff;font-size:11px;text-transform:uppercase;text-align:left;padding:6px 8px}
    td{border-bottom:1px solid #ccc;padding:6px 8px;vertical-align:top}.c{text-align:center;width:36px}.r{text-align:right;font-weight:bold;white-space:nowrap;width:110px}th.r{text-align:right}
    .tot td{border-top:2px solid #000;border-bottom:0;font-weight:bold;font-size:14px}.obs{margin-top:12px}.anul{margin:10px 0;padding:6px;border:2px solid #b00;color:#b00;text-align:center;font-weight:bold}
    .firmas{display:flex;gap:40px;margin-top:70px}.f{flex:1;border-top:1px solid #000;text-align:center;font-size:11px;padding-top:4px}.f b{display:block;font-size:13px}
    .pie{margin-top:30px;font-size:10px;color:#777;text-align:center}
    </style></head><body>
    <div class="head"><img class="logo" src="${new URL('logo-luanaqua.png', location.href).href}" alt="AQUA LUAN" onerror="this.outerHTML='<h1>AQUA LUAN</h1>'">
      <div class="tt"><h1>BODEGA · ${esc((e.titulo || m.etapa).toUpperCase())}</h1><h2>Comprobante N° ${esc(m._id.slice(0, 8).toUpperCase())}</h2></div></div>
    ${m.anulado ? '<div class="anul">*** ANULADO ***</div>' : ''}
    <div class="datos">${dato('Fecha', fmtFecha(m.fecha) + ' ' + fmtHora(msDe(m)))}${dato('Registró', esc(m.creadoPorNombre || ''))}
      ${dato('Asesor', m.ruta ? esc(m.ruta) : '')}${dato('Proveedor', m.proveedor ? esc(m.proveedor) : '')}${dato('Documento', m.documento ? esc(m.documento) : '')}
      ${dato('Motivo', m.motivo ? esc(m.motivo) : '')}${dato('Área', m.area && (m.etapa === 'DANO' || m.etapa === 'AJUSTE' || m.area === 'ENVASES') ? nombreArea(m.area).toUpperCase() : '')}
      ${esPT ? dato('Estado', esc((ESTADOS_PT[pt.estado] || { t: pt.estado || '' }).t)) : ''}</div>
    ${esPT ? tablaPT : `<table><thead><tr><th class="c">#</th><th>Ítem</th><th>Categoría</th><th class="r">Cantidad</th>${conPrecio ? '<th class="r">P. unit.</th><th class="r">IVA</th><th class="r">Total</th>' : ''}</tr></thead><tbody>${filas}</tbody>
    ${m.totalUnidades ? `<tfoot><tr class="tot"><td></td><td colspan="2">TOTAL</td><td class="r">${num(m.totalUnidades)}</td>${conPrecio ? `<td></td><td class="r">${money(totalIvaPDF)}</td><td class="r">${money(m.valorTotal)}</td>` : ''}</tr></tfoot>` : ''}</table>`}
    ${m.nota ? `<div class="obs"><b>Obs.:</b> ${esc(m.nota)}</div>` : ''}
    <div class="firmas">${firmas.map(([t, n]) => `<div class="f"><b>${esc(n || ' ')}</b>${t}</div>`).join('')}</div>
    <div class="pie">Aqua Luan · Bodega</div>
    <script>window.onload=function(){setTimeout(function(){window.print()},300)}<\/script></body></html>`;
  const w = window.open('', '_blank');
  if (!w) { alert('El navegador bloqueó la ventana de impresión. Permite ventanas emergentes para esta app.'); return; }
  w.document.open(); w.document.write(html); w.document.close();
}

/* ── Reporte PDF del stock de insumos (A4) ─────────────────────────── */
function imprimirStockPDF() {
  const st = calcularStock(), items = insumosActivos();
  const vacio = { rec: 0, prod: 0, dano: 0, perd: 0, aj: 0, stock: 0 };
  const sumar = arr => arr.reduce((t, i) => { const s = st.ins[i.id] || vacio; t.rec += s.rec; t.prod += s.prod; t.dano += s.dano; t.perd += s.perd || 0; t.aj += s.aj; t.stock += s.stock; return t; }, { rec: 0, prod: 0, dano: 0, perd: 0, aj: 0, stock: 0 });
  const fmtAj = v => v ? (v > 0 ? '+' : '') + num(v) : '0';
  const sumMin = arr => arr.reduce((t, i) => t + (Number(i.minimo) || 0), 0);
  const fila = (n, t, cls, mn) => `<tr class="${cls || ''}"><td>${n}</td><td class="r">${num(t.rec)}</td><td class="r">${num(t.prod)}</td><td class="r">${num(t.dano)}</td><td class="r">${num(t.perd || 0)}</td><td class="r">${fmtAj(t.aj)}</td><td class="r b">${num(t.stock)}</td><td class="r">${mn ? num(mn) : (cls ? '0' : '-')}</td></tr>`;
  const cats = CATEGORIAS.map(cat => ({ cat, arr: items.filter(i => i.categoria === cat) })).filter(x => x.arr.length).map(x => ({ ...x, t: sumar(x.arr) }));
  const totGen = sumar(items), recibidos = items.filter(i => (st.ins[i.id]?.rec || 0) > 0).length;
  const head = '<thead><tr><th>Ítem</th><th class="r">Recibido</th><th class="r">A prod.</th><th class="r">Dañado</th><th class="r">Pérdida</th><th class="r">Ajuste</th><th class="r">Stock</th><th class="r">Mín.</th></tr></thead>';
  const tablas = cats.map(x => `<h3>${esc(x.cat)}</h3><table>${head}<tbody>${x.arr.map(i => fila(esc(i.nombre), st.ins[i.id] || vacio, '', Number(i.minimo) || 0)).join('')}</tbody><tfoot>${fila('TOTAL ' + esc(x.cat), x.t, 'tot', sumMin(x.arr))}</tfoot></table>`).join('');
  const general = `<h3>Total general de insumos</h3><table>${head.replace('Ítem', 'Categoría')}<tbody>${cats.map(x => fila(esc(x.cat), x.t, 'cat', sumMin(x.arr))).join('')}</tbody><tfoot>${fila('TOTAL GENERAL', totGen, 'tot', sumMin(items))}</tfoot></table>`;
  const ahora = new Date().toLocaleString('es-EC', { dateStyle: 'short', timeStyle: 'short' });
  const html = `<!doctype html><html><head><meta charset="utf-8"><title>Stock de insumos</title><style>
    @page{size:A4;margin:15mm}*{margin:0;padding:0;box-sizing:border-box}body{font:12px/1.4 Arial,sans-serif;color:#000}
    .head{display:flex;align-items:center;justify-content:space-between;border-bottom:2px solid #0b4f4a;padding-bottom:10px;margin-bottom:12px}
    .logo{height:60px;width:auto}.tt{text-align:right}.tt h1{font-size:18px;color:#0b4f4a}.tt h2{font-size:12px;font-weight:normal;margin-top:2px}
    .res{display:flex;gap:10px;margin-bottom:6px}.res div{flex:1;border:1px solid #ccc;border-left:4px solid #0b4f4a;padding:6px 8px}.res span{display:block;font-size:9.5px;color:#555;text-transform:uppercase}.res b{font-size:16px}
    h3{font-size:13px;color:#0b4f4a;margin:14px 0 4px}table{width:100%;border-collapse:collapse;page-break-inside:avoid}
    th{background:#0b4f4a;color:#fff;font-size:10px;text-transform:uppercase;text-align:left;padding:5px 7px}th.r{text-align:right}
    td{border-bottom:1px solid #ccc;padding:5px 7px}.r{text-align:right;white-space:nowrap;width:85px}.b{font-weight:bold}
    .tot td{border-top:2px solid #000;border-bottom:0;font-weight:bold;background:#eef5f4}
    .firmas{display:flex;gap:50px;margin-top:70px;page-break-inside:avoid}.f{flex:1;border-top:1px solid #000;text-align:center;font-size:11px;padding-top:4px}.f b{display:block;font-size:13px}
    .pie{margin-top:24px;font-size:10px;color:#777;text-align:center}
    </style></head><body>
    <div class="head"><img class="logo" src="${new URL('logo-luanaqua.png', location.href).href}" alt="AQUA LUAN" onerror="this.outerHTML='<h1>AQUA LUAN</h1>'">
      <div class="tt"><h1>BODEGA · STOCK DE INSUMOS</h1><h2>Fecha: ${esc(ahora)}</h2></div></div>
    <div class="res"><div><span>Ítems de insumos recibidos</span><b>${num(totGen.rec)}</b></div><div><span>Stock total de insumos</span><b>${num(totGen.stock)}</b></div></div>
    ${tablas}${general}
    <div class="firmas"><div class="f"><b>JOHANNA LOPEZ</b>FIRMA</div><div class="f"><b>&nbsp;</b>FIRMA REVISADO AQUA LUAN</div></div>
    <div class="pie">Aqua Luan · Bodega</div>
    <script>window.onload=function(){setTimeout(function(){window.print()},300)}<\/script></body></html>`;
  const w = window.open('', '_blank');
  if (!w) { alert('El navegador bloqueó la ventana de impresión. Permite ventanas emergentes para esta app.'); return; }
  w.document.open(); w.document.write(html); w.document.close();
}

/* [PROD LISTA→PT] Inventario de lo confirmado como producción lista HOY (por producto) */
function htmlProdListaHoy() {
  const hoyS = hoy(), tot = {};
  const regs = S.movs.filter(m => !m.anulado && m.etapa === 'TERMINADO' && m.produccionLista && m.fecha === hoyS);
  for (const m of regs) for (const it of (m.items || [])) tot[it.nombre] = (tot[it.nombre] || 0) + (Number(it.cantidad) || 0);
  const filas = Object.entries(tot).sort((a, b) => a[0].localeCompare(b[0]));
  const total = filas.reduce((a, [, q]) => a + q, 0);
  return `<div class="card"><h2>Producción lista de hoy (${fmtFecha(hoyS)})</h2>
    <p class="hint">Lo que confirmaste hoy como producción lista. Ya está en la bodega de P. terminado.</p>
    ${filas.length ? `<div class="tbl-wrap"><table class="tbl"><thead><tr><th>Producto</th><th class="n">Unidades</th></tr></thead>
      <tbody>${filas.map(([n, q]) => `<tr><td>${esc(n)}</td><td class="n"><b>${num(q)}</b></td></tr>`).join('')}</tbody>
      <tfoot><tr class="tot"><td><b>TOTAL</b></td><td class="n"><b>${num(total)}</b></td></tr></tfoot></table></div>`
      : '<div class="empty">Todavía no has confirmado producción hoy.</div>'}</div>`;
}
/* ══════════════════════════ [PRODUCCIÓN→PT] PRODUCCIÓN → PRODUCTO TERMINADO ══════════════════════════
   Producción registra cuántas unidades terminadas hizo (etapa PRODUCIDO). Con la receta de cada producto
   (bodRecetas) se calcula la materia prima consumida (`consumo`) y se descuenta de la materia prima EN
   PRODUCCIÓN (lo que Producción recibió de bodega). El envío nace `envioPT.estado = 'PENDIENTE'` y no
   suma a la bodega de terminado hasta que P. terminado confirma producto por producto:
     CONFIRMADA      → recibió todo
     CON_DIFERENCIA  → hubo dañado y/o faltante (queda registrado; solo lo recibido entra al stock)
   Al confirmar, lo recibido entra también al Inventario del dashboard (origen bodega_terminado). */
const ESTADOS_PT = {
  PENDIENTE:      { t: '⏳ Pendiente: P. terminado confirma', bg: 'var(--amberbg)', c: 'var(--amber)' },
  CONFIRMADA:     { t: '✓ Recibido completo', bg: 'var(--okbg)', c: 'var(--ok)' },
  CON_DIFERENCIA: { t: '⚠ Recibido con diferencia', bg: 'var(--redbg)', c: 'var(--red)' }
};
let _ptAbierto = null;
function recetaDe(nombre) { return S.recetas[nombre] || []; }
/* [DETALLE] Por cada producto que se envía: cuánto gasta de cada insumo según su receta, y el total por categoría */
function detalleProductos(qty) {
  const filas = Object.entries(qty || {}).filter(([n, q]) => q > 0 && recetaDe(n).length).map(([n, q]) =>
    `<div style="padding:8px 0;border-top:1px solid var(--line)"><b>${esc(n)}</b> × ${num(q)}<div style="margin-top:4px">${recetaDe(n).map(r => { const i = S.insumos.find(x => x.id === r.id) || { nombre: r.id, categoria: '' };
      return `<span class="chip">${esc((i.categoria || '').slice(0, 3))} · ${esc(i.nombre)}: ${num(Math.round(q * (Number(r.cantidad) || 0) * 10000) / 10000)}</span>`; }).join('')}</div></div>`).join('');
  if (!filas) return '';
  const cons = consumoDe(qty), porCat = {};
  for (const [id, c] of Object.entries(cons)) { const i = S.insumos.find(x => x.id === id) || {}; const k = i.categoria || 'OTROS'; porCat[k] = (porCat[k] || 0) + c; }
  return `<div style="margin-top:10px"><div style="font-size:12px;font-weight:800;color:var(--muted)">DETALLE POR PRODUCTO</div>${filas}
    <div class="msg info" style="margin-top:8px">Total por categoría: ${Object.entries(porCat).map(([k, v]) => `<b>${esc(k)}</b> ${num(v)}`).join(' · ')}</div></div>`;
}
function consumoDe(qty) {
  const c = {};
  for (const [prod, q] of Object.entries(qty || {})) {
    if (!(q > 0)) continue;
    for (const r of recetaDe(prod)) c[r.id] = (c[r.id] || 0) + q * (Number(r.cantidad) || 0);
  }
  for (const k in c) c[k] = Math.round(c[k] * 10000) / 10000;
  return c;
}
function htmlConsumo(cons, st, enVivo, qty) {
  const ids = Object.keys(cons);
  const fila = id => { const i = S.insumos.find(x => x.id === id) || { nombre: id, categoria: '' }, disp = st.lin[id]?.stock || 0, queda = Math.round((disp - cons[id]) * 10000) / 10000;
    return `<tr class="${queda < 0 ? 'low' : ''}"><td>${esc(i.nombre)}<br><small style="color:var(--muted)">${esc(i.categoria || '')}</small></td><td class="n">${num(disp)}</td><td class="n"><b>${num(cons[id])}</b></td><td class="n" style="font-weight:800;color:${queda < 0 ? 'var(--red)' : 'var(--ok)'}">${num(queda)}</td></tr>`; };
  const orden = id => { const i = S.insumos.find(x => x.id === id) || {}; return CATEGORIAS.indexOf(i.categoria) * 1000 + (i.orden ?? 999); };
  const tabla = ids.length ? `<div class="tbl-wrap"><table class="tbl"><thead><tr><th>Materia prima</th><th class="n">En producción</th><th class="n">Se consume</th><th class="n">Queda</th></tr></thead>
    <tbody>${ids.sort((a, b) => orden(a) - orden(b)).map(fila).join('')}</tbody>
    <tfoot><tr class="tot"><td><b>TOTAL</b></td><td></td><td class="n"><b>${num(ids.reduce((a, id) => a + cons[id], 0))}</b></td><td></td></tr></tfoot></table></div>
    ${detalleProductos(qty)}` : (enVivo ? htmlLineaResumen(st) : '<div class="empty">Escribe las unidades producidas para ver la materia prima que se consume.</div>'); /* [ALCANZA] */
  const falta = ids.some(id => cons[id] > (st.lin[id]?.stock || 0));
  return `${enVivo ? '<h2>Materia prima que se consume</h2><p class="hint">Calculado con los insumos de cada producto. “En producción” es lo que bodega te envió y aún no se ha usado.</p>' : '<h2 style="margin-top:10px;font-size:14px">Materia prima que se consume</h2>'}
    ${tabla}${falta ? '<div class="msg err">No alcanza la materia prima en producción para lo que escribiste. Revisa las cantidades o pide a Recepción que te envíe más.</div>' : ''}`;
}
/* [ALCANZA] Materia prima que Producción tiene ahora (se ve sin escribir unidades) */
function htmlLineaResumen(st) {
  const arr = insumosActivos().filter(i => (st.lin[i.id]?.stock || 0) !== 0);
  if (!arr.length) return '<div class="empty">No tienes materia prima en producción. Confirma lo que te envió Recepción o pide que te envíen.</div>';
  const orden = i => CATEGORIAS.indexOf(i.categoria) * 1000 + (i.orden ?? 999);
  return `<div class="msg info">Materia prima que tienes <b>ahora</b> en producción. Escribe unidades arriba para ver cuánto se consume.</div>
    <div class="tbl-wrap"><table class="tbl"><thead><tr><th>Materia prima</th><th class="n">En producción</th></tr></thead><tbody>
    ${arr.sort((a, b) => orden(a) - orden(b)).map(i => { const s = st.lin[i.id].stock; return `<tr class="${s < 0 ? 'low' : ''}"><td>${esc(i.nombre)}<br><small style="color:var(--muted)">${esc(i.categoria || '')}</small></td><td class="n"><b>${num(s)}</b></td></tr>`; }).join('')}</tbody></table></div>`;
}
function htmlStockLinea(st) {
  const items = insumosActivos().filter(i => { const s = st.lin[i.id]; return s && (s.rec || s.cons || s.aj || s.dano); });
  const total = items.reduce((a, i) => a + (st.lin[i.id]?.stock || 0), 0);
  const head = '<thead><tr><th>Ítem</th><th class="n">Recibido de bodega</th><th class="n">Consumido</th><th class="n">Dañado</th><th class="n">Ajuste</th><th class="n">En producción</th></tr></thead>';
  return `<div class="kpis"><div class="kpi" style="border-color:var(--e2)"><span>Materia prima en producción</span><b>${num(Math.round(total * 100) / 100)}</b><small>unidades sin usar en la línea</small></div></div>
    <div class="card"><h2>Materia prima en producción</h2><p class="hint">En producción = lo que Producción recibió de bodega − lo consumido según los insumos de productos − dañado (Daños → Prod. Diario) ± ajuste. Se corrige con <b>± Ajuste → En producción</b>.</p>
    ${items.length ? CATEGORIAS.map(cat => { const arr = items.filter(i => i.categoria === cat); if (!arr.length) return '';
      return `<h2 style="font-size:14px;margin:10px 0 6px">${cat} POR UNIDADES</h2><div class="tbl-wrap"><table class="tbl">${head}<tbody>${arr.map(i => { const s = st.lin[i.id];
        return `<tr class="${s.stock < 0 ? 'low' : ''}"><td><b>${esc(i.nombre)}</b></td><td class="n">${num(s.rec)}</td><td class="n">${num(s.cons)}</td><td class="n">${num(s.dano)}</td><td class="n">${s.aj ? (s.aj > 0 ? '+' : '') + num(s.aj) : '0'}</td><td class="n" style="font-weight:800;color:${s.stock < 0 ? 'var(--red)' : 'var(--text)'}">${num(s.stock)}</td></tr>`; }).join('')}</tbody></table></div>`; }).join('')
      : '<div class="empty">Todavía no hay materia prima en producción.</div>'}</div>`;
}
function badgePT(m) { const e = ESTADOS_PT[m.envioPT?.estado]; return e ? ` <span class="badge" style="background:${e.bg};color:${e.c}">${esc(e.t)}</span>` : ''; }
function puedeConfirmarPT(m) { return !S.soloLectura && !m.anulado && m.etapa === 'PRODUCIDO' && m.envioPT?.estado === 'PENDIENTE' && puede('TERMINADO'); }
function enviosPT() { return S.movs.filter(m => m.etapa === 'PRODUCIDO' && !m.anulado && m.envioPT); }
function firmaPT() { return S.movs.filter(m => m.etapa === 'PRODUCIDO').map(m => m._id + (m.envioPT?.estado || '') + (m.anulado ? 'x' : '')).join(','); }
function avisoPTInicio() {
  if (!puede('TERMINADO') || S.soloLectura) return '';
  const n = enviosPT().filter(puedeConfirmarPT).length; if (!n) return '';
  return `<div class="msg warn" style="display:flex;align-items:center;gap:10px;justify-content:space-between">
    <span>🔔 Tienes <b>${n}</b> envío(s) de Producción por confirmar en Producto terminado.</span>
    <button class="btn btn-main btn-sm" onclick="irA('TERMINADO')">Ver</button></div>`;
}
/* En Producción (modo ➜ Enviar a P. terminado): lo que espera confirmación y los últimos envíos */
function htmlEnviosPTProduccion() {
  const todos = enviosPT().sort((a, b) => msDe(b) - msDe(a));
  const pend = todos.filter(m => m.envioPT.estado === 'PENDIENTE'), ult = todos.filter(m => m.envioPT.estado !== 'PENDIENTE').slice(0, 5);
  return `${pend.length ? `<div class="card"><h2>⏳ Esperando confirmación de P. terminado (${pend.length})</h2>${pend.map(m => htmlMov(m)).join('')}</div>` : ''}
    ${ult.length ? `<div class="card"><h2>Últimos envíos confirmados por P. terminado</h2>${ult.map(m => htmlMov(m)).join('')}</div>` : ''}`;
}

/* ══════════════════ P. TERMINADO → CARGA (doble confirmación) ══════════════════
   P. terminado entrega producto a Carga (etapa ENTREGA_CARGA, entregaCarga.estado = 'PENDIENTE'). El producto sale del
   stock de P. terminado al entregar. Carga confirma lo que recibió (recibido / dañado / faltante); solo lo RECIBIDO
   entra al stock de Carga y solo ese stock se puede cargar a los camiones. */
/* Producto que ya llegó a P. terminado pero espera su confirmación (de Producción y directo desde Recepción). No cuenta en el stock hasta confirmar. */
function pendientesPT() {
  const r = {};
  for (const m of S.movs) {
    if (m.anulado) continue;
    const pend = (m.etapa === 'PRODUCIDO' && m.envioPT?.estado === 'PENDIENTE') || (m.entrega?.destino === 'TERMINADO' && m.entrega.estado === 'PENDIENTE_TERMINADO');
    if (pend) for (const it of (m.items || [])) r[it.nombre] = (r[it.nombre] || 0) + (Number(it.cantidad) || 0);
  }
  return r;
}
function entregasCarga() { return S.movs.filter(m => m.etapa === 'ENTREGA_CARGA' && !m.anulado && m.entregaCarga); }
function firmaCargaEnt() { return S.movs.filter(m => m.etapa === 'ENTREGA_CARGA').map(m => m._id + (m.entregaCarga?.estado || '') + (m.anulado ? 'x' : '')).join(','); }
function puedeConfirmarCarga(m) { return !S.soloLectura && !m.anulado && m.etapa === 'ENTREGA_CARGA' && m.entregaCarga?.estado === 'PENDIENTE' && puede('CARGA'); }
function badgeCarga(m) {
  const est = m.entregaCarga?.estado;
  const t = est === 'PENDIENTE' ? ['Pendiente: Carga confirma', 'var(--amberbg)', 'var(--amber)'] : est === 'CON_DIFERENCIA' ? ['Carga recibió con diferencia', 'var(--redbg)', 'var(--red)'] : est === 'CONFIRMADA' ? ['Confirmado por Carga', 'var(--okbg)', 'var(--ok)'] : null;
  return t ? ` <span class="badge" style="background:${t[1]};color:${t[2]}">${esc(t[0])}</span>` : '';
}
function avisoCargaInicio() {
  if (!puede('CARGA') || S.soloLectura) return '';
  const n = entregasCarga().filter(puedeConfirmarCarga).length; if (!n) return '';
  return `<div class="msg warn" style="display:flex;align-items:center;gap:10px;justify-content:space-between">
    <span>🔔 Tienes <b>${n}</b> entrega(s) de P. terminado por confirmar en Carga.</span>
    <button class="btn btn-main btn-sm" onclick="irA('CARGA')">Ver</button></div>`;
}
function htmlPendientesCarga(tab) {
  const todos = entregasCarga().sort((a, b) => msDe(b) - msDe(a));
  const pend = todos.filter(m => m.entregaCarga.estado === 'PENDIENTE').sort((a, b) => msDe(a) - msDe(b));
  const ult = todos.filter(m => m.entregaCarga.estado !== 'PENDIENTE').slice(0, 5);
  if (tab === 'CARGA') return pend.length ? `<div class="card" style="border:2px solid var(--amber)"><h2 style="color:var(--amber)">🔔 Entregas de P. terminado por confirmar (${pend.length})</h2>
      <p class="hint">Cuenta producto por producto y confirma lo que recibiste. Solo lo confirmado se puede cargar al camión.</p>${pend.map(m => htmlMov(m)).join('')}</div>` : '';
  return `${pend.length ? `<div class="card"><h2>⏳ Esperando confirmación de Carga (${pend.length})</h2>${pend.map(m => htmlMov(m)).join('')}</div>` : ''}
    ${ult.length ? `<div class="card"><h2>Últimas entregas confirmadas por Carga</h2>${ult.map(m => htmlMov(m)).join('')}</div>` : ''}`;
}
function htmlStockCarga(st) {
  const nombres = [...new Set([...S.productos.map(p => p.nombre), ...Object.keys(st.cg)])].sort();
  const total = nombres.reduce((a, n) => a + (st.cg[n]?.stock || 0), 0);
  return `<div class="kpis"><div class="kpi" style="border-color:var(--e4)"><span>Unidades en Carga (sin cargar)</span><b>${num(total)}</b></div></div>
    <div class="card"><h2>Producto en Carga</h2><p class="hint">En Carga = lo que Carga recibió de P. terminado (confirmado) − cargado a camiones + devuelto por los asesores.</p>
      <div class="tbl-wrap"><table class="tbl"><thead><tr><th>Producto</th><th class="n">Recibido</th><th class="n">Cargado</th><th class="n">Devuelto</th><th class="n">En Carga</th></tr></thead><tbody>
      ${nombres.map(n => { const s = st.cg[n] || { rec: 0, carga: 0, dev: 0, stock: 0 };
        return `<tr class="${s.stock < 0 ? 'low' : ''}"><td><b>${esc(n)}</b></td><td class="n">${num(s.rec)}</td><td class="n">${num(s.carga)}</td><td class="n">${num(s.dev)}</td><td class="n" style="font-weight:800;color:${s.stock < 0 ? 'var(--red)' : 'var(--text)'}">${num(s.stock)}</td></tr>`; }).join('')}
      </tbody></table></div></div>`;
}
let _cgAbierto = null;
function abrirConfirmarCarga(id) {
  const m = S.movs.find(x => x._id === id); if (!m) return;
  if (!puedeConfirmarCarga(m)) { toast('Esta entrega ya fue confirmada o no te corresponde.'); return; }
  _cgAbierto = id;
  const filas = (m.items || []).map((i, k) => `<tr data-k="${k}"><td>${esc(i.nombre)}</td><td class="n"><b>${num(i.cantidad)}</b></td>
    <td class="n"><input class="in" type="number" inputmode="numeric" min="0" step="1" style="width:70px;padding:6px;text-align:right" data-rec value="${Number(i.cantidad) || 0}" oninput="recalcCarga()"></td>
    <td class="n"><input class="in" type="number" inputmode="numeric" min="0" step="1" style="width:70px;padding:6px;text-align:right" data-dan placeholder="0" oninput="recalcCarga()"></td>
    <td class="n" data-dif>✓</td></tr>`).join('');
  openModal(`<h3>✔ Confirmar lo recibido de P. terminado</h3>
    <div class="mov-meta">Fecha: <b>${fmtFecha(m.fecha)}</b> ${fmtHora(msDe(m))} · N° ${esc(m._id.slice(0, 8).toUpperCase())}<br>Entregó P. terminado: <b>${esc(m.creadoPorNombre || '-')}</b>${m.nota ? '<br>Obs.: ' + esc(m.nota) : ''}</div>
    <div class="msg info">Cuenta cada producto. En <b>Recibido</b> pon lo que llegó en buen estado y en <b>Dañado</b> lo que llegó roto. Solo lo recibido entra a Carga y se puede cargar al camión.</div>
    <div class="tbl-wrap"><table class="tbl" id="tblCG"><thead><tr><th>Producto</th><th class="n">Entregado</th><th class="n">Recibido</th><th class="n">Dañado</th><th class="n">Cuadre</th></tr></thead><tbody>${filas}</tbody></table></div>
    <div id="resCG"></div>
    <label class="lbl">Observación <span id="obsReqCG" class="hint"></span></label><textarea class="in" id="notaCG" style="text-transform:uppercase" placeholder="Ej. 2 BOTELLONES ROTOS"></textarea>
    <div class="actions"><button class="btn btn-out" style="flex:1" onclick="closeModal()">Cancelar</button>
      <button class="btn btn-main" style="flex:2" id="btnCG" onclick="guardarConfirmCarga('${id}')">Aceptar y confirmar</button></div>`);
  recalcCarga();
}
function leerTablaCarga() {
  return [...document.querySelectorAll('#tblCG tbody tr')].map(tr => ({ k: Number(tr.dataset.k), tr,
    rec: Math.max(0, Math.floor(Number(tr.querySelector('[data-rec]').value) || 0)),
    dan: Math.max(0, Math.floor(Number(tr.querySelector('[data-dan]').value) || 0)) }));
}
function recalcCarga() {
  const m = S.movs.find(x => x._id === _cgAbierto); if (!m || !$('#btnCG')) return;
  let falt = 0, dan = 0, exceso = 0;
  leerTablaCarga().forEach(r => {
    const env = Number(m.items[r.k].cantidad) || 0, dif = env - r.rec - r.dan, cel = r.tr.querySelector('[data-dif]');
    dan += r.dan;
    if (dif === 0) cel.innerHTML = '<span style="color:var(--ok);font-weight:800">✓</span>';
    else if (dif > 0) { falt += dif; cel.innerHTML = `<span style="color:var(--red);font-weight:800">faltan ${num(dif)}</span>`; }
    else { exceso += -dif; cel.innerHTML = `<span style="color:var(--red);font-weight:800">sobran ${num(-dif)}</span>`; }
  });
  $('#resCG').innerHTML = exceso ? '<div class="msg err">Recibido + dañado no puede ser mayor a lo entregado. Corrige las cantidades.</div>'
    : (falt || dan) ? `<div class="msg err">NO COINCIDE con lo que entregó P. terminado. ${dan ? `Dañado: <b>${num(dan)}</b>. ` : ''}${falt ? `Faltan: <b>${num(falt)}</b>. ` : ''}Quedará registrado como <b>recibido con diferencia</b> y P. terminado lo verá.</div>`
    : '<div class="msg ok">Todo cuadra con lo entregado.</div>';
  $('#obsReqCG').textContent = (falt || dan) ? '(obligatoria)' : '';
  $('#btnCG').disabled = exceso > 0;
}
function guardarConfirmCarga(id) {
  const m = S.movs.find(x => x._id === id); if (!m || !puedeConfirmarCarga(m)) return closeModal();
  const nota = upper($('#notaCG')?.value, 300), recibido = {}, danado = {}, faltante = {};
  let totRec = 0, totDan = 0, totFalt = 0;
  const detalle = [];
  for (const r of leerTablaCarga()) {
    const it = m.items[r.k], env = Number(it.cantidad) || 0, dif = env - r.rec - r.dan;
    if (dif < 0) return alert(`${it.nombre}: recibido + dañado (${r.rec + r.dan}) es mayor a lo entregado (${env}).`);
    recibido[it.nombre] = r.rec; totRec += r.rec;
    if (r.dan) { danado[it.nombre] = r.dan; totDan += r.dan; }
    if (dif) { faltante[it.nombre] = dif; totFalt += dif; }
    if (dif || r.dan) detalle.push(`• ${it.nombre}: entregó ${env}, recibiste ${r.rec}${r.dan ? ', dañado ' + r.dan : ''}${dif ? ', faltan ' + dif : ''}`);
  }
  if ((totDan || totFalt) && !nota) return alert('Escribe una observación: explica qué llegó dañado o qué faltó.');
  const resumen = `Recibido en buen estado (entra a Carga): ${num(totRec)}` + (totDan ? `\nDañado: ${num(totDan)}` : '') + (totFalt ? `\nFaltante: ${num(totFalt)}` : '') + (detalle.length ? '\n\nNO COINCIDE:\n' + detalle.join('\n') : '');
  if (!confirm('¿Aceptas lo recibido de P. terminado?\n\n' + resumen)) return;
  db.collection('bodMovimientos').doc(id).update({
    'entregaCarga.estado': (totDan || totFalt) ? 'CON_DIFERENCIA' : 'CONFIRMADA',
    'entregaCarga.recibido': recibido, 'entregaCarga.danado': danado, 'entregaCarga.faltante': faltante,
    'entregaCarga.totalRecibido': totRec, 'entregaCarga.totalDanado': totDan, 'entregaCarga.totalFaltante': totFalt,
    'entregaCarga.nota': nota, 'entregaCarga.fechaConfirmacion': hoy(),
    'entregaCarga.confirmadoPor': S.user.uid, 'entregaCarga.confirmadoPorNombre': S.nombre, 'entregaCarga.confirmadoEn': TS(), 'entregaCarga.confirmadoLocal': Date.now()
  }).catch(e => alert('❌ No se guardó la confirmación: ' + (e.code === 'permission-denied'
    ? 'esta entrega ya fue confirmada desde otro celular, o faltan publicar las reglas de Firestore (P. terminado → Carga). Revisa el historial.' : e.message)));
  closeModal();
  openModal(`<h3>✓ Recibido de P. terminado</h3>
    <div class="msg ${totDan || totFalt ? 'warn' : 'ok'}">Entraron <b>${num(totRec)}</b> unidad(es) a Carga y ya puedes cargarlas al camión.${totDan ? ` Dañado: ${num(totDan)}.` : ''}${totFalt ? ` Faltante: ${num(totFalt)}.` : ''}</div>
    <div class="actions"><button class="btn btn-out" style="flex:1" onclick="closeModal();imprimirMovPDF('${id}')">📄 Comprobante PDF</button>
      <button class="btn btn-main" style="flex:1" onclick="closeModal()">Listo</button></div>`);
}

/* Pantalla 3 · P. terminado */
function renderTerminado(seg = '') {
  const e = ETAPAS.TERMINADO, todos = enviosPT();
  const pend = todos.filter(m => m.envioPT.estado === 'PENDIENTE').sort((a, b) => (a.fecha || '').localeCompare(b.fecha || '') || msDe(a) - msDe(b));
  const hechos = todos.filter(m => m.envioPT.estado !== 'PENDIENTE').sort((a, b) => (b.envioPT.confirmadoLocal || 0) - (a.envioPT.confirmadoLocal || 0)).slice(0, 15);
  const dir = S.movs.filter(m => !m.anulado && m.entrega?.destino === 'TERMINADO' && m.entrega.estado === 'PENDIENTE_TERMINADO').sort((a, b) => msDe(a) - msDe(b));
  const dirHtml = dir.length ? `<div class="card" style="border:2px solid var(--amber)"><h2 style="color:var(--amber)">🔔 Retiros directos desde Recepción por confirmar (${dir.length})</h2>
      <p class="hint">Producción los retiró de Recepción para P. terminado. Cuenta y confirma.</p>${dir.map(m => htmlMov(m)).join('')}</div>` : '';
  return `${dirHtml}<div class="card">
    <div class="step-head"><div class="step-num" style="background:var(--${e.c}bg);color:var(--${e.c})">${esc(e.n)}</div>
      <div><h2>${esc(e.titulo)}</h2><p>${esc(e.desc)}</p></div></div>
    ${seg}
    <div class="msg info">El producto terminado entra solo con lo que confirmas de los envíos de Producción. Lo aceptado también suma al Inventario del dashboard.</div></div>
  ${pend.length ? `<div class="card" style="border:2px solid var(--amber)"><h2 style="color:var(--amber)">🔔 Envíos de Producción por confirmar (${pend.length})</h2>
      <p class="hint">Cuenta producto por producto y confirma lo que recibiste en buen estado, lo dañado y lo que faltó.</p>${pend.map(m => htmlMov(m)).join('')}</div>`
    : '<div class="card empty">No hay envíos de Producción pendientes.</div>'}
  <div class="card"><h2>Últimos envíos confirmados</h2>${hechos.length ? hechos.map(m => htmlMov(m)).join('') : '<div class="empty">Todavía no hay envíos confirmados.</div>'}</div>`;
}
function abrirConfirmarPT(id) {
  const m = S.movs.find(x => x._id === id); if (!m) return;
  if (!puedeConfirmarPT(m)) { toast('Este envío ya fue confirmado o no te corresponde.'); return; }
  _ptAbierto = id;
  const filas = (m.items || []).map((i, k) => `<tr data-k="${k}"><td>${esc(i.nombre)}</td><td class="n"><b>${num(i.cantidad)}</b></td>
    <td class="n"><input class="in" type="number" inputmode="numeric" min="0" step="1" style="width:70px;padding:6px;text-align:right" data-rec value="${Number(i.cantidad) || 0}" oninput="recalcPT()"></td>
    <td class="n"><input class="in" type="number" inputmode="numeric" min="0" step="1" style="width:70px;padding:6px;text-align:right" data-dan placeholder="0" oninput="recalcPT()"></td>
    <td class="n" data-dif>✓</td></tr>`).join('');
  openModal(`<h3>✔ Confirmar lo recibido de Producción</h3>
    <div class="mov-meta">Fecha: <b>${fmtFecha(m.fecha)}</b> ${fmtHora(msDe(m))} · N° ${esc(m._id.slice(0, 8).toUpperCase())}<br>Envió Producción: <b>${esc(m.creadoPorNombre || '-')}</b>${m.nota ? '<br>Obs.: ' + esc(m.nota) : ''}</div>
    <div class="msg info">Cuenta cada producto. En <b>Recibido</b> pon lo que llegó en buen estado y en <b>Dañado</b> lo que llegó roto o mal sellado. Solo lo recibido entra a la bodega de terminado.</div>
    <div class="tbl-wrap"><table class="tbl" id="tblPT"><thead><tr><th>Producto</th><th class="n">Enviado</th><th class="n">Recibido</th><th class="n">Dañado</th><th class="n">Cuadre</th></tr></thead><tbody>${filas}</tbody></table></div>
    <div id="resPT"></div>
    <label class="lbl">Observación <span id="obsReqPT" class="hint"></span></label><textarea class="in" id="notaPT" style="text-transform:uppercase" placeholder="Ej. 2 BOTELLONES MAL SELLADOS"></textarea>
    <div class="actions"><button class="btn btn-out" style="flex:1" onclick="closeModal()">Cancelar</button>
      <button class="btn btn-main" style="flex:2" id="btnPT" onclick="guardarConfirmPT('${id}')">Aceptar y confirmar</button></div>`);
  recalcPT();
}
function leerTablaPT() {
  return [...document.querySelectorAll('#tblPT tbody tr')].map(tr => ({ k: Number(tr.dataset.k), tr,
    rec: Math.max(0, Math.floor(Number(tr.querySelector('[data-rec]').value) || 0)),
    dan: Math.max(0, Math.floor(Number(tr.querySelector('[data-dan]').value) || 0)) }));
}
function recalcPT() {
  const m = S.movs.find(x => x._id === _ptAbierto); if (!m || !$('#btnPT')) return;
  let falt = 0, dan = 0, exceso = 0;
  leerTablaPT().forEach(r => {
    const env = Number(m.items[r.k].cantidad) || 0, dif = env - r.rec - r.dan, cel = r.tr.querySelector('[data-dif]');
    dan += r.dan;
    if (dif === 0) cel.innerHTML = '<span style="color:var(--ok);font-weight:800">✓</span>';
    else if (dif > 0) { falt += dif; cel.innerHTML = `<span style="color:var(--red);font-weight:800">faltan ${num(dif)}</span>`; }
    else { exceso += -dif; cel.innerHTML = `<span style="color:var(--red);font-weight:800">sobran ${num(-dif)}</span>`; }
  });
  $('#resPT').innerHTML = exceso ? '<div class="msg err">Recibido + dañado no puede ser mayor a lo enviado. Corrige las cantidades.</div>'
    : (falt || dan) ? `<div class="msg err">${dan ? `Dañado: <b>${num(dan)}</b>. ` : ''}${falt ? `Faltan: <b>${num(falt)}</b>. ` : ''}Quedará registrado como <b>recibido con diferencia</b> y Producción lo verá.</div>`
    : '<div class="msg ok">Todo cuadra con lo enviado.</div>';
  $('#obsReqPT').textContent = (falt || dan) ? '(obligatoria)' : '';
  $('#btnPT').disabled = exceso > 0;
}
function guardarConfirmPT(id) {
  const m = S.movs.find(x => x._id === id); if (!m || !puedeConfirmarPT(m)) return closeModal();
  const nota = upper($('#notaPT')?.value, 300), recibido = {}, danado = {}, faltante = {};
  let totRec = 0, totDan = 0, totFalt = 0;
  for (const r of leerTablaPT()) {
    const it = m.items[r.k], env = Number(it.cantidad) || 0, dif = env - r.rec - r.dan;
    if (dif < 0) return alert(`${it.nombre}: recibido + dañado (${r.rec + r.dan}) es mayor a lo enviado (${env}).`);
    recibido[it.nombre] = r.rec; totRec += r.rec;
    if (r.dan) { danado[it.nombre] = r.dan; totDan += r.dan; }
    if (dif) { faltante[it.nombre] = dif; totFalt += dif; }
  }
  if ((totDan || totFalt) && !nota) return alert('Escribe una observación: explica qué llegó dañado o qué faltó.');
  const resumen = `Recibido en buen estado (entra a la bodega): ${num(totRec)}` + (totDan ? `\nDañado: ${num(totDan)}` : '') + (totFalt ? `\nFaltante: ${num(totFalt)}` : '');
  if (!confirm('¿Aceptas lo recibido de Producción?\n\n' + resumen)) return;
  const fechaConf = hoy();
  /* [PRODUCCIÓN→PT] Confirmación + entrada al Inventario del dashboard en UNA sola operación (lote atómico):
     si Firestore rechaza la confirmación (p. ej. otro celular ya la confirmó), tampoco se graba la entrada al dashboard. */
  const lote = db.batch();
  lote.update(db.collection('bodMovimientos').doc(id), {
    'envioPT.estado': (totDan || totFalt) ? 'CON_DIFERENCIA' : 'CONFIRMADA',
    'envioPT.recibido': recibido, 'envioPT.danado': danado, 'envioPT.faltante': faltante,
    'envioPT.totalRecibido': totRec, 'envioPT.totalDanado': totDan, 'envioPT.totalFaltante': totFalt,
    'envioPT.nota': nota, 'envioPT.fechaConfirmacion': fechaConf,
    'envioPT.confirmadoPor': S.user.uid, 'envioPT.confirmadoPorNombre': S.nombre, 'envioPT.confirmadoEn': TS(), 'envioPT.confirmadoLocal': Date.now()
  });
  agregarMovsPT(lote, id, recibido, fechaConf, false);
  lote.commit().catch(e => alert('❌ No se guardó la confirmación ni la entrada al dashboard: ' + (e.code === 'permission-denied'
    ? 'este envío ya fue confirmado desde otro celular, o faltan publicar las reglas de Firestore para Producción → P. terminado. Revisa el historial.' : e.message)));
  closeModal();
  openModal(`<h3>✓ Recibido de Producción</h3>
    <div class="msg ${totDan || totFalt ? 'warn' : 'ok'}">Entraron <b>${num(totRec)}</b> unidad(es) a la bodega de terminado.${totDan ? ` Dañado: ${num(totDan)}.` : ''}${totFalt ? ` Faltante: ${num(totFalt)}.` : ''}</div>
    <div class="actions"><button class="btn btn-out" style="flex:1" onclick="closeModal();imprimirMovPDF('${id}')">📄 Comprobante PDF</button>
      <button class="btn btn-main" style="flex:1" onclick="closeModal()">Listo</button></div>`);
}
/* Lo aceptado por P. terminado entra al Inventario del dashboard (lote aparte: si falla, la confirmación no se pierde) */
function agregarMovsPT(lote, movId, recibido, fecha, reversa) {
  let n = 0;
  for (const [prod, q0] of Object.entries(recibido || {})) {
    const q = Number(q0) || 0; if (!q) continue; n++;
    lote.set(db.collection('inventarioMovimientos').doc(), {
      producto: prod, tipo: reversa ? 'salida' : 'entrada', cantidad: q,
      motivo: reversa ? 'Bodega: anulación — ingreso de producto terminado (desde producción)' : 'Bodega: ingreso de producto terminado (confirmado desde producción)',
      fecha, usuario: S.nombre, origen: reversa ? 'bodega_anulacion' : 'bodega_terminado', bodegaMovId: movId,
      creadoPor: S.user.uid, creadoEn: TS()
    });
  }
  return n;
}
/* Usado al ANULAR (solo admin): reversa en un lote aparte, igual que el resto de anulaciones */
function sincronizarPT(movId, recibido, fecha, reversa) {
  const lote = db.batch();
  if (agregarMovsPT(lote, movId, recibido, fecha, reversa)) lote.commit().catch(err => console.warn('No se pudo sincronizar con el Inventario del dashboard:', err));
}

/* ── [PRODUCCIÓN→PT] Admin: recetas de producción ── */
function recFilas(nombre) { return S.recEdit[nombre] || recetaDe(nombre).map(r => ({ id: r.id, cantidad: r.cantidad })); }
function recEditar(nombre) { if (!S.recEdit[nombre]) S.recEdit[nombre] = recFilas(nombre).map(r => ({ ...r })); return S.recEdit[nombre]; }
function prodDe(el) { return el.closest('[data-prod]').dataset.prod; }
function setRecRow(el, j, campo, v) { const rows = recEditar(prodDe(el)); if (rows[j]) rows[j][campo] = v; }
function agregarRecRow(el) { recEditar(prodDe(el)).push({ id: '', cantidad: '' }); renderMain(); }
function quitarRecRow(el, j) { recEditar(prodDe(el)).splice(j, 1); renderMain(); }
function descartarReceta(el) { delete S.recEdit[prodDe(el)]; renderMain(); }
function htmlRecetas() {
  const ins = insumosActivos();
  if (!S.productos.length) return '<div class="card empty">No hay productos activos en el catálogo de la app de pedidos.</div>';
  if (!ins.length) return '<div class="card empty">Primero carga el catálogo de insumos.</div>';
  const opts = sel => CATEGORIAS.map(cat => { const arr = ins.filter(i => i.categoria === cat); return arr.length ? `<optgroup label="${cat}">${arr.map(i => `<option value="${esc(i.id)}" ${i.id === sel ? 'selected' : ''}>${esc(cat + ' · ' + i.nombre)}</option>`).join('')}</optgroup>` : ''; }).join('');
  const con = S.productos.filter(p => recetaDe(p.nombre).length).length;
  return `<div class="card"><h2>Insumos de productos</h2>
    <p class="hint">Indica qué materia prima se gasta para hacer <b>1 unidad</b> de cada producto terminado (puede llevar decimales, ej. 0.5). Producción solo puede enviar a P. terminado productos con insumos registrados, y el sistema descuenta sola la materia prima.</p>
    <div class="mov-meta"><b>${con}</b> de ${S.productos.length} producto(s) con insumos registrados.</div></div>` +
  S.productos.map(p => {
    const rows = recFilas(p.nombre), guardada = recetaDe(p.nombre), editando = !!S.recEdit[p.nombre];
    return `<div class="card" data-prod="${esc(p.nombre)}"><div style="display:flex;justify-content:space-between;align-items:center;gap:8px;margin-bottom:8px"><h2>${esc(p.nombre)}</h2>
        ${editando ? '<span class="badge" style="background:var(--amberbg);color:var(--amber)">Sin guardar</span>' : guardada.length ? '<span class="badge" style="background:var(--okbg);color:var(--ok)">✓ Con insumos</span>' : '<span class="badge" style="background:var(--redbg);color:var(--red)">Sin insumos</span>'}</div>
      ${rows.length ? '<div class="rec-row rec-head"><span>Materia prima</span><span>Cant. por unidad</span><span></span></div>' : ''}
      ${rows.map((r, j) => `<div class="rec-row"><select class="in" onchange="setRecRow(this,${j},'id',this.value)"><option value="">— Elige el insumo —</option>${opts(r.id)}</select>
        <input class="in" type="number" inputmode="decimal" min="0" step="any" value="${esc(r.cantidad ?? '')}" placeholder="0" oninput="setRecRow(this,${j},'cantidad',this.value)">
        <button class="btn btn-out btn-sm" style="color:var(--red)" title="Quitar" onclick="quitarRecRow(this,${j})">✖</button></div>`).join('') || '<p class="hint">Todavía no tiene insumos.</p>'}
      <div class="actions"><button class="btn btn-out btn-sm" onclick="agregarRecRow(this)">+ Insumo</button>
        ${editando ? '<button class="btn btn-out btn-sm" onclick="descartarReceta(this)">Descartar cambios</button>' : ''}
        <button class="btn btn-main btn-sm" onclick="guardarReceta(this)">Guardar insumos</button></div></div>`;
  }).join('');
}
function guardarReceta(el) {
  const nombre = prodDe(el), rows = recFilas(nombre), vistos = new Set(), insumos = [];
  for (const r of rows) {
    const q = Number(String(r.cantidad).replace(',', '.'));
    if (!r.id && !(q > 0)) continue; /* fila vacía: se ignora */
    if (!r.id) return alert('Elige el insumo en todas las filas (o quita las filas vacías).');
    if (!(q > 0)) return alert('Escribe una cantidad mayor a 0 en todas las filas.');
    if (vistos.has(r.id)) return alert('Hay un insumo repetido en este producto. Déjalo una sola vez.');
    vistos.add(r.id);
    const i = S.insumos.find(x => x.id === r.id) || {};
    insumos.push({ id: r.id, nombre: i.nombre || r.id, categoria: i.categoria || '', cantidad: Math.round(q * 10000) / 10000 });
  }
  if (!insumos.length && !confirm(`¿Guardar ${nombre} SIN insumos? Producción no podrá enviarlo a P. terminado.`)) return;
  db.collection('bodRecetas').doc(slug(nombre)).set({ producto: nombre, insumos, actualizadoPor: S.user.uid, actualizadoPorNombre: S.nombre, actualizadoEn: TS() })
    .catch(e => alert('❌ No se pudieron guardar los insumos: ' + (e.code === 'permission-denied' ? 'faltan publicar las reglas de Firestore (bodRecetas).' : e.message)));
  delete S.recEdit[nombre]; S.recetas[nombre] = insumos;
  renderMain(); toast('Insumos guardados: ' + nombre);
}

/* ══════════════════════════ [ENTREGA] RECEPCIÓN ↔ PRODUCCIÓN ══════════════════════════
   Se guarda en el MISMO movimiento de "Salida a producción" (bodMovimientos), campo `entrega`:
     origen 'RECEPCION'  → Recepción envía; Producción confirma por producto (recibido / dañado).
                           Lo dañado se devuelve a Recepción, que confirma que lo recibió.
     origen 'PRODUCCION' → Producción saca sola; Recepción confirma la salida (conforme / no conforme).
   Estados: PENDIENTE_PRODUCCION · PENDIENTE_DEVOLUCION · PENDIENTE_RECEPCION · CONFIRMADA · CON_DIFERENCIA · CANCELADA
   Faltantes: Recepción los revisa → `encontrado` (vuelve al stock) o `perdido` (cuenta como dañado/pérdida).
   Cancelación: Recepción puede cancelar su envío mientras Producción no lo confirme (el stock vuelve).
   Los `items` (lo enviado) nunca se modifican. En el stock, lo dañado devuelto pasa de "A prod." a "Dañado". */
const ESTADOS_ENTREGA = {
  PENDIENTE_PRODUCCION: { t: 'Pendiente: Producción confirma', bg: 'var(--amberbg)', c: 'var(--amber)' },
  PENDIENTE_DEVOLUCION: { t: 'Pendiente: Recepción revisa dañados/faltantes', bg: 'var(--amberbg)', c: 'var(--amber)' },
  PENDIENTE_TERMINADO:  { t: 'Pendiente: P. terminado confirma', bg: 'var(--amberbg)', c: 'var(--amber)' },
  PENDIENTE_RECEPCION:  { t: 'Pendiente: Recepción confirma salida', bg: 'var(--amberbg)', c: 'var(--amber)' },
  PENDIENTE_CONF_PRODUCCION: { t: 'Pendiente: Producción confirma lo que retiró', bg: 'var(--amberbg)', c: 'var(--amber)' }, /* [CONFIRMA PRODUCCIÓN] */
  CONFIRMADA:           { t: '✓ Cuadrado', bg: 'var(--okbg)', c: 'var(--ok)' },
  CON_DIFERENCIA:       { t: '⚠ Con diferencia', bg: 'var(--redbg)', c: 'var(--red)' },
  CANCELADA:            { t: '✖ Envío cancelado', bg: 'var(--soft)', c: 'var(--muted)' }
};
/* Quien saca de producción sin ser de Recepción (ni admin) genera aviso a Recepción */
let _entregaAbierta = null;
function requiereAvisoRecepcion() { return !S.esAdmin && !S.roles.includes('RECEPCION'); }
function badgeEntrega(m) {
  const e = ESTADOS_ENTREGA[m.entrega.estado]; if (!e) return '';
  return ` <span class="badge" style="background:${e.bg};color:${e.c}">${esc(e.t)}</span>`;
}
function accionEntrega(m) {
  if (S.soloLectura || m.anulado || !m.entrega) return '';
  const est = m.entrega.estado;
  if (est === 'PENDIENTE_PRODUCCION' && puede('PRODUCCION')) return '✔ Confirmar lo recibido';
  if (est === 'PENDIENTE_RECEPCION' && puede('RECEPCION')) return '✔ Confirmar salida';
  if (est === 'PENDIENTE_CONF_PRODUCCION' && puede('PRODUCCION')) return '✔ Confirmar lo que retiré'; /* [CONFIRMA PRODUCCIÓN] */
  if (est === 'PENDIENTE_TERMINADO' && puede('TERMINADO')) return '✔ Confirmar recibido en P. terminado'; /* [DIRECTO→PT] */
  if (est === 'PENDIENTE_DEVOLUCION' && puede('RECEPCION')) return Number(m.entrega.totalFaltante) > 0 ? '✔ Revisar dañados y faltantes' : '✔ Recibir dañados';
  return '';
}
function entregasAbiertas() {
  return S.movs.filter(m => !m.anulado && m.entrega && String(m.entrega.estado).startsWith('PENDIENTE'))
    .sort((a, b) => (a.fecha || '').localeCompare(b.fecha || '') || msDe(a) - msDe(b));
}
function firmaEntregas(tab) {
  if (tab !== 'RECEPCION' && tab !== 'PRODUCCION') return '';
  return S.movs.filter(m => m.entrega).map(m => m._id + (m.entrega.estado || '') + (m.anulado ? 'x' : '')).join(',');
}
function chipsEntrega(m) {
  return (m.items || []).map(i => `<span class="chip">${i.categoria ? esc(i.categoria.slice(0, 3)) + ' · ' : ''}${esc(i.nombre)}: ${num(i.cantidad)}</span>`).join('');
}
function htmlPendientesEntrega(tab) {
  const abiertas = entregasAbiertas();
  const miTurno = abiertas.filter(m => accionEntrega(m));
  const otraParte = abiertas.filter(m => !accionEntrega(m) &&
    (tab === 'RECEPCION' ? ['PENDIENTE_PRODUCCION', 'PENDIENTE_CONF_PRODUCCION'].includes(m.entrega.estado) : ['PENDIENTE_RECEPCION', 'PENDIENTE_DEVOLUCION'].includes(m.entrega.estado)));
  if (!miTurno.length && !otraParte.length) return '';
  const fila = (m, conBoton) => `<div class="mov">
      <div class="mov-top">${badgeEntrega(m)}<span class="when">${fmtFecha(m.fecha)} ${fmtHora(msDe(m))}</span></div>
      <div class="mov-meta">${m.entrega.origen === 'RECEPCION' ? 'Envió Recepción' : 'Retiró Producción'}: <b>${esc(m.creadoPorNombre || '-')}</b>${m.entrega.autorizadoPor ? ' · Autorizó: <b>' + esc(m.entrega.autorizadoPor) + '</b> (' + esc(m.entrega.motivoSalida || '') + ')' : ''} · ${num(m.totalUnidades)} unidades${m.nota ? ' · Obs.: ' + esc(m.nota) : ''}</div>
      <div class="mov-items">${chipsEntrega(m)}</div>
      ${!conBoton && puedeCancelarEnvio(m) ? `<div class="actions" style="margin-top:8px"><button class="btn btn-out btn-sm" style="color:var(--red)" onclick="pedirCancelarEnvio('${m._id}')">✖ Cancelar envío</button></div>` : ''}
      ${conBoton ? `<div class="actions" style="margin-top:8px"><button class="btn btn-main btn-sm" onclick="abrirConfirmarEntrega('${m._id}')">${esc(accionEntrega(m))}</button>
        <button class="btn btn-out btn-sm" onclick="imprimirActaEntrega('${m._id}')">📋 Acta PDF</button></div>` : ''}</div>`;
  return `${miTurno.length ? `<div class="card" style="border:2px solid var(--amber)"><h2 style="color:var(--amber)">🔔 Te toca confirmar (${miTurno.length})</h2>
      <p class="hint">${tab === 'PRODUCCION' ? 'Insumos que Recepción te envió. Cuenta producto por producto y confirma lo que recibiste y lo que vino dañado. También lo que retiraste y Recepción ya confirmó: confirma que sea lo que sacaste.' : 'Salidas a producción y devoluciones de dañados que debes confirmar.'}</p>
      ${miTurno.map(m => fila(m, true)).join('')}</div>` : ''}
    ${otraParte.length ? `<div class="card"><h2>⏳ Esperando confirmación de ${tab === 'RECEPCION' ? 'Producción' : 'Recepción'} (${otraParte.length})</h2>
      ${otraParte.map(m => fila(m, false)).join('')}</div>` : ''}`;
}
function avisoEntregasInicio() {
  const n = entregasAbiertas().filter(m => accionEntrega(m)).length;
  if (!n) return '';
  const destino = entregasAbiertas().some(m => m.entrega.estado === 'PENDIENTE_TERMINADO' && accionEntrega(m)) ? 'TERMINADO' : puede('PRODUCCION') && entregasAbiertas().some(m => ['PENDIENTE_PRODUCCION', 'PENDIENTE_CONF_PRODUCCION'].includes(m.entrega.estado) && accionEntrega(m)) ? 'PRODUCCION' : 'RECEPCION';
  return `<div class="msg warn" style="display:flex;align-items:center;gap:10px;justify-content:space-between">
    <span>🔔 Tienes <b>${n}</b> entrega(s) por confirmar (Recepción / Producción / P. terminado).</span>
    <button class="btn btn-main btn-sm" onclick="irA('${destino}')">Ver</button></div>`;
}

/* ── Pantallas de confirmación ── */
function abrirConfirmarEntrega(id) {
  const m = S.movs.find(x => x._id === id); if (!m || !m.entrega) return;
  if (!accionEntrega(m)) { toast('Esta entrega ya fue confirmada o no te corresponde.'); return; }
  const est = m.entrega.estado; _entregaAbierta = id;
  const cab = `<div class="mov-meta">Fecha: <b>${fmtFecha(m.fecha)}</b> ${fmtHora(msDe(m))} · N° ${esc(m._id.slice(0, 8).toUpperCase())}<br>
    ${m.entrega.origen === 'RECEPCION' ? 'Envió Recepción' : 'Retiró Producción'}: <b>${esc(m.creadoPorNombre || '-')}</b>${m.entrega.autorizadoPor ? '<br>Autorizó: <b>' + esc(m.entrega.autorizadoPor) + '</b> · Motivo: <b>' + esc(m.entrega.motivoSalida || '') + '</b>' : ''}${m.nota ? '<br>Obs.: ' + esc(m.nota) : ''}</div>`;
  if (est === 'PENDIENTE_PRODUCCION') {
    const filas = (m.items || []).map((i, k) => `<tr data-k="${k}">
      <td>${esc(i.nombre)}${i.categoria ? `<br><small style="color:var(--muted)">${esc(i.categoria)}</small>` : ''}</td>
      <td class="n"><b>${num(i.cantidad)}</b></td>
      <td class="n"><input class="in" type="number" inputmode="numeric" min="0" step="1" style="width:70px;padding:6px;text-align:right" data-rec value="${Number(i.cantidad) || 0}" oninput="recalcEntrega()"></td>
      <td class="n" data-dif>✓</td></tr>`).join('');
    openModal(`<h3>✔ Confirmar lo recibido de Recepción</h3>${cab}
      <div class="msg info">Cuenta cada producto. En <b>Recibido</b> pon lo que llegó en buen estado. Lo que no recibas, Recepción lo revisa en su bodega.</div>
      <div class="tbl-wrap"><table class="tbl" id="tblEntrega"><thead><tr><th>Producto</th><th class="n">Enviado</th><th class="n">Recibido</th><th class="n">Cuadre</th></tr></thead><tbody>${filas}</tbody></table></div>
      <div id="resEntrega"></div>
      <label class="lbl">Observación <span id="obsReq" class="hint"></span></label><textarea class="in" id="notaEntrega" style="text-transform:uppercase" placeholder="Ej. LLEGARON 2 MENOS…"></textarea>
      <div class="actions"><button class="btn btn-out" style="flex:1" onclick="closeModal()">Cancelar</button>
        <button class="btn btn-main" style="flex:2" id="btnEntrega" onclick="guardarConfirmProduccion('${id}')">Confirmar recepción</button></div>`);
    recalcEntrega();
    return;
  }
  if (est === 'PENDIENTE_CONF_PRODUCCION') { /* [CONFIRMA PRODUCCIÓN] Producción confirma lo que retiró de Recepción, ya confirmado por Recepción */
    openModal(`<h3>✔ Confirmar lo que retiré de Recepción</h3>${cab}
      <div class="mov-meta">Recepción ya confirmó esta salida: <b>${esc(m.entrega.recepcionPorNombre || '-')}</b>${m.entrega.notaRecepcion ? '<br>Obs. Recepción: ' + esc(m.entrega.notaRecepcion) : ''}</div>
      <div class="msg info">Verifica que esto sea lo que realmente sacaste de la bodega de Recepción.${m.entrega.destino === 'TERMINADO' ? ' Al confirmar, pasa a P. terminado.' : ''}</div>
      <div class="tbl-wrap"><table class="tbl"><thead><tr><th>Producto</th><th class="n">Retiré</th></tr></thead><tbody>
        ${(m.items || []).map(i => `<tr><td>${esc(i.nombre)}${i.categoria ? `<br><small style="color:var(--muted)">${esc(i.categoria)}</small>` : ''}</td><td class="n"><b>${num(i.cantidad)}</b></td></tr>`).join('')}
      </tbody><tfoot><tr><td><b>TOTAL</b></td><td class="n"><b>${num(m.totalUnidades)}</b></td></tr></tfoot></table></div>
      <label class="lbl">Observación (obligatoria si no está conforme)</label><textarea class="in" id="notaEntrega" style="text-transform:uppercase"></textarea>
      <div class="actions"><button class="btn btn-out" style="flex:1" onclick="closeModal()">Cancelar</button>
        <button class="btn btn-red" style="flex:1" onclick="guardarConfirmProduccionSalida('${id}',false)">⚠ No conforme</button>
        <button class="btn btn-main" style="flex:1" onclick="guardarConfirmProduccionSalida('${id}',true)">✓ Conforme</button></div>`);
    return;
  }
  if (est === 'PENDIENTE_TERMINADO') { /* [DIRECTO→PT] */
    openModal(`<h3>✔ Confirmar recibido en P. terminado</h3>${cab}
      <div class="msg info">Producción retiró esto de Recepción y viene directo a Producto terminado. Cuenta y confirma.</div>
      <div class="tbl-wrap"><table class="tbl"><thead><tr><th>Producto</th><th class="n">Llegó</th></tr></thead><tbody>
        ${(m.items || []).map(i => `<tr><td>${esc(i.nombre)}${i.categoria ? `<br><small style="color:var(--muted)">${esc(i.categoria)}</small>` : ''}</td><td class="n"><b>${num(i.cantidad)}</b></td></tr>`).join('')}
      </tbody><tfoot><tr><td><b>TOTAL</b></td><td class="n"><b>${num(m.totalUnidades)}</b></td></tr></tfoot></table></div>
      <label class="lbl">Observación (obligatoria si no está conforme)</label><textarea class="in" id="notaEntrega" style="text-transform:uppercase"></textarea>
      <div class="actions"><button class="btn btn-out" style="flex:1" onclick="closeModal()">Cancelar</button>
        <button class="btn btn-red" style="flex:1" onclick="guardarConfirmTerminado('${id}',false)">⚠ No conforme</button>
        <button class="btn btn-main" style="flex:1" onclick="guardarConfirmTerminado('${id}',true)">✓ Conforme</button></div>`);
    return;
  }
  if (est === 'PENDIENTE_RECEPCION') {
    openModal(`<h3>✔ Confirmar salida a producción</h3>${cab}
      <div class="msg warn">Producción retiró estos insumos de tu bodega. Verifica que sea correcto.</div>
      <div class="tbl-wrap"><table class="tbl"><thead><tr><th>Producto</th><th class="n">Retiró</th></tr></thead><tbody>
        ${(m.items || []).map(i => `<tr><td>${esc(i.nombre)}${i.categoria ? `<br><small style="color:var(--muted)">${esc(i.categoria)}</small>` : ''}</td><td class="n"><b>${num(i.cantidad)}</b></td></tr>`).join('')}
      </tbody><tfoot><tr><td><b>TOTAL</b></td><td class="n"><b>${num(m.totalUnidades)}</b></td></tr></tfoot></table></div>
      <label class="lbl">Observación (obligatoria si no está conforme)</label><textarea class="in" id="notaEntrega" style="text-transform:uppercase"></textarea>
      <div class="actions"><button class="btn btn-out" style="flex:1" onclick="closeModal()">Cancelar</button>
        <button class="btn btn-red" style="flex:1" onclick="guardarConfirmRecepcion('${id}',false)">⚠ No conforme</button>
        <button class="btn btn-main" style="flex:1" onclick="guardarConfirmRecepcion('${id}',true)">✓ Conforme</button></div>`);
    return;
  }
  if (est === 'PENDIENTE_DEVOLUCION') {
    const dan = m.entrega.danado || {}, fal = m.entrega.faltante || {};
    const lista = (m.items || []).filter(i => Number(dan[i.id]) > 0);
    const listaF = (m.items || []).map((i, k) => ({ i, k })).filter(x => Number(fal[x.i.id]) > 0);
    openModal(`<h3>✔ Revisar lo que devolvió / no recibió Producción</h3>${cab}
      <div class="mov-meta">Confirmó Producción: <b>${esc(m.entrega.confirmadoPorNombre || '-')}</b>${m.entrega.notaProduccion ? '<br>Obs. producción: ' + esc(m.entrega.notaProduccion) : ''}</div>
      ${lista.length ? `<h2 style="margin-top:10px">Dañados devueltos</h2><div class="tbl-wrap"><table class="tbl"><thead><tr><th>Producto</th><th class="n">Dañado devuelto</th></tr></thead><tbody>
        ${lista.map(i => `<tr><td>${esc(i.nombre)}${i.categoria ? `<br><small style="color:var(--muted)">${esc(i.categoria)}</small>` : ''}</td><td class="n"><b>${num(dan[i.id])}</b></td></tr>`).join('')}
      </tbody></table></div><div class="msg info">Los dañados se descuentan del stock como <b>dañados</b>.</div>` : ''}
      ${listaF.length ? `<h2 style="margin-top:10px">Faltantes (no llegaron a Producción)</h2>
        <p class="hint">Busca en tu bodega. En <b>Está en bodega</b> pon lo que encontraste en buen estado: vuelve al stock. En <b>Volvió roto</b> lo que regresó roto: va a dañado. Lo que no aparezca queda como <b>pérdida</b>.</p>
        <div class="tbl-wrap"><table class="tbl" id="tblFalt"><thead><tr><th>Producto</th><th class="n">Faltante</th><th class="n">Está en bodega</th><th class="n">Volvió roto</th><th class="n">Pérdida</th></tr></thead><tbody>
        ${listaF.map(({ i }) => `<tr data-id="${esc(i.id)}" data-f="${Number(fal[i.id])}"><td>${esc(i.nombre)}${i.categoria ? `<br><small style="color:var(--muted)">${esc(i.categoria)}</small>` : ''}</td><td class="n"><b>${num(fal[i.id])}</b></td>
          <td class="n"><input class="in" type="number" inputmode="numeric" min="0" step="1" style="width:70px;padding:6px;text-align:right" data-enc placeholder="0" oninput="recalcFaltantes()"></td>
          <td class="n"><input class="in" type="number" inputmode="numeric" min="0" step="1" style="width:70px;padding:6px;text-align:right" data-roto placeholder="0" oninput="recalcFaltantes()"></td>
          <td class="n" data-per>${num(fal[i.id])}</td></tr>`).join('')}
        </tbody></table></div><div id="resFalt"></div>` : ''}
      <label class="lbl">Observación <span id="obsReqF" class="hint"></span></label><textarea class="in" id="notaEntrega" style="text-transform:uppercase" placeholder="Ej. SE RECLAMA AL PROVEEDOR / SE ENCONTRÓ EN EL ESTANTE"></textarea>
      <div class="actions"><button class="btn btn-out" style="flex:1" onclick="closeModal()">Cancelar</button>
        <button class="btn btn-main" style="flex:2" id="btnDevol" onclick="guardarDevolucion('${id}')">Confirmar revisión</button></div>`);
    recalcFaltantes();
  }
}
function leerTablaEntrega() {
  return [...document.querySelectorAll('#tblEntrega tbody tr')].map(tr => ({
    k: Number(tr.dataset.k), tr,
    rec: Math.max(0, Math.floor(Number(tr.querySelector('[data-rec]').value) || 0)),
    dan: Math.max(0, Math.floor(Number(tr.querySelector('[data-dan]')?.value) || 0))
  }));
}
function recalcEntrega() {
  const m = S.movs.find(x => x._id === _entregaAbierta); if (!m || !$('#btnEntrega')) return;
  let falt = 0, dan = 0, exceso = 0;
  leerTablaEntrega().forEach(r => {
    const env = Number(m.items[r.k].cantidad) || 0, dif = env - r.rec - r.dan, cel = r.tr.querySelector('[data-dif]');
    dan += r.dan;
    if (dif === 0) { cel.innerHTML = '<span style="color:var(--ok);font-weight:800">✓</span>'; }
    else if (dif > 0) { falt += dif; cel.innerHTML = `<span style="color:var(--red);font-weight:800">faltan ${num(dif)}</span>`; }
    else { exceso += -dif; cel.innerHTML = `<span style="color:var(--red);font-weight:800">sobran ${num(-dif)}</span>`; }
  });
  const res = $('#resEntrega');
  res.innerHTML = exceso ? `<div class="msg err">Lo recibido no puede ser mayor a lo enviado. Corrige las cantidades.</div>`
    : falt ? `<div class="msg err">Faltan <b>${num(falt)}</b> unidad(es) por recibir. Recepción las buscará en su bodega: lo que aparezca vuelve al stock y lo que no, queda como pérdida.</div>`
    : `<div class="msg ok">Todo cuadra con lo enviado.</div>`;
  $('#obsReq').textContent = (falt || dan) ? '(obligatoria)' : '';
  $('#btnEntrega').disabled = exceso > 0;
}
function guardarConfirmProduccion(id) {
  const m = S.movs.find(x => x._id === id); if (!m || m.entrega?.estado !== 'PENDIENTE_PRODUCCION') return closeModal();
  const filas = leerTablaEntrega(), nota = upper($('#notaEntrega')?.value, 300);
  const recibido = {}, danado = {}, faltante = {};
  let totRec = 0, totDan = 0, totFalt = 0;
  for (const r of filas) {
    const it = m.items[r.k], env = Number(it.cantidad) || 0, dif = env - r.rec - r.dan;
    if (dif < 0) return alert(`${it.nombre}: lo recibido (${r.rec + r.dan}) es mayor a lo enviado (${env}).`);
    recibido[it.id] = r.rec; totRec += r.rec;
    if (r.dan) { danado[it.id] = r.dan; totDan += r.dan; }
    if (dif) { faltante[it.id] = dif; totFalt += dif; }
  }
  if ((totDan || totFalt) && !nota) return alert('Escribe una observación: explica qué faltó.');
  const resumen = `Recibido en buen estado: ${num(totRec)}` + (totDan ? `\nDañado (se devuelve a Recepción): ${num(totDan)}` : '') + (totFalt ? `\nFaltante: ${num(totFalt)}` : '');
  if (!confirm('¿Confirmas lo recibido de Recepción?\n\n' + resumen)) return;
  const estado = (totDan || totFalt) ? 'PENDIENTE_DEVOLUCION' : 'CONFIRMADA';
  db.collection('bodMovimientos').doc(id).update({
    'entrega.estado': estado, 'entrega.recibido': recibido, 'entrega.danado': danado, 'entrega.faltante': faltante,
    'entrega.totalRecibido': totRec, 'entrega.totalDanado': totDan, 'entrega.totalFaltante': totFalt,
    'entrega.notaProduccion': nota, 'entrega.confirmadoPor': S.user.uid, 'entrega.confirmadoPorNombre': S.nombre,
    'entrega.confirmadoEn': TS(), 'entrega.confirmadoLocal': Date.now()
  }).catch(e => alert('❌ No se pudo guardar la confirmación: ' + (e.code === 'permission-denied' ? 'faltan publicar las reglas de Firestore para las entregas.' : e.message)));
  closeModal();
  openModal(`<h3>✓ Recepción confirmada</h3>
    <div class="msg ${totDan || totFalt ? 'warn' : 'ok'}">${totDan ? `Devuelve los ${num(totDan)} dañado(s) a Recepción; ellos confirmarán que los recibieron.` : ''}${totFalt ? ` Recepción revisará ${num(totFalt)} faltante(s) en su bodega.` : ''}${!totDan && !totFalt ? 'Todo cuadró con lo enviado.' : ''}</div>
    <div class="actions"><button class="btn btn-out" style="flex:1" onclick="imprimirActaEntrega('${id}')">📋 Acta PDF</button>
      <button class="btn btn-main" style="flex:1" onclick="closeModal()">Listo</button></div>`);
}
function guardarConfirmRecepcion(id, ok) {
  const m = S.movs.find(x => x._id === id); if (!m || m.entrega?.estado !== 'PENDIENTE_RECEPCION') return closeModal();
  const nota = upper($('#notaEntrega')?.value, 300);
  if (!ok && !nota) return alert('Escribe en la observación qué no está conforme.');
  if (!confirm(ok ? (m.entrega.destino === 'TERMINADO' ? '¿Confirmas que Producción retiró exactamente esto? Quedará pendiente de que Producción lo confirme y luego P. terminado.' : '¿Confirmas que Producción retiró exactamente estos insumos? Quedará pendiente de que Producción lo confirme.') : '¿Marcar esta salida como NO CONFORME?')) return;
  db.collection('bodMovimientos').doc(id).update({
    'entrega.estado': ok ? 'PENDIENTE_CONF_PRODUCCION' : 'CON_DIFERENCIA', 'entrega.recepcionConforme': ok, 'entrega.notaRecepcion': nota,
    'entrega.recepcionPor': S.user.uid, 'entrega.recepcionPorNombre': S.nombre, 'entrega.recepcionEn': TS(), 'entrega.recepcionLocal': Date.now()
  }).catch(e => alert('❌ No se pudo guardar la confirmación: ' + (e.code === 'permission-denied' ? 'faltan publicar las reglas de Firestore para las entregas.' : e.message)));
  closeModal(); toast(ok ? 'Salida confirmada: ahora la confirma Producción' : 'Marcada como no conforme');
}
function guardarConfirmProduccionSalida(id, ok) { /* [CONFIRMA PRODUCCIÓN] Producción confirma lo que retiró (ya confirmado por Recepción) */
  const m = S.movs.find(x => x._id === id); if (!m || m.entrega?.estado !== 'PENDIENTE_CONF_PRODUCCION') return closeModal();
  const nota = upper($('#notaEntrega')?.value, 300);
  if (!ok && !nota) return alert('Escribe en la observación qué no está conforme.');
  if (!confirm(ok ? '¿Confirmas que esto es lo que retiraste de Recepción?' : '¿Marcar como NO CONFORME?')) return;
  const siguiente = m.entrega.destino === 'TERMINADO' ? 'PENDIENTE_TERMINADO' : 'CONFIRMADA';
  db.collection('bodMovimientos').doc(id).update({
    'entrega.estado': ok ? siguiente : 'CON_DIFERENCIA', 'entrega.produccionSalidaConforme': ok, 'entrega.notaProduccionSalida': nota,
    'entrega.produccionSalidaPor': S.user.uid, 'entrega.produccionSalidaPorNombre': S.nombre, 'entrega.produccionSalidaEn': TS(), 'entrega.produccionSalidaLocal': Date.now()
  }).catch(e => alert('❌ No se pudo guardar la confirmación: ' + (e.code === 'permission-denied' ? 'faltan publicar las reglas de Firestore (confirmación de Producción).' : e.message)));
  closeModal(); toast(ok ? (m.entrega.destino === 'TERMINADO' ? 'Confirmado: pasa a P. terminado' : 'Confirmado: queda cuadrado') : 'Marcado como no conforme');
}
function guardarConfirmTerminado(id, ok) { /* [DIRECTO→PT] */
  const m = S.movs.find(x => x._id === id); if (!m || m.entrega?.estado !== 'PENDIENTE_TERMINADO') return closeModal();
  const nota = upper($('#notaEntrega')?.value, 300);
  if (!ok && !nota) return alert('Escribe en la observación qué no está conforme.');
  if (!confirm(ok ? '¿Confirmas que recibiste exactamente esto en Producto terminado?' : '¿Marcar como NO CONFORME?')) return;
  db.collection('bodMovimientos').doc(id).update({
    'entrega.estado': ok ? 'CONFIRMADA' : 'CON_DIFERENCIA', 'entrega.terminadoConforme': ok, 'entrega.notaTerminado': nota,
    'entrega.terminadoPor': S.user.uid, 'entrega.terminadoPorNombre': S.nombre, 'entrega.terminadoEn': TS(), 'entrega.terminadoLocal': Date.now()
  }).catch(e => alert('❌ No se pudo guardar la confirmación: ' + (e.code === 'permission-denied' ? 'faltan publicar las reglas de Firestore (confirmación de P. terminado).' : e.message)));
  closeModal(); toast(ok ? 'Recibido en P. terminado' : 'Marcado como no conforme');
}
function leerFaltantes() {
  return [...document.querySelectorAll('#tblFalt tbody tr')].map(tr => ({
    tr, id: tr.dataset.id, f: Number(tr.dataset.f) || 0,
    enc: Math.max(0, Math.floor(Number(tr.querySelector('[data-enc]').value) || 0)),
    roto: Math.max(0, Math.floor(Number(tr.querySelector('[data-roto]')?.value) || 0))
  }));
}
function recalcFaltantes() {
  let per = 0, exceso = false;
  leerFaltantes().forEach(r => {
    const p = r.f - r.enc - r.roto, cel = r.tr.querySelector('[data-per]');
    if (p < 0) { exceso = true; cel.innerHTML = '<span style="color:var(--red);font-weight:800">máx. ' + num(r.f) + '</span>'; }
    else { per += p; cel.innerHTML = p ? `<span style="color:var(--red);font-weight:800">${num(p)}</span>` : '<span style="color:var(--ok);font-weight:800">0 ✓</span>'; }
  });
  const res = $('#resFalt');
  if (res) res.innerHTML = exceso ? '<div class="msg err">Está en bodega + volvió roto no puede ser más de lo que falta.</div>'
    : per ? `<div class="msg err">Quedarán <b>${num(per)}</b> unidad(es) como pérdida.</div>` : '<div class="msg ok">Todo lo faltante está identificado (en bodega o roto).</div>';
  const o = $('#obsReqF'); if (o) o.textContent = per ? '(obligatoria)' : '';
  const b = $('#btnDevol'); if (b) b.disabled = exceso;
}
function guardarDevolucion(id) {
  const m = S.movs.find(x => x._id === id); if (!m || m.entrega?.estado !== 'PENDIENTE_DEVOLUCION') return closeModal();
  const nota = upper($('#notaEntrega')?.value, 300), encontrado = {}, perdido = {}, roto = {};
  let totEnc = 0, totPer = 0, totRoto = 0;
  for (const r of leerFaltantes()) {
    if (r.enc + r.roto > r.f) return alert('Está en bodega + volvió roto no puede ser más de lo que falta.');
    if (r.enc) { encontrado[r.id] = r.enc; totEnc += r.enc; }
    if (r.roto) { roto[r.id] = r.roto; totRoto += r.roto; }
    const pe = r.f - r.enc - r.roto;
    if (pe) { perdido[r.id] = pe; totPer += pe; }
  }
  if (totPer && !nota) return alert('Escribe una observación: explica qué pasó con lo que no apareció.');
  const dan = Number(m.entrega.totalDanado) || 0;
  const resumen = (dan ? `Dañados recibidos: ${num(dan)}\n` : '') + (totEnc ? `Faltantes encontrados en bodega (vuelven al stock): ${num(totEnc)}\n` : '') + (totRoto ? `Volvió roto (va a dañado): ${num(totRoto)}\n` : '') + (totPer ? `Pérdida: ${num(totPer)}\n` : '');
  if (!confirm('¿Confirmas la revisión?\n\n' + resumen)) return;
  db.collection('bodMovimientos').doc(id).update({
    'entrega.estado': totPer > 0 ? 'CON_DIFERENCIA' : 'CONFIRMADA',
    'entrega.encontrado': encontrado, 'entrega.roto': roto, 'entrega.totalRoto': totRoto, 'entrega.perdido': perdido, 'entrega.totalEncontrado': totEnc, 'entrega.totalPerdido': totPer,
    'entrega.notaRecepcion': nota,
    'entrega.devolucionPor': S.user.uid, 'entrega.devolucionPorNombre': S.nombre, 'entrega.devolucionEn': TS(), 'entrega.devolucionLocal': Date.now()
  }).catch(e => alert('❌ No se pudo guardar: ' + (e.code === 'permission-denied' ? 'faltan publicar las reglas de Firestore para las entregas.' : e.message)));
  closeModal(); toast(totPer ? 'Revisión guardada con pérdida' : 'Revisión guardada: todo cuadrado');
}

/* ── Cancelar envío (Recepción, mientras Producción no lo confirme) ── */
function puedeCancelarEnvio(m) {
  return !S.soloLectura && !m.anulado && m.entrega?.origen === 'RECEPCION' && m.entrega.estado === 'PENDIENTE_PRODUCCION' && puede('RECEPCION');
}
function pedirCancelarEnvio(id) {
  const m = S.movs.find(x => x._id === id); if (!m || !puedeCancelarEnvio(m)) return toast('Este envío ya no se puede cancelar.');
  openModal(`<h3>✖ Cancelar envío a producción</h3>${htmlMov(m, true)}
    <div class="msg warn">Úsalo solo si el envío se registró por error y los insumos <b>no salieron</b> de la bodega. Las cantidades vuelven al stock y Producción ya no podrá confirmarlo.</div>
    <label class="lbl">Motivo *</label><input class="in" id="motCancel" style="text-transform:uppercase" placeholder="Ej. CANTIDAD DIGITADA MAL">
    <div class="actions"><button class="btn btn-out" style="flex:1" onclick="closeModal()">Volver</button>
      <button class="btn btn-red" style="flex:1" onclick="cancelarEnvio('${id}')">Cancelar envío</button></div>`);
}
function cancelarEnvio(id) {
  const mot = upper($('#motCancel')?.value, 200); if (!mot) return alert('Escribe el motivo.');
  const m = S.movs.find(x => x._id === id); if (!m || !puedeCancelarEnvio(m)) return closeModal();
  db.collection('bodMovimientos').doc(id).update({
    'entrega.estado': 'CANCELADA', 'entrega.motivoCancelacion': mot,
    'entrega.canceladoPor': S.user.uid, 'entrega.canceladoPorNombre': S.nombre, 'entrega.canceladoEn': TS(), 'entrega.canceladoLocal': Date.now()
  }).catch(e => alert('❌ No se pudo cancelar: ' + (e.code === 'permission-denied' ? 'Producción ya lo confirmó, o faltan publicar las reglas de Firestore.' : e.message)));
  closeModal(); toast('Envío cancelado: el stock volvió');
}

/* ── Acta PDF de entrega Recepción ↔ Producción (A4) ── */
function imprimirActaEntrega(id) {
  const m = S.movs.find(x => x._id === id); if (!m || !m.entrega) { toast('Espera un momento y vuelve a intentar.'); return; }
  const en = m.entrega, deRec = en.origen === 'RECEPCION', confirmadaProd = en.recibido !== undefined;
  const ms = (ts, loc) => ts?.toMillis?.() || loc || 0;
  const cuando = (ts, loc) => { const x = ms(ts, loc); return x ? new Date(x).toLocaleString('es-EC', { dateStyle: 'short', timeStyle: 'short' }) : ''; };
  const est = ESTADOS_ENTREGA[en.estado] || { t: en.estado };
  const v = (mapa, i) => Number(mapa?.[i.id]) || 0;
  let thead, filas, pieTabla;
  if (deRec) {
    const conF = Number(en.totalFaltante) > 0, revF = en.perdido !== undefined;
    const colsF = i => conF ? `<td class="r">${revF ? num(v(en.encontrado, i)) : '—'}</td><td class="r">${revF ? num(v(en.roto, i)) : '—'}</td><td class="r ${v(en.perdido, i) ? 'rojo' : ''}">${revF ? num(v(en.perdido, i)) : '—'}</td>` : '';
    thead = '<th class="c">#</th><th>Producto</th><th>Categoría</th><th class="r">Enviado</th><th class="r">Recibido</th><th class="r">Dañado (devuelto)</th><th class="r">Faltante</th>' + (conF ? '<th class="r">Regresó a bodega</th><th class="r">Volvió roto</th><th class="r">Pérdida</th>' : '');
    filas = (m.items || []).map((i, k) => `<tr><td class="c">${k + 1}</td><td>${esc(i.nombre)}</td><td>${esc(i.categoria || '')}</td><td class="r">${num(i.cantidad)}</td>
      <td class="r">${confirmadaProd ? num(v(en.recibido, i)) : '—'}</td><td class="r">${confirmadaProd ? num(v(en.danado, i)) : '—'}</td><td class="r">${confirmadaProd ? num(v(en.faltante, i)) : '—'}</td>${colsF(i)}</tr>`).join('');
    pieTabla = `<tr class="tot"><td></td><td colspan="2">TOTAL</td><td class="r">${num(m.totalUnidades)}</td><td class="r">${confirmadaProd ? num(en.totalRecibido) : '—'}</td><td class="r">${confirmadaProd ? num(en.totalDanado) : '—'}</td><td class="r">${confirmadaProd ? num(en.totalFaltante) : '—'}</td>${conF ? `<td class="r">${revF ? num(en.totalEncontrado) : '—'}</td><td class="r">${revF ? num(en.totalRoto || 0) : '—'}</td><td class="r">${revF ? num(en.totalPerdido) : '—'}</td>` : ''}</tr>`;
  } else {
    thead = '<th class="c">#</th><th>Producto</th><th>Categoría</th><th class="r">Retirado</th>';
    filas = (m.items || []).map((i, k) => `<tr><td class="c">${k + 1}</td><td>${esc(i.nombre)}</td><td>${esc(i.categoria || '')}</td><td class="r">${num(i.cantidad)}</td></tr>`).join('');
    pieTabla = `<tr class="tot"><td></td><td colspan="2">TOTAL</td><td class="r">${num(m.totalUnidades)}</td></tr>`;
  }
  const dato = (l, x) => x ? `<div class="d"><span>${l}</span><b>${x}</b></div>` : '';
  const firmas = deRec
    ? [['ENTREGA RECEPCIÓN', m.creadoPorNombre], ['RECIBE PRODUCCIÓN', en.confirmadoPorNombre], ...(Number(en.totalDanado) > 0 || Number(en.totalFaltante) > 0 ? [['REVISA DAÑADOS/FALTANTES (RECEPCIÓN)', en.devolucionPorNombre]] : [])]
    : [['RETIRA PRODUCCIÓN', m.creadoPorNombre], ...(en.autorizadoPor ? [['AUTORIZA', en.autorizadoPor]] : []), ['CONFIRMA RECEPCIÓN', en.recepcionPorNombre], ...(en.produccionSalidaPorNombre ? [['CONFIRMA PRODUCCIÓN', en.produccionSalidaPorNombre]] : [])];
  const html = `<!doctype html><html><head><meta charset="utf-8"><title>Acta de entrega ${esc(m._id.slice(0, 8).toUpperCase())}</title><style>
    @page{size:A4;margin:15mm}*{margin:0;padding:0;box-sizing:border-box}body{font:12.5px/1.45 Arial,sans-serif;color:#000}
    .head{display:flex;align-items:center;justify-content:space-between;border-bottom:2px solid #0b4f4a;padding-bottom:10px;margin-bottom:14px}
    .logo{height:60px;width:auto}.tt{text-align:right}.tt h1{font-size:17px;color:#0b4f4a}.tt h2{font-size:13px;font-weight:normal;margin-top:2px}
    .estado{margin:0 0 12px;padding:7px;border:2px solid ${en.estado === 'CONFIRMADA' ? '#047857' : en.estado === 'CON_DIFERENCIA' ? '#b00' : '#b45309'};color:${en.estado === 'CONFIRMADA' ? '#047857' : en.estado === 'CON_DIFERENCIA' ? '#b00' : '#b45309'};text-align:center;font-weight:bold;font-size:14px}
    .datos{display:grid;grid-template-columns:1fr 1fr;gap:6px 24px;margin-bottom:16px}.d span{display:block;font-size:10px;color:#555;text-transform:uppercase;letter-spacing:.04em}.d b{font-size:12.5px}
    table{width:100%;border-collapse:collapse}th{background:#0b4f4a;color:#fff;font-size:10.5px;text-transform:uppercase;text-align:left;padding:6px 7px}
    td{border-bottom:1px solid #ccc;padding:6px 7px;vertical-align:top}.c{text-align:center;width:32px}.r{text-align:right;font-weight:bold;white-space:nowrap}th.r{text-align:right}.rojo{color:#b00}
    .tot td{border-top:2px solid #000;border-bottom:0;font-weight:bold;font-size:13px}.obs{margin-top:10px}.anul{margin:10px 0;padding:6px;border:2px solid #b00;color:#b00;text-align:center;font-weight:bold}
    .firmas{display:flex;gap:30px;margin-top:70px}.f{flex:1;border-top:1px solid #000;text-align:center;font-size:10.5px;padding-top:4px}.f b{display:block;font-size:12.5px;min-height:16px}
    .pie{margin-top:30px;font-size:10px;color:#777;text-align:center}
    </style></head><body>
    <div class="head"><img class="logo" src="${new URL('logo-luanaqua.png', location.href).href}" alt="AQUA LUAN" onerror="this.outerHTML='<h1>AQUA LUAN</h1>'">
      <div class="tt"><h1>ACTA DE ENTREGA · RECEPCIÓN ↔ PRODUCCIÓN</h1><h2>N° ${esc(m._id.slice(0, 8).toUpperCase())}</h2></div></div>
    ${m.anulado ? '<div class="anul">*** ANULADO ***</div>' : ''}
    <div class="estado">${esc(est.t.replace('✓ ', '').replace('⚠ ', '').replace('✖ ', '').toUpperCase())}</div>
    <div class="datos">${dato('Fecha', fmtFecha(m.fecha))}${dato('Tipo', deRec ? 'Recepción envía a Producción' : 'Producción retira de Recepción')}${en.autorizadoPor ? dato('Autorizó', esc(en.autorizadoPor)) + dato('Motivo de la salida', esc(en.motivoSalida || '')) : ''}
      ${dato(deRec ? 'Envió (Recepción)' : 'Retiró (Producción)', esc((m.creadoPorNombre || '') + ' · ' + fmtHora(msDe(m))))}
      ${deRec ? dato('Confirmó (Producción)', en.confirmadoPorNombre ? esc(en.confirmadoPorNombre + ' · ' + cuando(en.confirmadoEn, en.confirmadoLocal)) : 'PENDIENTE')
              : dato('Confirmó (Recepción)', en.recepcionPorNombre ? esc(en.recepcionPorNombre + ' · ' + cuando(en.recepcionEn, en.recepcionLocal) + (en.recepcionConforme === false ? ' · NO CONFORME' : ' · CONFORME')) : 'PENDIENTE')}
      ${en.estado === 'CANCELADA' ? dato('Cancelado por Recepción', esc((en.canceladoPorNombre || '') + ' · ' + cuando(en.canceladoEn, en.canceladoLocal) + ' · ' + (en.motivoCancelacion || ''))) : ''}
      ${deRec && (Number(en.totalDanado) > 0 || Number(en.totalFaltante) > 0) ? dato('Revisó dañados/faltantes (Recepción)', en.devolucionPorNombre ? esc(en.devolucionPorNombre + ' · ' + cuando(en.devolucionEn, en.devolucionLocal)) : 'PENDIENTE') : ''}</div>
    <table><thead><tr>${thead}</tr></thead><tbody>${filas}</tbody><tfoot>${pieTabla}</tfoot></table>
    ${m.nota ? `<div class="obs"><b>Obs. ${deRec ? 'Recepción' : 'Producción'}:</b> ${esc(m.nota)}</div>` : ''}
    ${en.notaProduccion ? `<div class="obs"><b>Obs. Producción:</b> ${esc(en.notaProduccion)}</div>` : ''}
    ${en.notaRecepcion ? `<div class="obs"><b>Obs. Recepción:</b> ${esc(en.notaRecepcion)}</div>` : ''}
    <div class="firmas">${firmas.map(([t, n]) => `<div class="f"><b>${esc(n || ' ')}</b>${t}</div>`).join('')}</div>
    <div class="pie">Aqua Luan · Bodega · Generado ${esc(new Date().toLocaleString('es-EC', { dateStyle: 'short', timeStyle: 'short' }))}</div>
    <script>window.onload=function(){setTimeout(function(){window.print()},300)}<\/script></body></html>`;
  const w = window.open('', '_blank');
  if (!w) { alert('El navegador bloqueó la ventana de impresión. Permite ventanas emergentes para esta app.'); return; }
  w.document.open(); w.document.write(html); w.document.close();
}

/* ══════════════════════════ CUADRE DEL CAMIÓN (admin / secretaria) ══════════════════════════
   Por asesor y día. Solo LEE: pedidos y envasesPrestamos (app del asesor) + bodMovimientos.
   Producto:  cargado − vendido (incluye regalías) = debe regresar; diferencia = devuelto − debe regresar.
   Envases:   recuperados de clientes (app pedidos) vs. entregados en bodega (♻ retorno). */
async function cargarCuadre(fecha, forzar) {
  const C = S.cuadre;
  if (!forzar && C.cache[fecha]) return;
  C.cargando = true; C.error = ''; renderMain();
  try {
    const [ped, env] = await Promise.all([
      db.collection('pedidos').where('fecha', '==', fecha).get(),
      db.collection('envasesPrestamos').where('fecha', '==', fecha).get().catch(e => { console.warn('envasesPrestamos', e); return { docs: [] }; })
    ]);
    C.cache[fecha] = { pedidos: ped.docs.map(d => d.data()), envases: env.docs.map(d => d.data()), hora: Date.now() };
  } catch (e) {
    console.error(e); C.error = e.code === 'permission-denied' ? 'Sin permiso para leer pedidos (solo administrador o secretaria).' : (e.message || 'Error al cargar');
  }
  C.cargando = false; renderMain();
}
function datosCuadre(fecha) {
  const d = S.cuadre.cache[fecha]; if (!d) return null;
  const R = {};
  const A = r => (R[r] = R[r] || { prod: {}, env: {}, pedidos: 0 });
  const P = (r, n) => (A(r).prod[n] = A(r).prod[n] || { carga: 0, vend: 0, dev: 0 });
  const V = (r, n) => (A(r).env[n] = A(r).env[n] || { prest: 0, recup: 0, entreg: 0 });
  S.movs.filter(m => !m.anulado && m.fecha === fecha && m.ruta).forEach(m => (m.items || []).forEach(it => {
    const q = Number(it.cantidad) || 0;
    if (m.etapa === 'CARGA') P(m.ruta, it.nombre).carga += q;
    if (m.etapa === 'DEVOLUCION') P(m.ruta, it.nombre).dev += q;
    if (m.etapa === 'RETORNO_ENVASE') V(m.ruta, it.nombre).entreg += q;
  }));
  d.pedidos.forEach(p => {
    if (!p.empleado) return; A(p.empleado).pedidos++;
    (p.productos || []).forEach(x => {
      P(p.empleado, x.nombre).vend += Number(x.cantidad) || 0;
      (x.regalias || []).forEach(g => { P(p.empleado, g.nombre).vend += Number(g.cantidad) || 0; });
    });
  });
  d.envases.filter(e => !e.anulado && e.empleado).forEach(e => {
    if (e.tipo === 'PRESTAMO') V(e.empleado, e.envase).prest += Number(e.cantidad) || 0;
    if (e.tipo === 'DEVOLUCION') V(e.empleado, e.envase).recup += Number(e.cantidad) || 0;
  });
  return R;
}
function renderCuadre() {
  const C = S.cuadre; if (!C.fecha) C.fecha = hoy();
  if (!C.cache[C.fecha] && !C.cargando && !C.error) setTimeout(() => cargarCuadre(C.fecha), 0);
  const R = datosCuadre(C.fecha);
  const dif = n => n === 0 ? `<span class="badge" style="background:var(--okbg);color:var(--ok)">✓ cuadra</span>`
    : n < 0 ? `<span class="badge" style="background:var(--redbg);color:var(--red)">faltan ${num(-n)}</span>`
    : `<span class="badge" style="background:var(--amberbg);color:var(--amber)">sobran ${num(n)}</span>`;
  let cuerpo = '';
  if (C.cargando) cuerpo = '<div class="card empty">Cargando pedidos del día…</div>';
  else if (C.error) cuerpo = `<div class="msg err">${esc(C.error)}</div>`;
  else if (R) {
    const rutas = Object.keys(R).sort();
    let faltantes = 0;
    cuerpo = rutas.length ? rutas.map(r => {
      const a = R[r];
      const prods = Object.entries(a.prod).filter(([, x]) => x.carga || x.vend || x.dev).sort(([x], [y]) => x.localeCompare(y));
      const envs = Object.entries(a.env).filter(([, x]) => x.prest || x.recup || x.entreg).sort(([x], [y]) => x.localeCompare(y));
      prods.forEach(([, x]) => { if ((x.dev - (x.carga - x.vend)) !== 0) faltantes++; });
      envs.forEach(([, x]) => { if (x.entreg - x.recup !== 0) faltantes++; });
      return `<div class="card"><h2>${esc(r)}</h2><p class="hint">${a.pedidos} pedido(s) registrados en la app ese día.</p>
        ${prods.length ? `<div class="tbl-wrap"><table class="tbl"><thead><tr><th>Producto</th><th class="n">Cargado</th><th class="n">Vendido*</th><th class="n">Debe regresar</th><th class="n">Devolvió</th><th>Resultado</th></tr></thead><tbody>
          ${prods.map(([n, x]) => { const debe = x.carga - x.vend; return `<tr><td><b>${esc(n)}</b></td><td class="n">${num(x.carga)}</td><td class="n">${num(x.vend)}</td><td class="n">${num(debe)}</td><td class="n">${num(x.dev)}</td><td>${dif(x.dev - debe)}</td></tr>`; }).join('')}
        </tbody></table></div>` : '<div class="empty">Sin carga ni ventas de producto.</div>'}
        ${envs.length ? `<h2 style="margin-top:14px">♻ Envases prestados</h2><div class="tbl-wrap"><table class="tbl"><thead><tr><th>Envase</th><th class="n">Prestó hoy</th><th class="n">Recuperó de clientes</th><th class="n">Entregó en bodega</th><th>Resultado</th></tr></thead><tbody>
          ${envs.map(([n, x]) => `<tr><td><b>${esc(n)}</b></td><td class="n">${num(x.prest)}</td><td class="n">${num(x.recup)}</td><td class="n">${num(x.entreg)}</td><td>${dif(x.entreg - x.recup)}</td></tr>`).join('')}
        </tbody></table></div>` : ''}
      </div>`;
    }).join('') + '' : '<div class="card empty">No hay cargas, ventas ni envases ese día.</div>';
    if (rutas.length) cuerpo = `<div class="msg ${faltantes ? 'warn' : 'ok'}">${faltantes ? `Hay ${faltantes} línea(s) que no cuadran. Revisa con el asesor antes de cerrar el día.` : 'Todo cuadra para este día.'}</div>` + cuerpo;
  }
  return `<div class="card"><h2>Cuadre del camión</h2>
    <p class="hint">Compara lo que se cargó al camión con lo que el asesor vendió en la app de pedidos y lo que devolvió a bodega. *Vendido incluye las regalías. “Faltan” = no regresó a bodega; “sobran” = regresó más de lo esperado (posible venta sin registrar).</p>
    <div class="grid2"><div><label class="lbl">Día</label><input class="in" type="date" value="${C.fecha}" max="${hoy()}" onchange="S.cuadre.fecha=this.value;S.cuadre.error='';cargarCuadre(this.value)"></div>
      <div style="display:flex;align-items:flex-end"><button class="btn btn-out" onclick="cargarCuadre(S.cuadre.fecha,true)">↻ Actualizar ventas</button></div></div>
  </div>${cuerpo}`;
}

/* ══════════════════════════ ADMIN ══════════════════════════ */
function renderAdmin() {
  const a = S.modo.admin;
  const seg = `<div class="seg">${[['USUARIOS', 'Usuarios de bodega'], ['CATALOGO', 'Catálogo de insumos'], ['RECETAS', 'Insumos de productos'], ['PROVEEDORES', 'Proveedores'], ['PAGOS', '💵 Cuentas por pagar'], ['REINICIAR', '🗑 Encerar']].map(([v, l]) => `<button class="${a === v ? 'on' : ''}" onclick="S.modo.admin='${v}';renderMain()">${l}</button>`).join('')}</div>`;
  return `<div class="card"><h2>Administración</h2>${seg}</div>` + (a === 'USUARIOS' ? htmlUsuarios() : a === 'RECETAS' ? htmlRecetas() : a === 'PROVEEDORES' ? htmlProveedores() : a === 'PAGOS' ? renderPagosProv() /* [CXP] cuentas por pagar a proveedores */ : a === 'REINICIAR' ? htmlEncerar() : htmlCatalogo());
}

/* [ENCERAR] Solo administrador: borra los datos de la bodega para empezar de cero. NO toca usuarios ni productos. */
function htmlEncerar() {
  return `<div class="card" style="border:2px solid var(--red)"><h2 style="color:var(--red)">🗑 Encerar bodega</h2>
    <div class="msg warn"><b>Esto NO se puede deshacer.</b> Se borran solo las <b>cantidades</b> (stock e historial). Se conservan los <b>proveedores</b>, el <b>catálogo de insumos con precios</b>, las <b>recetas</b>, los <b>usuarios</b> y los <b>productos</b>.</div>
    <label class="item" style="gap:8px"><input type="checkbox" id="enMov" checked disabled> <span><b>Movimientos de bodega</b> (stock e historial: recepción, producción, producto terminado, carga, daños, ajustes)</span></label>
    <label class="item" style="gap:8px"><input type="checkbox" id="enInv" checked> <span><b>Inventario del dashboard</b> (todo <code>inventarioMovimientos</code>; también deja en cero el Inventario del supervisor)</span></label>
    <label class="lbl" style="margin-top:12px">Para confirmar escribe <b>ENCERAR</b></label>
    <input class="in" id="enTxt" autocomplete="off" style="text-transform:uppercase" placeholder="ENCERAR">
    <div class="actions"><button class="btn btn-main" style="background:var(--red)" id="enBtn" onclick="encerarBodega()">Borrar todo y encerar</button></div>
    <div id="enEstado" class="hint"></div>
  </div>`;
}
async function borrarColeccion(nombre, query) {
  let total = 0;
  for (;;) {
    const snap = await (query || db.collection(nombre)).limit(400).get({ source: 'server' });
    if (snap.empty) break;
    const lote = db.batch(); snap.docs.forEach(d => lote.delete(d.ref));
    await lote.commit(); total += snap.size;
    const el = document.getElementById('enEstado'); if (el) el.textContent = 'Borrando ' + nombre + '… ' + total;
  }
  return total;
}
async function encerarBodega() {
  if (!S.esAdmin) return;
  const v = id => !!(document.getElementById(id) || {}).checked;
  if (upper((document.getElementById('enTxt') || {}).value || '', 20) !== 'ENCERAR') { alert('Escribe ENCERAR para confirmar.'); return; }
  if (!confirm('¿Seguro que quieres BORRAR los datos de la bodega?\n\nNo se puede deshacer.')) return;
  if (!confirm('ÚLTIMA CONFIRMACIÓN: se borrará todo lo marcado. ¿Continuar?')) return;
  const btn = document.getElementById('enBtn'); if (btn) btn.disabled = true;
  try {
    const r = {};
    r['movimientos'] = await borrarColeccion('bodMovimientos');
    if (v('enInv')) r['inventario del dashboard'] = await borrarColeccion('inventarioMovimientos');
    const el = document.getElementById('enEstado'); if (el) el.textContent = '';
    alert('✅ Bodega en cero.\n\n' + Object.entries(r).map(([k, n]) => k + ': ' + n + ' borrados').join('\n'));
    renderMain();
  } catch (e) {
    console.error('encerar', e);
    alert('❌ No se pudo borrar todo: ' + (e.code === 'permission-denied' ? 'faltan publicar las reglas nuevas de Firestore (permiso de borrar).' : e.message));
    if (btn) btn.disabled = false;
  }
}

/* [PROVEEDORES] Admin: ver, agregar y activar/desactivar proveedores de Recepción */
function htmlProveedores() {
  return `
  <div class="card"><h2>Agregar proveedor</h2>
    <p class="hint">Lo que agregues aquí aparece en <b>Recepción → Proveedor</b>. Lo que se cree con “Crear otro” en Recepción aparece aquí.</p>
    <div class="grid2"><div><label class="lbl">Nombre del proveedor</label><input class="in" id="npNombre" style="text-transform:uppercase" placeholder="EJ. NUEVO PROVEEDOR"></div></div>
    <div class="actions"><button class="btn btn-main" onclick="agregarProveedorAdmin()">Agregar proveedor</button></div>
  </div>
  <div class="card" id="provAdminCard">${htmlListaProvAdmin()}</div>`;
}
function htmlListaProvAdmin() {
  const q = provNorm(S.provQAdmin);
  const base = PROVEEDORES_BASE.filter(n => !q || provNorm(n).includes(q));
  const todos = S.proveedoresDB.filter(p => !PROVEEDORES_BASE.includes(upper(p.nombre)));
  const extra = todos.filter(p => !q || provNorm(p.nombre).includes(q)).sort((a, b) => String(a.nombre).localeCompare(String(b.nombre), 'es'));
  return `<h2>Proveedores (${PROVEEDORES_BASE.length + todos.length})</h2>
    <input class="in" id="provAdminQ" autocomplete="off" style="text-transform:uppercase;margin-bottom:10px" placeholder="🔍 Buscar proveedor…" value="${esc(S.provQAdmin || '')}" oninput="filtrarProvAdmin(this.value)">
    <div id="provAdminLista">${provAdminFilas(base, extra)}</div>`;
}
function provAdminFilas(base, extra) {
  const filas = base.map(n => `<div class="user-row"><b>${esc(n)}</b> <span class="hint" style="margin:0">· fijo</span></div>`).join('')
    + extra.map(p => `<div class="user-row" style="display:flex;justify-content:space-between;align-items:center;gap:8px;${p.activo === false ? 'opacity:.6' : ''}">
      <div><b>${esc(p.nombre)}</b>${p.activo === false ? ' <span class="hint" style="margin:0">· desactivado</span>' : ''}</div>
      <button class="btn btn-out btn-sm" onclick="alternarProveedor('${esc(p.id)}',${p.activo === false})">${p.activo === false ? 'Activar' : 'Desactivar'}</button>
    </div>`).join('');
  return filas || '<div class="empty">Sin resultados.</div>';
}
function filtrarProvAdmin(q) {
  S.provQAdmin = q;
  const nq = provNorm(q);
  const base = PROVEEDORES_BASE.filter(n => !nq || provNorm(n).includes(nq));
  const extra = S.proveedoresDB.filter(p => !PROVEEDORES_BASE.includes(upper(p.nombre)) && (!nq || provNorm(p.nombre).includes(nq)))
    .sort((a, b) => String(a.nombre).localeCompare(String(b.nombre), 'es'));
  const box = document.getElementById('provAdminLista'); if (box) box.innerHTML = provAdminFilas(base, extra);
}
function agregarProveedorAdmin() {
  const el = document.getElementById('npNombre'), nombre = upper(el.value, 80);
  if (!nombre || !slug(nombre)) return alert('Escribe el nombre del proveedor.');
  if (listaProveedores().includes(nombre)) return alert('Ese proveedor ya existe.');
  guardarProveedorDB(nombre); el.value = ''; toast('Proveedor agregado');
}
function alternarProveedor(id, activar) {
  db.collection('bodProveedores').doc(id).update({ activo: !!activar })
    .then(() => toast(activar ? 'Proveedor activado' : 'Proveedor desactivado'))
    .catch(e => alert('❌ ' + e.message));
}

/* Usuarios */
function htmlUsuarios() {
  const existentes = new Set(S.usuariosBod.map(u => u.usuario));
  const plant = PLANTILLAS.map(p => `<button class="btn btn-out btn-sm" ${existentes.has(p.usuario) ? 'disabled title="Ya existe"' : ''} onclick="usarPlantilla(${p.n})">Persona ${p.n} · ${ETAPAS[p.rol].corto}</button>`).join('');
  const rolesChk = (pref, sel) => ROLES_BODEGA.map(r => `<label><input type="checkbox" data-rol="${r}" class="${pref}" ${sel.includes(r) ? 'checked' : ''}> ${ETAPAS[r].n} ${ETAPAS[r].corto}</label>`).join('');
  return `
  <div class="card"><h2>Crear usuario de bodega</h2>
    <p class="hint">El <b>usuario</b> de ingreso es el puesto (recepcion, produccion, terminado, carga) y no cambia. El <b>nombre</b> empieza como “PERSONA N” y lo cambias por el nombre real cuando quieras; si alguien deja el puesto, solo cambias el nombre y la contraseña. El historial guarda el nombre de quien registró cada movimiento.</p>
    <div class="actions" style="margin:0 0 6px">${plant}</div>
    <div class="grid2">
      <div><label class="lbl">Usuario (para ingresar)</label><input class="in" id="nuUsuario" autocapitalize="none" placeholder="ej. recepcion"></div>
      <div><label class="lbl">Nombre visible</label><input class="in" id="nuNombre" style="text-transform:uppercase" placeholder="PERSONA 1"></div>
      <div><label class="lbl">Contraseña (mín. 6)</label><input class="in" id="nuPass" type="text" autocomplete="off"></div>
    </div>
    <label class="lbl">Etapas que puede registrar</label><div class="roles">${rolesChk('nuRol', [])}</div>
    <div class="actions"><button class="btn btn-main" id="btnCrearU" onclick="crearUsuario()">Crear usuario</button></div>
    <div id="nuMsg"></div>
  </div>
  <div class="card"><h2>Usuarios de bodega (${S.usuariosBod.length})</h2>
    ${S.usuariosBod.length ? S.usuariosBod.map(u => `<div class="user-row" id="u_${u.uid}">
      <div class="grid2">
        <div><label class="lbl">Nombre visible</label><input class="in" data-f="nombre" style="text-transform:uppercase" value="${esc(u.nombre || '')}"></div>
        <div><label class="lbl">Usuario de ingreso</label><input class="in" value="${esc(u.usuario || '')}" disabled></div>
      </div>
      <label class="lbl">Etapas</label><div class="roles">${rolesChk('uRol', u.rolesBodega || [])}
        <label style="background:${u.activoBodega === false ? 'var(--redbg)' : 'var(--okbg)'}"><input type="checkbox" data-f="activo" ${u.activoBodega === false ? '' : 'checked'}> Activo</label></div>
      <div class="actions"><button class="btn btn-navy btn-sm" onclick="guardarUsuario('${u.uid}')">Guardar cambios</button>
        <button class="btn btn-out btn-sm" onclick="cambiarPass('${u.uid}')">Cambiar contraseña</button></div>
    </div>`).join('') : '<div class="empty">Aún no hay usuarios de bodega.</div>'}
  </div>`;
}
function usarPlantilla(n) {
  const p = PLANTILLAS.find(x => x.n === n);
  $('#nuUsuario').value = p.usuario; $('#nuNombre').value = 'PERSONA ' + n;
  document.querySelectorAll('.nuRol').forEach(ch => ch.checked = ch.dataset.rol === p.rol);
  $('#nuPass').focus();
}
async function crearUsuario() {
  const usuario = $('#nuUsuario').value.trim().toLowerCase().replace(/[^a-z0-9._-]/g, '');
  const nombre = upper($('#nuNombre').value, 60), pass = $('#nuPass').value;
  const roles = [...document.querySelectorAll('.nuRol:checked')].map(c => c.dataset.rol);
  const msg = t => $('#nuMsg').innerHTML = t;
  if (!usuario || usuario === 'admin') return msg('<div class="msg err">Usuario no válido.</div>');
  if (!nombre) return msg('<div class="msg err">Escribe el nombre visible.</div>');
  if (pass.length < 6) return msg('<div class="msg err">La contraseña debe tener al menos 6 caracteres.</div>');
  if (!roles.length) return msg('<div class="msg err">Marca al menos una etapa.</div>');
  if (!navigator.onLine) return msg('<div class="msg err">Necesitas internet para crear usuarios.</div>');
  const btn = $('#btnCrearU'); btn.disabled = true; btn.textContent = 'Creando…';
  try {
    const cred = await _secAuth.createUserWithEmailAndPassword(emailDeUsuario(usuario), pass);
    const uid = cred.user.uid; await _secAuth.signOut();
    await db.collection('usuarios').doc(uid).set({
      usuario, nombre, nombreCompleto: nombre, rol: 'BODEGA', esAdmin: false,
      esBodega: true, activoBodega: true, rolesBodega: roles,
      creadoPor: S.user.uid, creadoEn: TS()
    });
    S.modo.admin = 'USUARIOS'; renderMain();
    toast(`Usuario "${usuario}" creado`, 3500);
  } catch (e) {
    console.error(e);
    msg(`<div class="msg err">${e.code === 'auth/email-already-in-use' ? 'Ese usuario ya existe en el sistema (puede ser de otra app). Usa otro nombre de usuario.' : esc(e.message)}</div>`);
    btn.disabled = false; btn.textContent = 'Crear usuario';
  }
}
async function guardarUsuario(uid) {
  const box = $('#u_' + uid); if (!box) return;
  const nombre = upper(box.querySelector('[data-f=nombre]').value, 60);
  const roles = [...box.querySelectorAll('.uRol:checked')].map(c => c.dataset.rol);
  const activo = box.querySelector('[data-f=activo]').checked;
  if (!nombre) return alert('El nombre no puede quedar vacío.');
  if (activo && !roles.length) return alert('Marca al menos una etapa o desactiva el usuario.');
  try {
    await db.collection('usuarios').doc(uid).update({ nombre, nombreCompleto: nombre, rolesBodega: roles, activoBodega: activo });
    toast('Usuario actualizado. Los cambios aplican la próxima vez que inicie sesión.', 3500);
  } catch (e) { alert('❌ ' + e.message); }
}
async function cambiarPass(uid) {
  const u = S.usuariosBod.find(x => x.uid === uid) || {}, nombre = u.nombre || u.usuario || '';
  const p = prompt(`Nueva contraseña para ${nombre} (mín. 6 caracteres):`); if (p === null) return;
  if (p.length < 6) return alert('Mínimo 6 caracteres.');
  try {
    const token = await auth.currentUser.getIdToken(true);
    const r = await fetch('https://us-central1-luan-aqua.cloudfunctions.net/resetAsesorPassword', {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
      body: JSON.stringify({ data: { uid, nuevaPassword: p } })
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(typeof j.error === 'string' ? j.error : 'Error ' + r.status);
    toast('Contraseña actualizada', 3000);
  } catch (e) { alert('❌ ' + e.message); }
}

/* Catálogo de insumos */
function htmlCatalogo() {
  const faltan = CATEGORIAS.reduce((a, cat) => a + CATALOGO_INICIAL[cat].filter(n => !S.insumos.some(i => i.id === cat + '__' + slug(n))).length, 0);
  const lista = [...S.insumos].sort((a, b) => CATEGORIAS.indexOf(a.categoria) - CATEGORIAS.indexOf(b.categoria) || (a.orden ?? 999) - (b.orden ?? 999) || a.nombre.localeCompare(b.nombre));
  return `
  <div class="card"><h2>Lista inicial (hoja de control)</h2>
    <p class="hint">Bultos, tapas y etiquetas tal como están en la hoja física. ${faltan ? `Faltan <b>${faltan}</b> ítem(s) por cargar.` : 'Todos los ítems de la lista inicial ya están cargados.'}</p>
    ${faltan ? `<button class="btn btn-main" onclick="cargarCatalogoInicial()">Cargar lista inicial (${faltan})</button>` : ''}
  </div>
  <div class="card"><h2>Agregar insumo</h2>
    <div class="grid2">
      <div><label class="lbl">Categoría</label><select class="in" id="niCat">${CATEGORIAS.map(c => `<option>${c}</option>`).join('')}</select></div>
      <div><label class="lbl">Nombre</label><input class="in" id="niNombre" style="text-transform:uppercase"></div>
      <div><label class="lbl">Stock mínimo (alerta)</label><input class="in" id="niMin" type="number" min="0" inputmode="numeric" placeholder="0 = sin alerta"></div>
      <div><label class="lbl">Precio por unidad $ (sin IVA)</label><input class="in" id="niPrecio" type="number" min="0" step="any" inputmode="decimal" placeholder="0.00"></div>
    </div>
    <div class="actions"><button class="btn btn-main" onclick="agregarInsumo()">Agregar</button></div>
  </div>
  <div class="card"><h2>Insumos (${lista.length})</h2>
    <p class="hint">Cambiar el nombre no afecta el stock ni el historial. Desactivar lo oculta de los formularios. El <b>precio por unidad</b> (sin IVA) que guardes aquí se llena solo en Facturación; cambiarlo no modifica facturas ya completadas.</p>
    ${lista.length ? CATEGORIAS.map(cat => { const arr = lista.filter(i => i.categoria === cat); if (!arr.length) return '';
      return `<div class="cat"><div class="cat-title"><span>${cat}</span><span>${arr.length}</span></div>${arr.map(i => `
        <div class="item" id="ins_${esc(i.id)}" style="flex-wrap:wrap">
          <input class="in" data-f="nombre" style="flex:2;min-width:150px;text-transform:uppercase;padding:8px" value="${esc(i.nombre)}">
          <input class="in" data-f="minimo" type="number" min="0" style="width:90px;padding:8px" value="${Number(i.minimo) || ''}" placeholder="mín.">
          <input class="in" data-f="precio" type="number" min="0" step="any" inputmode="decimal" style="width:100px;padding:8px" value="${Number(i.precio) > 0 ? Number(i.precio) : ''}" placeholder="$ unidad" title="Precio por unidad (sin IVA)">
          <label style="font-size:12px;font-weight:700;display:flex;gap:4px;align-items:center"><input type="checkbox" data-f="activo" ${i.activo !== false ? 'checked' : ''}> Activo</label>
          <button class="btn btn-navy btn-sm" onclick="guardarInsumo('${esc(i.id)}')">Guardar</button>
        </div>`).join('')}</div>`; }).join('') : '<div class="empty">Sin insumos.</div>'}
  </div>`;
}
async function cargarCatalogoInicial() {
  const lote = db.batch(); let n = 0;
  CATEGORIAS.forEach(cat => CATALOGO_INICIAL[cat].forEach((nombre, idx) => {
    const id = cat + '__' + slug(nombre);
    if (S.insumos.some(i => i.id === id)) return;
    lote.set(db.collection('bodInsumos').doc(id), { nombre, categoria: cat, orden: idx, minimo: 0, activo: true, creadoPor: S.user.uid, creadoEn: TS() });
    n++;
  }));
  if (!n) return toast('No falta nada por cargar.');
  try { await lote.commit(); toast(`${n} insumos cargados`); } catch (e) { alert('❌ ' + e.message); }
}
async function agregarInsumo() {
  const cat = $('#niCat').value, nombre = upper($('#niNombre').value, 60), minimo = Math.max(0, parseInt($('#niMin').value) || 0);
  const precio = Math.max(0, Math.round((Number(String($('#niPrecio').value).replace(',', '.')) || 0) * 1e6) / 1e6);
  if (!nombre) return alert('Escribe el nombre.');
  const id = cat + '__' + slug(nombre);
  if (S.insumos.some(i => i.id === id || (i.categoria === cat && i.nombre === nombre))) return alert('Ese insumo ya existe en ' + cat + '.');
  const orden = S.insumos.filter(i => i.categoria === cat).reduce((m, i) => Math.max(m, i.orden ?? 0), 0) + 1;
  try {
    await db.collection('bodInsumos').doc(id).set({ nombre, categoria: cat, orden, minimo, precio, activo: true, creadoPor: S.user.uid, creadoEn: TS() });
    toast('Insumo agregado'); $('#niNombre').value = ''; $('#niMin').value = ''; $('#niPrecio').value = '';
  } catch (e) { alert('❌ ' + e.message); }
}
async function guardarInsumo(id) {
  const box = document.getElementById('ins_' + id); if (!box) return;
  const nombre = upper(box.querySelector('[data-f=nombre]').value, 60);
  if (!nombre) return alert('El nombre no puede quedar vacío.');
  try {
    await db.collection('bodInsumos').doc(id).update({
      nombre, minimo: Math.max(0, parseInt(box.querySelector('[data-f=minimo]').value) || 0),
      precio: Math.max(0, Math.round((Number(String(box.querySelector('[data-f=precio]').value).replace(',', '.')) || 0) * 1e6) / 1e6),
      activo: box.querySelector('[data-f=activo]').checked
    });
    toast('Insumo actualizado');
  } catch (e) { alert('❌ ' + e.message); }
}

/* ── Service worker (PWA / offline) ── */
if ('serviceWorker' in navigator) window.addEventListener('load', () => navigator.serviceWorker.register('./sw.js').catch(() => {}));
