"use client";
import { useEffect, useMemo, useRef, useState } from "react";
import { supabase, supabaseConfigured, fmt } from "../lib/supabase";
import { SEED_PRODUCTS, SEED_SETTINGS, Product } from "../lib/menu";
import {
  OfflineItem,
  loadQueue,
  enqueueOffline,
  removeOffline,
  isNetworkError,
} from "../lib/offline";

type Line = { product: Product; qty: number };
type Sale = { id: string; folio: number | null; total_cents: number; payment_method: string; created_at: string; notes?: string | null; pending?: boolean; sold_by_email?: string | null; sold_by_name?: string | null; items?: { product_name: string; quantity: number; subtotal_cents: number }[] };
type Cut = { id: string; opening_cents: number; expected_cents: number; counted_cents: number; difference_cents: number; created_at: string; status: string; pending?: boolean };
type AccessLog = { id: string; user_id: string | null; user_email: string | null; action: string; created_at: string };
type Expense = { id: string; description: string; amount_cents: number; category: string | null; created_at: string; pending?: boolean };
type SessionUser = { id: string; email: string; role: "admin" | "cajero"; username: string | null };
type AppUser = { id: string; email: string | null; username: string | null; internal_email: boolean; role: "admin" | "cajero"; created_at: string; last_sign_in_at: string | null; banned_until: string | null };

// Cuentas por mesa: 5 cuentas abiertas (Mesa 1–4 y Para llevar). Cada mesa
// guarda su propio ticket: se cobra por separado y se puede seguir
// agregando productos a una mesa abierta. Las cuentas abiertas sobreviven
// al recargar: viven en localStorage (clave "elrodeo_mesas") de este equipo.
const MESAS = [
  { id: "mesa1", label: "Mesa 1" },
  { id: "mesa2", label: "Mesa 2" },
  { id: "mesa3", label: "Mesa 3" },
  { id: "mesa4", label: "Mesa 4" },
  { id: "llevar", label: "P/ Llevar" },
] as const;
type MesaId = (typeof MESAS)[number]["id"];
const MESAS_KEY = "elrodeo_mesas";
function mesaLabel(id: string): string {
  return MESAS.find((m) => m.id === id)?.label || "Mesa 1";
}
function cargarMesas(): Record<string, Line[]> {
  try {
    if (typeof window === "undefined") return {};
    const raw = window.localStorage.getItem(MESAS_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") return {};
    const out: Record<string, Line[]> = {};
    for (const m of MESAS) {
      const arr = (parsed as any)[m.id];
      if (Array.isArray(arr)) out[m.id] = arr.filter((l: any) => l && l.product && typeof l.qty === "number");
    }
    return out;
  } catch { return {}; }
}

// Evento del navegador para instalar la PWA (Chrome/Android y Edge).
// No existe en el tipado estándar, por eso se define aquí.
type BeforeInstallPromptEvent = Event & {
  prompt: () => Promise<void>;
  userChoice: Promise<{ outcome: "accepted" | "dismissed" }>;
};

// Fecha local del equipo donde corre el POS (el local está en CDMX) en
// formato YYYY-MM-DD, para agrupar los gastos (y las ventas) "de hoy"
// como los ve el usuario. Sin zona fija: "hoy" es hoy en ese lugar y el
// cambio de día es a las 12:00 AM de ahí, no en otra zona horaria.
function localDay(iso: string) {
  return new Date(iso).toLocaleDateString("en-CA");
}

// Cuenta admin principal: solo este correo ve las pestañas "Bitácora" y
// "Usuarios". Los usuarios se crean desde la pestaña Usuarios (o en el
// panel de Supabase Auth, Authentication → Users); la app no tiene registro.
const ADMIN_EMAIL = "salvadordominguezcc@gmail.com";

// Rol del usuario: se guarda en user_metadata.role de Supabase Auth
// ("admin" o "cajero"). El correo ADMIN_EMAIL siempre es admin aunque no
// tenga el metadata. Los usuarios nuevos se crean con rol cajero.
function roleOf(user: { user_metadata?: any } | null, email: string): "admin" | "cajero" {
  if (email.toLowerCase() === ADMIN_EMAIL) return "admin";
  return user?.user_metadata?.role === "admin" ? "admin" : "cajero";
}

// Nombre de usuario para entrar (opcional): se guarda en
// user_metadata.username. Si no tiene, el login es solo por correo.
function usernameOf(user: { user_metadata?: any } | null): string | null {
  const u = String(user?.user_metadata?.username || "").trim().toLowerCase();
  return u || null;
}

// ¿El error es porque la tabla sales aún no tiene las columnas sold_by_*?
// En ese caso la venta se reintenta sin esas columnas y NO falla.
function isMissingSellerColumn(err: any): boolean {
  const m = String(err?.message || err || "").toLowerCase();
  return err?.code === "PGRST204" || (m.includes("sold_by") && (m.includes("column") || m.includes("schema cache")));
}

// Agrupa ventas por persona (nombre de usuario o correo): total y conteo,
// ordenadas por total vendido. Las ventas viejas sin registro quedan como
// "Sin registro".
function agruparVentasPorPersona(list: Sale[]): Array<[string, { total_cents: number; count: number }]> {
  const map = new Map<string, { total_cents: number; count: number }>();
  for (const s of list) {
    const key = s.sold_by_name || s.sold_by_email || "Sin registro";
    const cur = map.get(key) || { total_cents: 0, count: 0 };
    cur.total_cents += s.total_cents;
    cur.count += 1;
    map.set(key, cur);
  }
  return [...map.entries()].sort((a, b) => b[1].total_cents - a[1].total_cents);
}

// Cajero: Ventas, Catálogo, Gastos, Corte de caja y Reportes.
// Admin: todo lo anterior + Personalizar, Bitácora y Usuarios.
const BASE_TABS = ["Ventas", "Tickets", "Catálogo", "Gastos", "Corte de caja", "Reportes"] as const;
const ADMIN_TABS = [...BASE_TABS, "Personalizar", "Bitácora", "Usuarios"] as const;

export default function POS() {
  const [tab, setTab] = useState("Ventas");
  const [products, setProducts] = useState<Product[]>(SEED_PRODUCTS);
  const [settings, setSettings] = useState<any>(SEED_SETTINGS);
  // Tema visual: el diseño oscuro es el principal; solo si el tema guardado
  // en Personalizar es "claro" se respeta el tema claro.
  useEffect(() => { document.body.dataset.theme = settings.theme === "claro" ? "claro" : "oscuro"; }, [settings.theme]);
  const [sales, setSales] = useState<Sale[]>([]);
  // Día actual del equipo: se revisa cada minuto para que al llegar las
  // 12:00 AM los tickets, los gastos y el corte pasen solos al día nuevo
  // sin recargar la página.
  const [hoy, setHoy] = useState(() => localDay(new Date().toISOString()));
  useEffect(() => {
    const t = setInterval(() => setHoy(localDay(new Date().toISOString())), 60000);
    return () => clearInterval(t);
  }, []);
  // Fecha del reporte: por defecto hoy. Con null ("Todo") se ven todas las
  // ventas cargadas, como antes. Así los datos de prueba de otro día no se
  // mezclan con el cierre del día elegido.
  const [fechaReporte, setFechaReporte] = useState<string | null>(() => localDay(new Date().toISOString()));
  const [cuts, setCuts] = useState<Cut[]>([]);
  const [ticket, setTicket] = useState<Line[]>(() => cargarMesas()["mesa1"] || []);
  // Mesa activa y cuentas guardadas de las demás mesas (ver MESAS arriba).
  // El ticket en pantalla es siempre el de la mesa activa; al cambiar de
  // mesa se guarda el actual y se carga el de la mesa elegida.
  const [mesaActiva, setMesaActiva] = useState<MesaId>("mesa1");
  const [mesas, setMesas] = useState<Record<string, Line[]>>(() => cargarMesas());
  // Guardar las cuentas abiertas en este equipo cada vez que cambian.
  useEffect(() => {
    try { window.localStorage.setItem(MESAS_KEY, JSON.stringify(mesas)); } catch { /* localStorage lleno o bloqueado: las mesas solo viven en memoria */ }
  }, [mesas]);
  // Mantener guardado el ticket de la mesa activa mientras se le agregan
  // productos, para que no se pierda al recargar sin cambiar de mesa.
  // Cuando el ticket queda vacío no se borra aquí: lo borra cobrar().
  useEffect(() => {
    if (!ticket.length) return;
    setMesas((m) => ({ ...m, [mesaActiva]: ticket }));
  }, [ticket, mesaActiva]);
  const [pay, setPay] = useState("efectivo");
  const [cash, setCash] = useState("");
  const [customer, setCustomer] = useState("");
  const [msg, setMsg] = useState("");
  // Comprobante a imprimir: la venta que se acaba de cobrar (o la que se
  // reimprime desde el historial) + el efectivo recibido, si se conoce.
  // Imprimir no vuelve a guardar nada: la venta ya quedó registrada.
  const [printSale, setPrintSale] = useState<{ sale: Sale; cashCents: number | null } | null>(null);
  const [loading, setLoading] = useState(true);
  const [cajaAbierta, setCajaAbierta] = useState(false);
  const [fondo, setFondo] = useState(500);
  const [contado, setContado] = useState("");
  const [nuevo, setNuevo] = useState({ name: "", price: "", unit: "pieza", description: "" });
  // "Otros" con precio variable: cobro de artículos que no están en el
  // menú. No se agrega al catálogo ni a products: solo va al ticket de
  // esa venta, con product_id null en Supabase.
  const [showOtros, setShowOtros] = useState(false);
  const [otros, setOtros] = useState({ desc: "", amount: "", qty: "1" });
  // Cantidad elegida por producto antes de agregarlo al ticket: empieza
  // en 1, mínimo 1 y máximo 99. Solo para productos por pieza, litro u
  // orden; la barbacoa por kilo conserva sus atajos de ¼, ½ y 1 kg.
  const [pickQty, setPickQty] = useState<Record<string, number>>({});
  const [edit, setEdit] = useState<Record<string, { name: string; price: string; unit: string; description: string }>>({});
  // Login por persona (Supabase Auth) + bitácora de accesos (solo admin).
  const [user, setUser] = useState<SessionUser | null>(null);
  const [authChecked, setAuthChecked] = useState(false);
  const [loginEmail, setLoginEmail] = useState("");
  const [loginPass, setLoginPass] = useState("");
  const [loginError, setLoginError] = useState("");
  const [loginLoading, setLoginLoading] = useState(false);
  const [showRecovery, setShowRecovery] = useState(false);
  const [recoveryEmail, setRecoveryEmail] = useState("");
  const [recoveryMsg, setRecoveryMsg] = useState("");
  const [recoveryError, setRecoveryError] = useState("");
  const [recoveryLoading, setRecoveryLoading] = useState(false);
  const [logEntries, setLogEntries] = useState<AccessLog[]>([]);
  const [logStatus, setLogStatus] = useState<"idle" | "loading" | "ok" | "missing" | "error">("idle");
  // Gestión de usuarios (solo admin, vía /api/users con service_role).
  const [appUsers, setAppUsers] = useState<AppUser[]>([]);
  const [usersStatus, setUsersStatus] = useState<"idle" | "loading" | "ok" | "no-service-key" | "error">("idle");
  const [usersError, setUsersError] = useState("");
  const [usersBusy, setUsersBusy] = useState(false);
  const [nuevoUsuario, setNuevoUsuario] = useState({ email: "", password: "", role: "cajero", username: "" });
  const [editUsername, setEditUsername] = useState<Record<string, string>>({});
  // Restablecer contraseña por usuario: { pass, confirm } solo mientras
  // el formulario está abierto. La contraseña nueva nunca se muestra en
  // la lista ni se guarda en ningún lado; solo viaja a /api/users.
  const [resetPass, setResetPass] = useState<Record<string, { pass: string; confirm: string }>>({});
  // Gastos del día (salidas de caja). Sin stock ni inventario.
  const [expenses, setExpenses] = useState<Expense[]>([]);
  const [expenseStatus, setExpenseStatus] = useState<"idle" | "loading" | "ok" | "missing" | "error">("idle");
  const [gasto, setGasto] = useState({ description: "", amount: "", category: "Insumos" });
  // Modo sin internet: la cola offline vive en localStorage (clave
  // "elrodeo_offline_queue", ver lib/offline.ts) y sobrevive al cerrar y
  // reabrir el navegador. Los registros pendientes se muestran en Ventas /
  // Gastos / Corte marcados como "pendiente de sincronizar".
  const [online, setOnline] = useState(true);
  const [queue, setQueue] = useState<OfflineItem[]>([]);
  const [syncing, setSyncing] = useState(false);
  const syncingRef = useRef(false);
  // Instalar como app (PWA): el navegador avisa con "beforeinstallprompt"
  // cuando la app se puede instalar (Chrome/Android y Edge). En iPhone no
  // hay aviso: se instala desde Compartir → "Agregar a inicio".
  const [installEvent, setInstallEvent] = useState<BeforeInstallPromptEvent | null>(null);
  const [isStandalone, setIsStandalone] = useState(false);
  const [installMsg, setInstallMsg] = useState("");
  // Logo del negocio (Personalizar, solo admin): imagen subida por el admin,
  // guardada en settings.logo_url como data URL. Sin imagen, se muestra el
  // logo por defecto de EL RODEO (/icon.svg). Ya no hay opción de emoji.
  const [logoMsg, setLogoMsg] = useState("");

  const isAdmin = !!user && user.role === "admin";
  // Quién vendió: se guarda en cada venta (sold_by_email / sold_by_name
  // en Supabase). Nombre = @usuario si lo tiene, si no el correo.
  function soldBy(): { email: string | null; name: string | null } {
    if (!user) return { email: null, name: null };
    return { email: user.email, name: user.username ? `@${user.username}` : user.email };
  }
  const visibleTabs = (isAdmin ? ADMIN_TABS : BASE_TABS) as readonly string[];

  const total = ticket.reduce((s, l) => s + l.product.price_cents * l.qty, 0);
  const cambio = pay === "efectivo" && cash ? Math.max(0, Math.round(parseFloat(cash) * 100) - total) : 0;

  // Datos del negocio en este equipo (localStorage): así el logo y el nombre
// se siguen viendo sin internet, aunque Supabase no responda. La nube
// sigue siendo la fuente principal cuando hay señal.
const SETTINGS_CACHE_KEY = "elrodeo_settings";

function guardarSettingsLocal(s: any) {
  try {
    if (typeof window !== "undefined") window.localStorage.setItem(SETTINGS_CACHE_KEY, JSON.stringify(s));
  } catch { /* localStorage lleno o bloqueado: el logo solo vive en la nube */ }
}

function cargarSettingsLocal(): any | null {
  try {
    if (typeof window === "undefined") return null;
    const raw = window.localStorage.getItem(SETTINGS_CACHE_KEY);
    return raw ? JSON.parse(raw) : null;
  } catch { return null; }
}

async function load() {
    setLoading(true);
    // Sin internet, los datos del negocio (incluido el logo) se restauran
    // desde este equipo; con internet, Supabase los actualiza enseguida.
    const cachedSettings = cargarSettingsLocal();
    if (cachedSettings) setSettings({ ...SEED_SETTINGS, ...cachedSettings });
    if (supabase) {
      const { data: prods } = await supabase.from("products").select("*").order("name");
      if (prods?.length) setProducts(prods.map((p: any) => ({ ...p, stock: 0, min_stock: 0 })));
      const { data: sett } = await supabase.from("settings").select("*").limit(1).maybeSingle();
      if (sett) { setSettings({ ...SEED_SETTINGS, ...sett }); guardarSettingsLocal({ ...SEED_SETTINGS, ...sett }); }
      const { data: s } = await supabase.from("sales").select("*, sale_items(product_name, quantity, subtotal_cents)").order("created_at", { ascending: false }).limit(200);
      if (s) setSales(s.map((x: any) => ({ ...x, items: x.sale_items })));
      const { data: c } = await supabase.from("cash_cuts").select("*").order("created_at", { ascending: false }).limit(20);
      if (c) setCuts(c);
      // Gastos: tolerante si la tabla expenses aún no existe en Supabase.
      setExpenseStatus("loading");
      const { data: ex, error: exErr } = await supabase.from("expenses")
        .select("id, description, amount_cents, category, created_at")
        .order("created_at", { ascending: false }).limit(100);
      if (exErr) {
        console.warn("No se pudieron leer los gastos:", exErr.message);
        setExpenseStatus(exErr.message.includes("expenses") ? "missing" : "error");
        setExpenses([]);
      } else {
        setExpenses((ex || []) as Expense[]);
        setExpenseStatus("ok");
      }
    }
    setLoading(false);
    // Los pendientes offline se restauran encima de los datos de Supabase.
    restorePending();
    // Con internet, intenta sincronizar la cola pendiente al cargar.
    if (typeof navigator === "undefined" || navigator.onLine !== false) void syncQueue();
  }
  // --- Modo sin internet ---
  // Restaura los pendientes de la cola (localStorage) dentro del estado en
  // pantalla, para que las ventas/gastos/cortes offline se vean en Ventas,
  // Gastos y Corte aunque se haya cerrado y reabierto el navegador. Los
  // pendientes se agregan al principio y no duplican nada de Supabase (su
  // id es el tempId, distinto de cualquier uuid de Supabase).
  function restorePending() {
    const q = loadQueue();
    setQueue(q);
    if (!q.length) return;
    const pendingSales: Sale[] = q
      .filter((x): x is Extract<OfflineItem, { kind: "sale" }> => x.kind === "sale")
      .map((x) => ({
        id: x.tempId, folio: null, total_cents: x.total_cents, payment_method: x.payment_method,
        created_at: x.created_at, pending: true,
        sold_by_email: x.sold_by_email ?? null, sold_by_name: x.sold_by_name ?? null,
        items: x.items.map((i) => ({ product_name: i.product_name, quantity: i.quantity, subtotal_cents: i.subtotal_cents })),
      }));
    const pendingExpenses: Expense[] = q
      .filter((x): x is Extract<OfflineItem, { kind: "expense" }> => x.kind === "expense")
      .map((x) => ({
        id: x.tempId, description: x.description, amount_cents: x.amount_cents, category: x.category,
        created_at: x.created_at, pending: true,
      }));
    const pendingCuts: Cut[] = q
      .filter((x): x is Extract<OfflineItem, { kind: "cut" }> => x.kind === "cut")
      .map((x) => ({
        id: x.tempId, opening_cents: x.opening_cents, expected_cents: x.expected_cents, counted_cents: x.counted_cents,
        difference_cents: x.difference_cents, created_at: x.created_at, status: x.status, pending: true,
      }));
    if (pendingSales.length) setSales((s) => [...pendingSales, ...s.filter((y) => !pendingSales.some((p) => p.id === y.id))]);
    if (pendingExpenses.length) setExpenses((e) => [...pendingExpenses, ...e.filter((y) => !pendingExpenses.some((p) => p.id === y.id))]);
    if (pendingCuts.length) setCuts((c) => [...pendingCuts, ...c.filter((y) => !pendingCuts.some((p) => p.id === y.id))]);
  }
  // Sincronización: envía la cola a Supabase en orden, uno por uno. Cada
  // registro se quita de la cola SOLO cuando Supabase confirma el insert;
  // si uno falla (sigue sin internet u otro error), se queda en cola y la
  // sincronización se detiene ahí para no alterar el orden.
  // Regla de folios: la venta offline NO tiene folio en pantalla
  // ("Pendiente"); el folio definitivo se asigna AQUÍ, en el momento de
  // sincronizar, leyendo el folio máximo real de Supabase y sumando 1, y
  // se vuelve a leer antes de cada venta por si otra terminal vendió
  // mientras tanto. Así nunca chocan dos ventas con el mismo folio.
  async function syncQueue() {
    if (!supabase || syncingRef.current) return;
    const q = loadQueue();
    if (!q.length) { setQueue([]); return; }
    if (typeof navigator !== "undefined" && navigator.onLine === false) return;
    syncingRef.current = true;
    setSyncing(true);
    let synced = 0;
    let failed = false;
    for (const item of q) {
      try {
        if (item.kind === "sale") {
          const { data: maxRow } = await supabase.from("sales").select("folio").order("folio", { ascending: false }).limit(1).maybeSingle();
          const folio = (maxRow?.folio || 0) + 1;
          // Quién vendió: viene en la cola offline. Si la tabla sales aún
          // no tiene las columnas sold_by_*, se reintenta sin ellas y la
          // venta igual se guarda (sin el vendedor).
          const baseSale = {
            folio, total_cents: item.total_cents, payment_method: item.payment_method,
            customer_name: item.customer_name, notes: item.notes ?? null, status: "completada",
          };
          let ins = await supabase.from("sales").insert({
            ...baseSale, sold_by_email: item.sold_by_email ?? null, sold_by_name: item.sold_by_name ?? null,
          }).select("id").single();
          let sellerSaved = true;
          if (ins.error && isMissingSellerColumn(ins.error)) {
            sellerSaved = false;
            ins = await supabase.from("sales").insert(baseSale).select("id").single();
          }
          if (ins.error) throw ins.error;
          const saleId = ins.data.id;
          const { error: itemsErr } = await supabase.from("sale_items").insert(item.items.map((i) => ({
            sale_id: saleId, product_id: i.product_id, product_name: i.product_name,
            quantity: i.quantity, price_cents: i.price_cents, subtotal_cents: i.subtotal_cents,
          })));
          if (itemsErr) {
            // Borra la venta huérfana para que el reintento no la duplique.
            await supabase.from("sales").delete().eq("id", saleId);
            throw itemsErr;
          }
          setSales((s) => s.map((y) => (y.id === item.tempId ? { ...y, id: saleId, folio, pending: false, sold_by_email: sellerSaved ? item.sold_by_email ?? null : null, sold_by_name: sellerSaved ? item.sold_by_name ?? null : null } : y)));
        } else if (item.kind === "expense") {
          const { data, error } = await supabase.from("expenses").insert({
            description: item.description, amount_cents: item.amount_cents, category: item.category,
          }).select("id").single();
          if (error) throw error;
          setExpenses((e) => e.map((y) => (y.id === item.tempId ? { ...y, id: data.id, pending: false } : y)));
        } else {
          const { data, error } = await supabase.from("cash_cuts").insert({
            opening_cents: item.opening_cents, expected_cents: item.expected_cents, counted_cents: item.counted_cents,
            difference_cents: item.difference_cents, status: item.status, notes: null,
          }).select("id").single();
          if (error) throw error;
          setCuts((c) => c.map((y) => (y.id === item.tempId ? { ...y, id: data.id, pending: false } : y)));
        }
        setQueue(removeOffline(item.tempId));
        synced++;
      } catch (e) {
        failed = true;
        console.warn("No se pudo sincronizar un registro offline:", e);
        break;
      }
    }
    syncingRef.current = false;
    setSyncing(false);
    const remaining = loadQueue().length;
    if (synced > 0 && remaining === 0) setMsg(`✓ Se sincronizaron ${synced} ${synced === 1 ? "registro" : "registros"} pendientes: ya están guardados en Supabase.`);
    else if (synced > 0) setMsg(`Se sincronizaron ${synced} registros. Quedan ${remaining} pendientes: se reintentan solos al volver la señal.`);
    else if (failed) setMsg("No se pudo sincronizar todavía: los registros siguen guardados en este equipo y se reintentan solos al volver la señal.");
  }
  // Registra un acceso en access_log. Si la tabla aún no existe (o el insert
  // falla por cualquier motivo), NO bloquea el login/logout: solo avisa en
  // consola. La tabla se crea en Supabase con el SQL de README.md.
  async function logAccess(u: SessionUser, action: "login" | "logout") {
    if (!supabase) return;
    try {
      const { error } = await supabase.from("access_log").insert({
        user_id: u.id, user_email: u.email, action,
      });
      if (error) console.warn("Bitácora no registrada:", error.message);
    } catch (e) {
      console.warn("Bitácora no registrada:", e);
    }
  }

  async function cargarBitacora() {
    if (!supabase) return;
    setLogStatus("loading");
    const { data, error } = await supabase.from("access_log")
      .select("id, user_id, user_email, action, created_at")
      .order("created_at", { ascending: false }).limit(100);
    if (error) {
      // Tabla inexistente (PGRST205 / 42P01) u otro error de lectura.
      console.warn("No se pudo leer la bitácora:", error.message);
      setLogStatus(error.message.includes("access_log") ? "missing" : "error");
      setLogEntries([]);
    } else {
      setLogEntries((data || []) as AccessLog[]);
      setLogStatus("ok");
    }
  }

  // Gestión de usuarios vía /api/users (server-side, llave service_role).
  // El navegador nunca ve la llave: solo manda el access token de la sesión
  // como Bearer y la ruta verifica que quien llama sea admin.
  async function usersApi(method: string, body?: any) {
    if (!supabase) throw new Error("Supabase no está conectado.");
    const { data } = await supabase.auth.getSession();
    const token = data.session?.access_token;
    if (!token) throw new Error("Tu sesión expiró. Vuelve a entrar.");
    const res = await fetch("/api/users", {
      method,
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: body ? JSON.stringify(body) : undefined,
    });
    const json = await res.json().catch(() => ({}));
    if (!res.ok) {
      const err: any = new Error(json.message || json.error || "Error del servidor.");
      err.code = json.code || json.error;
      err.status = res.status;
      throw err;
    }
    return json;
  }

  async function cargarUsuarios() {
    setUsersStatus("loading");
    setUsersError("");
    try {
      const json = await usersApi("GET");
      setAppUsers((json.users || []) as AppUser[]);
      setUsersStatus("ok");
    } catch (e: any) {
      if (e.code === "SERVICE_ROLE_MISSING" || e.status === 503) setUsersStatus("no-service-key");
      else { setUsersStatus("error"); setUsersError(e.message || "No se pudieron cargar los usuarios."); }
    }
  }

  // El correo es opcional: basta el correo o el nombre de usuario (al
  // menos uno de los dos). Sin correo, la API crea el acceso solo con
  // el usuario y una contraseña (correo interno sintético).
  async function crearUsuario() {
    const email = nuevoUsuario.email.trim().toLowerCase();
    const username = nuevoUsuario.username.trim().toLowerCase();
    if (!email && !username) { setUsersError("Escribe el correo o el nombre de usuario del nuevo usuario (al menos uno de los dos)."); return; }
    if (!nuevoUsuario.password) { setUsersError("Escribe la contraseña del nuevo usuario."); return; }
    const rol = nuevoUsuario.role;
    setUsersBusy(true); setUsersError("");
    try {
      await usersApi("POST", { email: email || undefined, password: nuevoUsuario.password, role: rol, username: username || undefined });
      setNuevoUsuario({ email: "", password: "", role: "cajero", username: "" });
      await cargarUsuarios();
      setMsg(username ? `Usuario @${username} creado con rol ${rol === "admin" ? "admin" : "cajero"}. Ya puede entrar al POS con su usuario y contraseña.` : `Usuario ${email} creado con rol ${rol === "admin" ? "admin" : "cajero"}. Ya puede entrar al POS.`);
    } catch (e: any) {
      setUsersError(e.message || "No se pudo crear el usuario.");
    } finally { setUsersBusy(false); }
  }

  // Asigna o cambia el nombre de usuario de una cuenta (también la propia
  // y la del admin principal: es solo un alias para entrar, no un permiso).
  // Dejar el campo vacío quita el usuario y el login queda solo por correo.
  async function guardarUsuario(u: AppUser) {
    const username = (editUsername[u.id] ?? u.username ?? "").trim().toLowerCase();
    if (username && !/^[a-zA-Z0-9._]{3,}$/.test(username)) {
      setUsersError("El nombre de usuario debe tener al menos 3 caracteres y solo puede usar letras, números, guion bajo (_) y punto (.), sin espacios.");
      return;
    }
    setUsersBusy(true); setUsersError("");
    try {
      await usersApi("PATCH", { id: u.id, username });
      // Si cambió su propio usuario, el header se actualiza solo.
      if (u.id === user?.id) setUser((cur) => (cur ? { ...cur, username: username || null } : cur));
      setEditUsername((v) => { const n = { ...v }; delete n[u.id]; return n; });
      await cargarUsuarios();
      const quien = u.username ? `@${u.username}` : (u.email || "este usuario");
      setMsg(username ? `Nombre de usuario de ${quien} cambiado a @${username}.` : `Nombre de usuario de ${quien} quitado: ahora entra solo con su correo.`);
    } catch (e: any) {
      setUsersError(e.message || "No se pudo cambiar el nombre de usuario.");
    } finally { setUsersBusy(false); }
  }

  async function cambiarRolUsuario(u: AppUser, role: "admin" | "cajero") {
    if (u.role === role) return;
    setUsersBusy(true); setUsersError("");
    try {
      await usersApi("PATCH", { id: u.id, role });
      await cargarUsuarios();
      setMsg(`Rol de ${u.email || "usuario"} cambiado a ${role}.`);
    } catch (e: any) {
      setUsersError(e.message || "No se pudo cambiar el rol.");
    } finally { setUsersBusy(false); }
  }

  async function toggleBloqueoUsuario(u: AppUser) {
    const bloqueado = !!u.banned_until && new Date(u.banned_until) > new Date();
    if (!window.confirm(bloqueado
      ? `¿Activar el acceso de ${u.email || "este usuario"}? Volverá a poder entrar al POS.`
      : `¿Desactivar el acceso de ${u.email || "este usuario"}? Ya no podrá entrar al POS hasta que lo actives de nuevo.`)) return;
    setUsersBusy(true); setUsersError("");
    try {
      await usersApi("PATCH", { id: u.id, banned: !bloqueado });
      await cargarUsuarios();
      setMsg(bloqueado ? `${u.email} activado.` : `${u.email} desactivado: ya no puede entrar al POS.`);
    } catch (e: any) {
      setUsersError(e.message || `No se pudo ${bloqueado ? "activar" : "desactivar"} al usuario.`);
    } finally { setUsersBusy(false); }
  }

  async function eliminarUsuario(u: AppUser) {
    if (!window.confirm(`¿Eliminar definitivamente al usuario ${u.email || ""}? Esta acción no se puede deshacer.`)) return;
    setUsersBusy(true); setUsersError("");
    try {
      await usersApi("DELETE", { id: u.id });
      await cargarUsuarios();
      setMsg(`Usuario ${u.email} eliminado.`);
    } catch (e: any) {
      setUsersError(e.message || "No se pudo eliminar el usuario.");
    } finally { setUsersBusy(false); }
  }

  // Restablecer la contraseña olvidada de un usuario (solo admin, nunca
  // la propia cuenta ni la del admin principal: eso lo bloquea también
  // la ruta). El usuario entra de inmediato con la contraseña nueva;
  // si estaba desactivado, sigue desactivado.
  async function restablecerContrasena(u: AppUser) {
    const f = resetPass[u.id] || { pass: "", confirm: "" };
    if (f.pass.length < 6) { setUsersError("La nueva contraseña debe tener al menos 6 caracteres."); return; }
    if (f.pass !== f.confirm) { setUsersError("Las contraseñas no coinciden. Escríbelas igual en los dos campos."); return; }
    const quien = u.username ? `@${u.username}` : (u.email || "este usuario");
    if (!window.confirm(`¿Restablecer la contraseña de ${quien}? La contraseña anterior dejará de funcionar de inmediato.`)) return;
    setUsersBusy(true); setUsersError("");
    try {
      await usersApi("PATCH", { id: u.id, action: "reset_password", password: f.pass });
      setResetPass((v) => { const n = { ...v }; delete n[u.id]; return n; });
      setMsg(`Contraseña de ${quien} restablecida. Ya puede entrar con su usuario o correo y la contraseña nueva.`);
    } catch (e: any) {
      setUsersError(e.message || "No se pudo restablecer la contraseña.");
    } finally { setUsersBusy(false); }
  }

  // Entrar con correo o con nombre de usuario + contraseña. Si lo que se
  // escribe lleva @, se usa directo como correo. Si no, se resuelve el
  // usuario a su correo con GET /api/users?username= (la ruta devuelve
  // SOLO el correo y el mismo error genérico si no existe, para no revelar
  // si un usuario existe). La contraseña nunca viaja a esa ruta.
  async function entrar() {
    if (!supabase) { setLoginError("Supabase no está conectado: falta la llave anon en Cloudflare."); return; }
    if (!loginEmail.trim() || !loginPass) { setLoginError("Escribe tu correo o nombre de usuario y tu contraseña."); return; }
    setLoginLoading(true);
    setLoginError("");
    let email = loginEmail.trim();
    if (!email.includes("@")) {
      const username = email.toLowerCase();
      if (!/^[a-z0-9._]{3,}$/.test(username)) {
        setLoginLoading(false);
        setLoginError("Correo, nombre de usuario o contraseña incorrectos. Revisa tus datos e inténtalo de nuevo.");
        return;
      }
      try {
        const res = await fetch(`/api/users?username=${encodeURIComponent(username)}`);
        const json = await res.json().catch(() => ({}));
        if (!res.ok || !json.email) throw new Error(json.message || "");
        email = String(json.email);
      } catch {
        setLoginLoading(false);
        setLoginError("Correo, nombre de usuario o contraseña incorrectos. Revisa tus datos e inténtalo de nuevo.");
        return;
      }
    }
    const { data, error } = await supabase.auth.signInWithPassword({
      email, password: loginPass,
    });
    setLoginLoading(false);
    if (error || !data.user?.email) {
      setLoginError(
        error?.message === "Invalid login credentials"
          ? "Correo, nombre de usuario o contraseña incorrectos. Revisa tus datos e inténtalo de nuevo."
          : error?.message === "Email not confirmed"
            ? "Tu correo aún no está confirmado. Revisa tu bandeja de entrada."
            : "No se pudo entrar: " + (error?.message || "inténtalo de nuevo."),
      );
      return;
    }
    const u: SessionUser = { id: data.user.id, email: data.user.email, role: roleOf(data.user, data.user.email), username: usernameOf(data.user) };
    setUser(u);
    setLoginPass("");
    await logAccess(u, "login");
    if (u.role === "admin") await cargarBitacora();
  }

  // Recuperación de contraseña por correo (antes de entrar): Supabase
  // manda un enlace a /reset-password. El mensaje de éxito es genérico
  // a propósito: no revela si el correo tiene cuenta. Los usuarios que
  // entran solo con nombre de usuario (correo interno @elrodeo.local)
  // no reciben correo: ellos piden su nueva contraseña al admin.
  async function pedirRecuperacion() {
    if (!supabase) { setRecoveryError("Supabase no está conectado: falta la llave anon en Cloudflare."); return; }
    const email = recoveryEmail.trim().toLowerCase();
    if (!email.includes("@") || email.includes(" ") || email.length < 5) {
      setRecoveryError("Escribe un correo válido, por ejemplo tu@correo.com.");
      return;
    }
    setRecoveryLoading(true);
    setRecoveryError("");
    setRecoveryMsg("");
    // La redirección usa el dominio actual (window.location.origin), así
    // funciona igual en Vercel y en Cloudflare Pages. Esa URL completa
    // (.../reset-password) debe estar agregada en Supabase Auth →
    // URL Configuration → Redirect URLs.
    const { error } = await supabase.auth.resetPasswordForEmail(email, {
      redirectTo: window.location.origin + "/reset-password",
    });
    setRecoveryLoading(false);
    if (error) {
      setRecoveryError("No se pudo enviar el enlace: " + error.message);
      return;
    }
    setRecoveryMsg("Si ese correo tiene cuenta, te enviamos un enlace para restablecer tu contraseña. Revisa tu bandeja de entrada (y el spam).");
  }

  async function salir() {
    if (user) await logAccess(user, "logout");
    if (supabase) await supabase.auth.signOut();
    setUser(null);
    setLogEntries([]);
    setLogStatus("idle");
    setTab("Ventas");
    setTicket([]);
  }

  useEffect(() => {
    // Sesión persistente: supabase-js guarda la sesión en el navegador y
    // la restaura al volver a abrir el POS. Restaurar sesión NO registra
    // un login en la bitácora; solo el inicio de sesión explícito lo hace.
    (async () => {
      if (supabase) {
        const { data } = await supabase.auth.getSession();
        const s = data.session?.user;
        if (s?.email) {
          const u: SessionUser = { id: s.id, email: s.email, role: roleOf(s, s.email), username: usernameOf(s) };
          setUser(u);
          if (u.role === "admin") await cargarBitacora();
        }
      }
      setAuthChecked(true);
    })();
  }, []);
  useEffect(() => { if (user) load(); }, [user]);
  // Detección de conexión: navigator.onLine + eventos online/offline.
  // Al volver la señal se intenta sincronizar la cola automáticamente.
  useEffect(() => {
    if (typeof navigator !== "undefined") setOnline(navigator.onLine);
    setQueue(loadQueue());
    const onOnline = () => { setOnline(true); void syncQueue(); };
    const onOffline = () => setOnline(false);
    window.addEventListener("online", onOnline);
    window.addEventListener("offline", onOffline);
    return () => {
      window.removeEventListener("online", onOnline);
      window.removeEventListener("offline", onOffline);
    };
  }, []);
  // Instalar como app (PWA): guarda el evento del navegador para ofrecer
  // "Instalar app" desde el header y desde Personalizar. Detecta si la app
  // ya está instalada (se abrió en modo standalone, sin barra del navegador).
  useEffect(() => {
    if (typeof window === "undefined") return;
    const standalone =
      window.matchMedia("(display-mode: standalone)").matches ||
      (window.navigator as any).standalone === true;
    setIsStandalone(standalone);
    const onPrompt = (e: Event) => {
      e.preventDefault();
      setInstallEvent(e as BeforeInstallPromptEvent);
    };
    const onInstalled = () => {
      setIsStandalone(true);
      setInstallEvent(null);
      setInstallMsg("✅ App instalada. Ya puedes abrir el POS desde tu pantalla principal, con o sin internet.");
    };
    window.addEventListener("beforeinstallprompt", onPrompt);
    window.addEventListener("appinstalled", onInstalled);
    return () => {
      window.removeEventListener("beforeinstallprompt", onPrompt);
      window.removeEventListener("appinstalled", onInstalled);
    };
  }, []);

  async function instalarApp() {
    if (!installEvent) return;
    try {
      await installEvent.prompt();
      const choice = await installEvent.userChoice;
      if (choice.outcome === "accepted") {
        setInstallMsg("Instalando app…");
      } else {
        setInstallMsg("Instalación cancelada. Puedes intentarlo de nuevo cuando quieras.");
      }
    } catch {
      setInstallMsg("No se pudo abrir la instalación. Inténtalo desde el menú del navegador: “Instalar app” o “Agregar a pantalla principal”.");
    }
    setInstallEvent(null);
  }
  // Si el usuario pierde acceso a la pestaña actual (por ejemplo, el admin
  // le cambió el rol a cajero), se le regresa a Ventas.
  useEffect(() => {
    if (!visibleTabs.includes(tab)) setTab("Ventas");
  }, [isAdmin, tab]);
  // La lista de usuarios se carga al abrir la pestaña Usuarios (solo admin).
  useEffect(() => { if (tab === "Usuarios" && isAdmin) cargarUsuarios(); }, [tab, isAdmin]);
  // Al terminar de imprimir (o cancelar el diálogo de imprimir), se cierra
  // el comprobante y el POS queda listo para la siguiente venta.
  useEffect(() => {
    const cerrar = () => setPrintSale(null);
    window.addEventListener("afterprint", cerrar);
    return () => window.removeEventListener("afterprint", cerrar);
  }, []);

  function addToTicket(p: Product, qty: number) {
    setPrintSale(null); // Nueva venta: se cierra el comprobante anterior.
    setTicket((t) => {
      const i = t.findIndex((l) => l.product.id === p.id);
      if (i >= 0) { const n = [...t]; n[i] = { ...n[i], qty: n[i].qty + qty }; return n; }
      return [...t, { product: p, qty }];
    });
  }

  // Ajustar la cantidad de un renglón del ticket: − y + (paso de 0.25
  // para la barbacoa por kilo, 1 para los demás). Al bajar a 0 el
  // renglón se quita. El subtotal y el total se recalculan solos.
  function ajustarTicket(i: number, delta: number) {
    setTicket((t) => {
      const l = t[i];
      if (!l) return t;
      const step = l.product.unit === "kg" ? 0.25 : 1;
      const qty = Math.round((l.qty + delta * step) * 100) / 100;
      if (qty <= 0) return t.filter((_, j) => j !== i);
      const n = [...t]; n[i] = { ...l, qty }; return n;
    });
  }

  // Cambiar de mesa: el ticket actual ya quedó guardado en su mesa (ver el
  // efecto de arriba), así que solo se carga el de la mesa elegida. La
  // cuenta de una mesa se puede seguir editando: al volver a ella se le
  // pueden agregar más productos antes de cobrarla.
  function cambiarMesa(id: MesaId) {
    if (id === mesaActiva) return;
    setPrintSale(null); // Nueva cuenta: se cierra el comprobante anterior.
    setMesaActiva(id);
    setTicket(mesas[id] || []);
  }

  // Vaciar la cuenta de la mesa activa después de cobrarla.
  function limpiarMesaActiva() {
    setMesas((m) => { const n = { ...m }; delete n[mesaActiva]; return n; });
  }

  // "Otros" con precio variable: se agrega al ticket como renglón
  // "Otros" (o "Otros: <descripción>") con el monto escrito. Cada vez
  // es un renglón nuevo (id único), así se puede cobrar varias veces en
  // el mismo ticket con montos distintos. No toca el catálogo.
  function agregarOtros() {
    const amountCents = Math.round(parseFloat(otros.amount || "0") * 100);
    const qty = parseFloat(otros.qty || "1");
    if (!otros.amount.trim() || isNaN(amountCents) || amountCents <= 0) { setMsg("Para cobrar \"Otros\" escribe un monto válido mayor a $0."); return; }
    if (!otros.qty.trim() || isNaN(qty) || qty <= 0) { setMsg("Para cobrar \"Otros\" escribe una cantidad válida mayor a 0."); return; }
    const desc = otros.desc.trim();
    const prod: Product = { id: "seed-otros-" + crypto.randomUUID(), name: desc ? `Otros: ${desc}` : "Otros", price_cents: amountCents, unit: "", category: "Otros", description: desc, stock: 0, min_stock: 0, active: true };
    addToTicket(prod, qty);
    setOtros({ desc: "", amount: "", qty: "1" });
    setShowOtros(false);
  }

  async function cobrar() {
    if (!ticket.length) return;
    // Folio: solo de las ventas YA sincronizadas (sin pendientes, que aún
    // no tienen folio). El folio definitivo de una venta offline se asigna
    // al sincronizar (ver syncQueue).
    const syncedSales = sales.filter((s) => !s.pending);
    const folio = (syncedSales.length ? Math.max(...syncedSales.map((s) => s.folio || 0)) : 0) + 1;
    const itemsPayload = ticket.map((l) => ({
      product_id: l.product.id.startsWith("seed-") ? null : l.product.id, // uuid real o null si es semilla
      product_name: l.product.name, quantity: l.qty,
      price_cents: l.product.price_cents, subtotal_cents: Math.round(l.product.price_cents * l.qty),
    }));
    const tempId = crypto.randomUUID();
    const createdAt = new Date().toISOString();
    const itemsForState = itemsPayload.map((i) => ({ product_name: i.product_name, quantity: i.quantity, subtotal_cents: i.subtotal_cents }));
    // Quién vendió: correo de la sesión y @usuario si lo tiene.
    const seller = soldBy();
    // Mesa de la que sale esta venta: se guarda en sales.notes para
    // mostrarla en la pantalla de Tickets y en el comprobante.
    const mesaNota = mesaLabel(mesaActiva);
    // Efectivo recibido (para el ticket). Se captura aquí porque al final
    // del cobro se vacían el ticket y el campo de efectivo.
    const cashCents = pay === "efectivo" && cash ? Math.round(parseFloat(cash) * 100) : null;
    // Sin internet: la venta va a la cola offline con folio pendiente y se
    // muestra marcada como tal. Se sincroniza sola al volver la señal.
    if (supabase && (!online || (typeof navigator !== "undefined" && navigator.onLine === false))) {
      const sale: Sale = { id: tempId, folio: null, total_cents: total, payment_method: pay, created_at: createdAt, notes: mesaNota, pending: true, sold_by_email: seller.email, sold_by_name: seller.name, items: itemsForState };
      setSales((s) => [sale, ...s]);
      setQueue(enqueueOffline({ kind: "sale", tempId, total_cents: total, payment_method: pay, customer_name: customer || null, created_at: createdAt, notes: mesaNota, sold_by_email: seller.email, sold_by_name: seller.name, items: itemsPayload }));
      setMsg(`Venta por ${fmt(total)} guardada sin internet: queda pendiente en este equipo y se sincroniza sola al volver la señal.`);
      setTicket([]); limpiarMesaActiva(); setCash(""); setCustomer("");
      setPrintSale({ sale, cashCents });
      return;
    }
    const sale: Sale = { id: tempId, folio, total_cents: total, payment_method: pay, created_at: createdAt, notes: mesaNota, sold_by_email: seller.email, sold_by_name: seller.name, items: itemsForState };
    // Comprobante que se muestra al final del cobro. Si la red se cae a
    // mitad del cobro, la venta queda pendiente y sin folio.
    let printData: Sale = sale;
    setSales((s) => [sale, ...s]);
    if (supabase) {
      // Nunca se envía el id local como uuid: Supabase genera el uuid de la venta.
      // Si la tabla sales aún no tiene las columnas sold_by_*, se reintenta
      // sin ellas y la venta igual se guarda (sin el vendedor).
      const baseSale = {
        folio, total_cents: total, payment_method: pay,
        customer_name: customer || null, notes: mesaNota, status: "completada",
      };
      let ins = await supabase.from("sales").insert({
        ...baseSale, sold_by_email: seller.email, sold_by_name: seller.name,
      }).select("id").single();
      let sellerSaved = true;
      if (ins.error && isMissingSellerColumn(ins.error)) {
        sellerSaved = false;
        ins = await supabase.from("sales").insert(baseSale).select("id").single();
      }
      const { data: inserted, error } = ins;
      if (error) {
        if (isNetworkError(error)) {
          // Se cayó la red a mitad del cobro: a la cola, sin folio aún.
          setSales((s) => s.map((y) => (y.id === tempId ? { ...y, folio: null, pending: true } : y)));
          setQueue(enqueueOffline({ kind: "sale", tempId, total_cents: total, payment_method: pay, customer_name: customer || null, created_at: createdAt, notes: mesaNota, sold_by_email: seller.email, sold_by_name: seller.name, items: itemsPayload }));
          setMsg(`Venta por ${fmt(total)} guardada sin internet: queda pendiente en este equipo y se sincroniza sola al volver la señal.`);
          printData = { ...sale, folio: null, pending: true };
        } else {
          setMsg("Venta guardada en pantalla, pero Supabase respondió: " + error.message);
        }
      } else {
        const saleId = inserted.id; // uuid real de Supabase
        const items = itemsPayload.map((i) => ({ sale_id: saleId, ...i }));
        await supabase.from("sale_items").insert(items);
        setSales((s) => s.map((y) => (y.id === tempId ? { ...y, id: saleId, sold_by_email: sellerSaved ? seller.email : null, sold_by_name: sellerSaved ? seller.name : null } : y)));
        setMsg(`Venta #${folio} por ${fmt(total)} guardada en Supabase.`);
      }
    } else {
      setMsg(`Venta #${folio} por ${fmt(total)} registrada en pantalla. Conecta la llave anon de Supabase para guardarla en la nube.`);
    }
    setTicket([]); limpiarMesaActiva(); setCash(""); setCustomer("");
    setPrintSale({ sale: printData, cashCents });
  }

  // Método de pago en español para el ticket.
  function metodoPago(m: string) {
    return m === "tarjeta" ? "Tarjeta" : m === "transferencia" ? "Transferencia" : "Efectivo";
  }

  // Reimprimir el ticket de una venta del historial. No vuelve a guardar
  // nada: solo muestra el comprobante con los renglones ya guardados. El
  // efectivo recibido no se guarda en la venta, así que en la reimpresión
  // no se muestran recibido ni cambio.
  function reimprimir(s: Sale) {
    if (!s.items || !s.items.length) {
      setMsg("Esta venta no tiene renglones guardados, no se puede imprimir su ticket.");
      return;
    }
    setPrintSale({ sale: s, cashCents: null });
  }

  // Catálogo: agregar, editar y quitar productos del menú. Sin stock.
  async function agregarProducto() {
    const price = Math.round(parseFloat(nuevo.price || "0") * 100);
    if (!nuevo.name.trim() || !price) { setMsg("Para agregar al menú escribe el nombre y el precio."); return; }
    const prod: Product = { id: "seed-" + crypto.randomUUID(), name: nuevo.name.trim(), price_cents: price, unit: nuevo.unit, category: "", description: nuevo.description.trim(), stock: 0, min_stock: 0, active: true };
    setProducts((ps) => [...ps, prod].sort((a, b) => a.name.localeCompare(b.name)));
    setNuevo({ name: "", price: "", unit: "pieza", description: "" });
    if (supabase) {
      const { data, error } = await supabase.from("products").insert({ name: prod.name, price_cents: price, unit: prod.unit, category: "", description: prod.description, active: true }).select("id").single();
      if (error) setMsg("Se agregó en pantalla, pero Supabase respondió: " + error.message);
      else { setProducts((ps) => ps.map((p) => (p.id === prod.id ? { ...p, id: data.id } : p))); setMsg(`"${prod.name}" agregado al menú.`); }
    } else setMsg(`"${prod.name}" agregado al menú en pantalla. Conecta Supabase para guardarlo en la nube.`);
  }

  async function guardarEdicion(p: Product) {
    const e = edit[p.id]; if (!e) return;
    const price = Math.round(parseFloat(e.price || "0") * 100);
    if (!e.name.trim() || !price) { setMsg("El nombre y el precio no pueden quedar vacíos."); return; }
    const upd = { ...p, name: e.name.trim(), price_cents: price, unit: e.unit, description: e.description.trim() };
    setProducts((ps) => ps.map((x) => (x.id === p.id ? upd : x)));
    setEdit((v) => { const n = { ...v }; delete n[p.id]; return n; });
    if (supabase && !p.id.startsWith("seed-")) {
      const { error } = await supabase.from("products").update({ name: upd.name, price_cents: price, unit: upd.unit, description: upd.description }).eq("id", p.id);
      setMsg(error ? "No se pudo guardar en Supabase: " + error.message : `"${upd.name}" actualizado en el menú.`);
    } else setMsg(`"${upd.name}" actualizado en pantalla.`);
  }

  async function toggleActivo(p: Product) {
    const active = !p.active;
    setProducts((ps) => ps.map((x) => (x.id === p.id ? { ...x, active } : x)));
    if (supabase && !p.id.startsWith("seed-")) {
      const { error } = await supabase.from("products").update({ active }).eq("id", p.id);
      setMsg(error ? "No se pudo guardar en Supabase: " + error.message : active ? `"${p.name}" vuelve a estar en el menú.` : `"${p.name}" quitado del menú.`);
    } else setMsg(active ? `"${p.name}" vuelve a estar en el menú.` : `"${p.name}" quitado del menú.`);
  }

  // Gastos del día: se guardan en Supabase (tabla expenses). Si la tabla
  // aún no existe, se guardan solo en pantalla y se avisa con claridad.
  async function agregarGasto() {
    const amount = Math.round(parseFloat(gasto.amount || "0") * 100);
    if (!gasto.description.trim() || !amount || amount <= 0) { setMsg("Para registrar un gasto escribe la descripción y el monto."); return; }
    const tempId = crypto.randomUUID();
    const createdAt = new Date().toISOString();
    // Sin internet: el gasto va a la cola offline y se muestra pendiente.
    if (supabase && (!online || (typeof navigator !== "undefined" && navigator.onLine === false))) {
      const exp: Expense = { id: tempId, description: gasto.description.trim(), amount_cents: amount, category: gasto.category, created_at: createdAt, pending: true };
      setExpenses((xs) => [exp, ...xs]);
      setQueue(enqueueOffline({ kind: "expense", tempId, description: exp.description, amount_cents: amount, category: exp.category, created_at: createdAt }));
      setGasto({ description: "", amount: "", category: "Insumos" });
      setMsg(`Gasto de ${fmt(amount)} guardado sin internet: queda pendiente en este equipo y se sincroniza solo al volver la señal.`);
      return;
    }
    const exp: Expense = { id: tempId, description: gasto.description.trim(), amount_cents: amount, category: gasto.category, created_at: createdAt };
    setExpenses((xs) => [exp, ...xs]);
    setGasto({ description: "", amount: "", category: "Insumos" });
    if (supabase) {
      const { data, error } = await supabase.from("expenses").insert({ description: exp.description, amount_cents: amount, category: exp.category }).select("id").single();
      if (error) {
        if (isNetworkError(error)) {
          setExpenses((xs) => xs.map((x) => (x.id === tempId ? { ...x, pending: true } : x)));
          setQueue(enqueueOffline({ kind: "expense", tempId, description: exp.description, amount_cents: amount, category: exp.category, created_at: createdAt }));
          setMsg(`Gasto de ${fmt(amount)} guardado sin internet: queda pendiente en este equipo y se sincroniza solo al volver la señal.`);
        } else {
          setMsg("Gasto guardado en pantalla, pero Supabase respondió: " + error.message + " Crea la tabla expenses con el SQL de README.md.");
        }
      }
      else { setExpenses((xs) => xs.map((x) => (x.id === tempId ? { ...x, id: data.id } : x))); setMsg(`Gasto de ${fmt(amount)} registrado.`); }
    } else setMsg(`Gasto de ${fmt(amount)} registrado en pantalla. Conecta Supabase para guardarlo en la nube.`);
  }

  async function eliminarGasto(e: Expense) {
    if (!window.confirm(`¿Eliminar el gasto "${e.description}" por ${fmt(e.amount_cents)}?`)) return;
    setExpenses((xs) => xs.filter((x) => x.id !== e.id));
    // Si el gasto estaba pendiente en la cola offline, se quita de la cola
    // también (nunca llegó a Supabase, así que no hay nada que borrar ahí).
    if (e.pending) { setQueue(removeOffline(e.id)); setMsg("Gasto pendiente eliminado."); return; }
    // Solo se intenta borrar en Supabase si la tabla expenses existe
    // (si no, el gasto solo vivía en pantalla).
    if (supabase && expenseStatus === "ok") {
      const { error } = await supabase.from("expenses").delete().eq("id", e.id);
      setMsg(error ? "No se pudo eliminar en Supabase: " + error.message : "Gasto eliminado.");
    } else setMsg("Gasto eliminado.");
  }

  const gastosHoy = useMemo(() => expenses.filter((e) => localDay(e.created_at) === hoy), [expenses, hoy]);
  const totalGastosHoy = gastosHoy.reduce((s, x) => s + x.amount_cents, 0);

  const ventasHoy = useMemo(() => sales.filter((s) => localDay(s.created_at) === hoy), [sales, hoy]);
  const efectivoHoy = ventasHoy.filter((s) => s.payment_method === "efectivo").reduce((s, x) => s + x.total_cents, 0);
  const tarjetaHoy = ventasHoy.filter((s) => s.payment_method === "tarjeta").reduce((s, x) => s + x.total_cents, 0);
  const transfHoy = ventasHoy.filter((s) => s.payment_method === "transferencia").reduce((s, x) => s + x.total_cents, 0);
  // Efectivo esperado en caja: fondo + ventas en efectivo de hoy
  // − gastos del día (las salidas de caja). Sin gastos queda igual que antes.
  const esperado = Math.round(fondo * 100) + efectivoHoy - totalGastosHoy;
  // Ventas del reporte: solo las del día elegido (o todas con "Todo").
  const ventasReporte = useMemo(() => fechaReporte ? sales.filter((s) => localDay(s.created_at) === fechaReporte) : sales, [sales, fechaReporte]);
  const totalVentasReporte = ventasReporte.reduce((s, x) => s + x.total_cents, 0);
  // Ventas por persona: quién vendió cada venta (nombre de usuario o
  // correo). Hoy y en todo el historial. El corte sigue sumando todas las
  // ventas del día sin importar quién vendió.
  const ventasPorPersonaHoy = useMemo(() => agruparVentasPorPersona(ventasHoy), [ventasHoy]);
  const ventasPorPersonaReporte = useMemo(() => agruparVentasPorPersona(ventasReporte), [ventasReporte]);
  // Cuánto de lo de hoy aún no está sincronizado (ventas/gastos offline).
  const pendientesHoy = useMemo(() => ({
    ventasEfectivo: ventasHoy.filter((s) => s.pending && s.payment_method === "efectivo").reduce((s, x) => s + x.total_cents, 0),
    gastos: gastosHoy.filter((e) => e.pending).reduce((s, x) => s + x.amount_cents, 0),
  }), [ventasHoy, gastosHoy]);

  // --- Exportación a CSV para Google Sheets (pestaña Reportes) ---
  // Usa solo los datos ya cargados en la app (ventas, cortes y gastos);
  // no hace llamadas nuevas a Supabase. El CSV lleva BOM UTF-8 para que
  // los acentos se vean bien en Sheets, y comillas en los campos con comas.
  function csvCelda(v: string | number): string {
    const s = String(v ?? "");
    return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
  }
  function fechaHoraLocal(iso: string): string {
    const d = new Date(iso);
    const fecha = d.toLocaleDateString("en-CA");
    const hora = d.toLocaleTimeString("es-MX", { hour: "2-digit", minute: "2-digit", hour12: false });
    return `${fecha} ${hora}`;
  }
  function pesos(cents: number): string {
    return (Number(cents || 0) / 100).toFixed(2);
  }
  function descargarArchivo(nombre: string, contenido: string) {
    const blob = new Blob(["\ufeff" + contenido], { type: "text/csv;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url; a.download = nombre;
    document.body.appendChild(a); a.click(); a.remove();
    URL.revokeObjectURL(url);
  }
  // Detalle de ventas, un renglón por producto vendido: folio, fecha y
  // hora, total, método de pago, quién vendió, estado, producto, cantidad,
  // precio unitario y subtotal. Las ventas offline salen con folio
  // "Pendiente" y estado "Pendiente de sincronizar".
  const ENCABEZADO_VENTAS = ["Folio", "Fecha y hora", "Total ($)", "Método de pago", "Quién vendió", "Estado", "Producto", "Cantidad", "Precio unitario ($)", "Subtotal ($)"];
  function filasVentasDetalle(): string[][] {
    const filas: string[][] = [];
    for (const s of ventasReporte) {
      const quien = s.sold_by_name || s.sold_by_email || "Sin registro";
      const estado = s.pending ? "Pendiente de sincronizar" : "Sincronizada";
      const folio = s.folio != null ? String(s.folio) : "Pendiente";
      const items = s.items && s.items.length ? s.items : [{ product_name: "", quantity: 0, subtotal_cents: 0 }];
      for (const i of items) {
        const precio = i.quantity ? Number(i.subtotal_cents) / Number(i.quantity) : 0;
        filas.push([folio, fechaHoraLocal(s.created_at), pesos(s.total_cents), s.payment_method, quien, estado, i.product_name, String(i.quantity), pesos(precio), pesos(i.subtotal_cents)]);
      }
    }
    return filas;
  }
  function descargarCSVVentas() {
    if (!ventasReporte.length) { setMsg("Sin ventas para exportar todavía."); return; }
    const texto = [ENCABEZADO_VENTAS, ...filasVentasDetalle()].map((f) => f.map(csvCelda).join(",")).join("\n");
    descargarArchivo(fechaReporte ? `ventas-el-rodeo-${fechaReporte}.csv` : "ventas-el-rodeo.csv", texto);
    setMsg(`CSV de ventas descargado (${ventasReporte.length} ${ventasReporte.length === 1 ? "venta" : "ventas"}). Ábrelo en Google Sheets: Archivo → Importar.`);
  }
  function descargarCSVCortes() {
    if (!cuts.length) { setMsg("Sin cortes para exportar todavía."); return; }
    const encabezado = ["Fecha y hora", "Fondo inicial ($)", "Ventas en efectivo ($)", "Gastos del día ($)", "Efectivo esperado ($)", "Efectivo contado ($)", "Diferencia ($)", "Estado"];
    const filas = cuts.map((c) => {
      // Ventas en efectivo y gastos del día del corte, calculados con los
      // datos ya cargados en la app (últimas 50 ventas y 100 gastos).
      const dia = localDay(c.created_at);
      const ventasEfectivo = sales.filter((s) => localDay(s.created_at) === dia && s.payment_method === "efectivo").reduce((a, x) => a + x.total_cents, 0);
      const gastosDia = expenses.filter((e) => localDay(e.created_at) === dia).reduce((a, x) => a + x.amount_cents, 0);
      return [fechaHoraLocal(c.created_at), pesos(c.opening_cents), pesos(ventasEfectivo), pesos(gastosDia), pesos(c.expected_cents), pesos(c.counted_cents), pesos(c.difference_cents), c.status + (c.pending ? " (pendiente de sincronizar)" : "")];
    });
    const texto = [encabezado, ...filas].map((f) => f.map(csvCelda).join(",")).join("\n");
    descargarArchivo("cortes-el-rodeo.csv", texto);
    setMsg(`CSV de cortes descargado (${cuts.length} ${cuts.length === 1 ? "corte" : "cortes"}). Ábrelo en Google Sheets: Archivo → Importar.`);
  }
  async function copiarVentasTSV() {
    if (!ventasReporte.length) { setMsg("Sin ventas para copiar todavía."); return; }
    const texto = [ENCABEZADO_VENTAS, ...filasVentasDetalle()].map((f) => f.join("\t")).join("\n");
    try {
      await navigator.clipboard.writeText(texto);
      setMsg(`Ventas copiadas (${ventasReporte.length} ${ventasReporte.length === 1 ? "venta" : "ventas"}). Pégalas en Google Sheets con Ctrl+V.`);
    } catch {
      // Fallback para navegadores sin permiso de portapapeles.
      const ta = document.createElement("textarea");
      ta.value = texto; document.body.appendChild(ta); ta.select();
      try { document.execCommand("copy"); setMsg("Ventas copiadas. Pégalas en Google Sheets con Ctrl+V."); }
      catch { setMsg("No se pudo copiar al portapapeles."); }
      ta.remove();
    }
  }

  async function cerrarCorte() {
    const counted = Math.round(parseFloat(contado || "0") * 100);
    const tempId = crypto.randomUUID();
    const createdAt = new Date().toISOString();
    const cut: Cut = { id: tempId, opening_cents: Math.round(fondo * 100), expected_cents: esperado, counted_cents: counted, difference_cents: counted - esperado, created_at: createdAt, status: counted === esperado ? "cuadrado" : "con diferencia" };
    // Sin internet: el corte también va a la cola offline (su esperado ya
    // incluye las ventas y gastos pendientes del día) y se sincroniza solo.
    if (supabase && (!online || (typeof navigator !== "undefined" && navigator.onLine === false))) {
      setCuts((c) => [{ ...cut, pending: true }, ...c]);
      setQueue(enqueueOffline({ kind: "cut", tempId, opening_cents: cut.opening_cents, expected_cents: cut.expected_cents, counted_cents: cut.counted_cents, difference_cents: cut.difference_cents, status: cut.status, created_at: createdAt }));
      setMsg(`Corte cerrado sin internet: queda pendiente en este equipo y se sincroniza solo al volver la señal. Diferencia: ${fmt(cut.difference_cents)}.`);
      setCajaAbierta(false); setContado("");
      return;
    }
    setCuts((c) => [cut, ...c]);
    if (supabase) {
      const { data, error } = await supabase.from("cash_cuts").insert({ opening_cents: cut.opening_cents, expected_cents: cut.expected_cents, counted_cents: cut.counted_cents, difference_cents: cut.difference_cents, status: cut.status, notes: null }).select("id").single();
      if (error) {
        if (isNetworkError(error)) {
          setCuts((c) => c.map((y) => (y.id === tempId ? { ...y, pending: true } : y)));
          setQueue(enqueueOffline({ kind: "cut", tempId, opening_cents: cut.opening_cents, expected_cents: cut.expected_cents, counted_cents: cut.counted_cents, difference_cents: cut.difference_cents, status: cut.status, created_at: createdAt }));
          setMsg(`Corte cerrado sin internet: queda pendiente en este equipo y se sincroniza solo al volver la señal. Diferencia: ${fmt(cut.difference_cents)}.`);
        } else {
          setMsg("Corte guardado en pantalla, Supabase respondió: " + error.message);
        }
      } else {
        if (data) setCuts((c) => c.map((y) => (y.id === tempId ? { ...y, id: data.id } : y)));
        setMsg(`Corte cerrado. Diferencia: ${fmt(cut.difference_cents)} — guardado en Supabase.`);
      }
    } else setMsg(`Corte cerrado. Diferencia: ${fmt(cut.difference_cents)} (solo en pantalla, sin Supabase).`);
    setCajaAbierta(false); setContado("");
  }

  // Logo del negocio: comprime la imagen en el navegador (canvas) a un
  // máximo de 512×512 px y menos de 200 KB, y la devuelve como data URL
  // (base64) para guardarla en settings.logo_url. El fondo se pinta de
  // blanco para que los PNG con transparencia no queden con fondo negro.
  function comprimirLogo(file: File): Promise<string> {
    return new Promise((resolve, reject) => {
      const url = URL.createObjectURL(file);
      const img = new Image();
      img.onload = () => {
        URL.revokeObjectURL(url);
        const draw = (maxDim: number, quality: number): string => {
          const scale = Math.min(1, maxDim / Math.max(img.width, img.height));
          const w = Math.max(1, Math.round(img.width * scale));
          const h = Math.max(1, Math.round(img.height * scale));
          const canvas = document.createElement("canvas");
          canvas.width = w; canvas.height = h;
          const ctx = canvas.getContext("2d");
          if (!ctx) throw new Error("canvas");
          ctx.fillStyle = "#ffffff"; ctx.fillRect(0, 0, w, h);
          ctx.drawImage(img, 0, 0, w, h);
          return canvas.toDataURL("image/jpeg", quality);
        };
        try {
          // Prueba calidades/tamaños hasta quedar en menos de 200 KB.
          const intentos: Array<[number, number]> = [[512, 0.85], [512, 0.6], [256, 0.8], [256, 0.6]];
          let data = "";
          for (const [maxDim, q] of intentos) {
            data = draw(maxDim, q);
            if (data.length <= 200 * 1024 * 1.37) break;
          }
          resolve(data);
        } catch { reject(new Error("No se pudo comprimir la imagen.")); }
      };
      img.onerror = () => { URL.revokeObjectURL(url); reject(new Error("No se pudo leer la imagen.")); };
      img.src = url;
    });
  }

  async function onLogoFile(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    e.target.value = ""; // permite volver a elegir el mismo archivo
    if (!file) return;
    if (!["image/jpeg", "image/png", "image/webp"].includes(file.type)) {
      setLogoMsg("Ese archivo no es una imagen JPG, PNG o WebP.");
      return;
    }
    if (file.size > 10 * 1024 * 1024) {
      setLogoMsg("La imagen es muy pesada (máximo 10 MB antes de comprimir).");
      return;
    }
    try {
      const dataUrl = await comprimirLogo(file);
      setSettings((s: any) => ({ ...s, logo_url: dataUrl }));
      setLogoMsg("Imagen lista. Pulsa “Guardar datos del negocio” para aplicarla.");
    } catch {
      setLogoMsg("No se pudo leer esa imagen. Prueba con otra.");
    }
  }

  function quitarLogo() {
    setSettings((s: any) => ({ ...s, logo_url: "" }));
    setLogoMsg("Imagen quitada. Pulsa “Guardar datos del negocio” para aplicar el cambio.");
  }

  async function guardarSettings() {
    // El logo (y el resto de datos) queda guardado en este equipo aunque
    // no haya internet; con señal también se guarda en Supabase.
    guardarSettingsLocal(settings);
    if (supabase) {
      const { error } = await supabase.from("settings").update({
        business_name: settings.business_name, slogan: settings.slogan,
        logo_url: settings.logo_url || null,
        main_color: settings.main_color, theme: settings.theme, address: settings.address, phone: settings.phone,
        whatsapp: settings.whatsapp, email: settings.email, rfc: settings.rfc, hours: settings.hours,
        ticket_message: settings.ticket_message, initial_cash_cents: settings.initial_cash_cents,
      }).eq("id", settings.id);
      if (error) {
        setMsg(isNetworkError(error)
          ? "Datos guardados en este equipo (sin internet). Vuelve a pulsar Guardar con internet para que queden en la nube."
          : "No se pudo guardar en Supabase: " + error.message);
      } else setMsg("Datos del negocio guardados en Supabase.");
    } else setMsg("Datos guardados en este equipo. Conecta la llave anon para guardarlos en Supabase.");
  }

  // Sin sesión no se muestra nada del POS: solo la pantalla de login.
  if (!authChecked) {
    return (<div className="card" style={{ maxWidth: 420, margin: "80px auto" }}><h1>🥩 EL RODEO</h1><p className="muted">Cargando…</p></div>);
  }
  if (!user) {
    return (
      <div className="card" style={{ maxWidth: 420, margin: "80px auto" }}>
        <h1><img src="/icon.svg" alt="Logo de EL RODEO" style={{ width: 48, height: 48, objectFit: "cover", borderRadius: "50%", verticalAlign: "middle", marginRight: 8 }} />{SEED_SETTINGS.business_name}</h1>
        <p className="muted">Punto de venta · Entra con tu correo o tu nombre de usuario y tu contraseña.</p>
        {!supabaseConfigured && (
          <p className="banner">⚠️ Supabase no está conectado: falta la llave anon en Cloudflare. Sin conexión no se puede iniciar sesión.</p>
        )}
        <label>Correo o nombre de usuario</label>
        <input type="text" value={loginEmail} onChange={(e) => setLoginEmail(e.target.value)} placeholder="tu@correo.com o tu usuario" onKeyDown={(e) => { if (e.key === "Enter") entrar(); }} />
        <label>Contraseña</label>
        <input type="password" value={loginPass} onChange={(e) => setLoginPass(e.target.value)} placeholder="Tu contraseña" onKeyDown={(e) => { if (e.key === "Enter") entrar(); }} />
        {loginError && <p className="err">{loginError}</p>}
        <button className="btn" style={{ width: "100%", marginTop: 12 }} disabled={loginLoading || !supabaseConfigured} onClick={entrar}>
          {loginLoading ? "Entrando…" : "Entrar"}
        </button>
        {!showRecovery ? (
          <p style={{ marginTop: 12, textAlign: "center" }}>
            <button type="button" style={{ background: "none", border: "none", textDecoration: "underline", cursor: "pointer", color: "inherit", fontSize: "inherit", padding: 0 }} onClick={() => { setShowRecovery(true); setRecoveryMsg(""); setRecoveryError(""); setRecoveryEmail(loginEmail.includes("@") ? loginEmail.trim() : ""); }}>¿Olvidaste tu contraseña?</button>
          </p>
        ) : (
          <div style={{ marginTop: 12, borderTop: "1px solid #eee", paddingTop: 12 }}>
            <label>Correo para recuperar tu contraseña</label>
            <input type="email" value={recoveryEmail} onChange={(e) => setRecoveryEmail(e.target.value)} placeholder="tu@correo.com" onKeyDown={(e) => { if (e.key === "Enter") pedirRecuperacion(); }} />
            {recoveryError && <p className="err">{recoveryError}</p>}
            {recoveryMsg && <p className="ok-text">{recoveryMsg}</p>}
            <button className="btn" style={{ width: "100%", marginTop: 8 }} disabled={recoveryLoading || !supabaseConfigured} onClick={pedirRecuperacion}>
              {recoveryLoading ? "Enviando…" : "Enviar enlace de recuperación"}
            </button>
            <p className="muted" style={{ marginTop: 8 }}>Si entras solo con nombre de usuario (sin correo real), el enlace no te llega a ningún correo: pídele tu nueva contraseña al admin desde la pestaña Usuarios.</p>
            <p style={{ textAlign: "center" }}>
              <button type="button" style={{ background: "none", border: "none", textDecoration: "underline", cursor: "pointer", color: "inherit", fontSize: "inherit", padding: 0 }} onClick={() => setShowRecovery(false)}>Volver a entrar</button>
            </p>
          </div>
        )}
        <p className="muted" style={{ marginTop: 12 }}>Sin registro en la app: tu cuenta la crea el administrador desde la pestaña Usuarios.</p>
      </div>
    );
  }

  return (
    <div style={{ ["--accent" as any]: settings.main_color || "#c2410c" }}>
      <header>
        <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
          {settings.logo_url ? (
            <img src={settings.logo_url} alt="Logo de EL RODEO" style={{ width: 48, height: 48, objectFit: "cover", borderRadius: "50%", background: "#fff", flexShrink: 0 }} />
          ) : (
            <img src="/icon.svg" alt="Logo de EL RODEO" style={{ width: 48, height: 48, objectFit: "cover", borderRadius: "50%", background: "#fff", flexShrink: 0 }} />
          )}
          <div><h1>{settings.business_name}</h1><p>{settings.slogan} · <span className="coral">Punto de Venta</span></p></div>
        </div>
        <div style={{ textAlign: "right" }}>
          <p>{online ? "🟢 En línea" : "🔴 Sin internet — modo offline"}{supabaseConfigured ? " · Conectado a Supabase" : " · Sin conexión a Supabase"}</p>
          <p>{loading ? "Cargando…" : `${products.length} productos · ${sales.length} ventas`}{queue.length > 0 ? ` · ⏳ ${queue.length} ${queue.length === 1 ? "pendiente" : "pendientes"} de sincronizar` : ""}</p>
          <p className="muted">{user?.username ? `@${user.username} · ` : ""}{user?.email} · {user?.role === "admin" ? "Admin" : "Cajero"}</p>
          {queue.length > 0 && online && (<button className="btn sec" onClick={() => void syncQueue()} disabled={syncing} style={{ marginRight: 8 }}>{syncing ? "Sincronizando…" : "Sincronizar ahora"}</button>)}
          {installEvent && !isStandalone && (<button className="btn sec" onClick={instalarApp} style={{ marginRight: 8 }}>Instalar app</button>)}
          <button className="btn sec" onClick={salir}>Cerrar sesión</button>
        </div>
      </header>
      {!supabaseConfigured && (
        <div className="banner">⚠️ Falta la llave anon de Supabase: el menú se muestra, pero las ventas no se guardan en la nube todavía. En Cloudflare agrega la variable <b>NEXT_PUBLIC_SUPABASE_ANON_KEY</b> con la llave “anon public” de Supabase (Settings → API) y vuelve a desplegar.</div>
      )}
      {supabaseConfigured && <div className="banner ok">✓ Conectado a Supabase: las ventas, los gastos y los cortes se guardan en la nube.</div>}
      {!online && (
        <div className="banner">🔴 Sin internet — modo offline: puedes seguir vendiendo y registrando gastos; todo se guarda en este equipo y se sincroniza solo al volver la señal.{queue.length > 0 ? ` Hay ${queue.length} ${queue.length === 1 ? "registro" : "registros"} pendientes de sincronizar.` : " Aún no hay registros pendientes."}</div>
      )}
      <nav>{visibleTabs.map((t) => (<button key={t} className={tab === t ? "on" : ""} onClick={() => setTab(t)}>{t}</button>))}</nav>
      <main>
        {msg && <p className="card msgcard">{msg} <button className="btn sec" onClick={() => setMsg("")}>✕</button></p>}

        {printSale && (
          <div id="ticket-print" className="ticket-print">
            <div style={{ textAlign: "center" }}>
              <img src={settings.logo_url || "/icon.svg"} alt="Logo de EL RODEO" style={{ width: 56, height: 56, objectFit: "cover", borderRadius: "50%", background: "#fff" }} />
              <div style={{ fontSize: 20, fontWeight: 800 }}>{settings.business_name}</div>
              {settings.slogan && <div>{settings.slogan}</div>}
              {settings.address && <div>{settings.address}</div>}
              {settings.hours && <div>{settings.hours}</div>}
            </div>
            <hr />
            <div>Folio: <b>{printSale.sale.folio ? `#${printSale.sale.folio}` : "Pendiente"}</b></div>
            <div>Fecha: {new Date(printSale.sale.created_at).toLocaleString("es-MX")}</div>
            <div>Vendió: {printSale.sale.sold_by_name || printSale.sale.sold_by_email || "Sin registro"}</div>
            <div>Pago: {metodoPago(printSale.sale.payment_method)}</div>
            {printSale.sale.notes && <div>Mesa: <b>{printSale.sale.notes}</b></div>}
            <hr />
            {(printSale.sale.items || []).map((i, idx) => (
              <div key={idx} className="row"><span>{i.product_name} × {i.quantity}</span><b>{fmt(i.subtotal_cents)}</b></div>
            ))}
            <div className="row"><span>Total</span><span className="big">{fmt(printSale.sale.total_cents)}</span></div>
            {printSale.sale.payment_method === "efectivo" && printSale.cashCents != null && (
              <>
                <div className="row"><span>Efectivo recibido</span><b>{fmt(printSale.cashCents)}</b></div>
                <div className="row"><span>Cambio</span><b>{fmt(Math.max(0, printSale.cashCents - printSale.sale.total_cents))}</b></div>
              </>
            )}
            {settings.ticket_message && (<><hr /><div style={{ textAlign: "center" }}>{settings.ticket_message}</div></>)}
            <div className="no-print" style={{ display: "flex", gap: 8, marginTop: 12 }}>
              <button className="btn" style={{ flex: 1 }} onClick={() => window.print()}>🖨️ Imprimir ticket</button>
              <button className="btn sec" onClick={() => setPrintSale(null)}>Cerrar</button>
            </div>
          </div>
        )}

        {tab === "Ventas" && (
          <div className="cols">
            <div>
              <h2>Ventas</h2>
              <div className="mesas">
                {MESAS.map((m) => {
                  const items = m.id === mesaActiva ? ticket : (mesas[m.id] || []);
                  const count = items.reduce((a, l) => a + l.qty, 0);
                  const sub = items.reduce((a, l) => a + Math.round(l.product.price_cents * l.qty), 0);
                  return (
                    <button key={m.id} className={mesaActiva === m.id ? "mesa on" : "mesa"} onClick={() => cambiarMesa(m.id)}>
                      <b>{m.label}</b>
                      {count > 0 ? <span>{count} prod · {fmt(sub)}</span> : <span>Vacía</span>}
                    </button>
                  );
                })}
                <button className="btn sec" style={{ alignSelf: "center" }} onClick={() => setTab("Tickets")}>
                  Ver tickets
                </button>
              </div>
              <div className="grid">
                {products.filter((p) => p.active).map((p) => (
                  <div key={p.id} className="card prod">
                    <b>{p.name}</b>
                    <span className="price">{fmt(p.price_cents)}</span> <span className="unit">/ {p.unit}</span>
                    <div className="muted">{p.description}</div>
                    {p.unit === "kg" ? (
                      <div className="qty">
                        <button onClick={() => addToTicket(p, 0.25)}>¼ kg</button>
                        <button onClick={() => addToTicket(p, 0.5)}>½ kg</button>
                        <button onClick={() => addToTicket(p, 1)}>1 kg</button>
                      </div>
                    ) : (
                      <div className="qty">
                        <button onClick={() => setPickQty((q) => ({ ...q, [p.id]: Math.max(1, (q[p.id] || 1) - 1) }))}>−</button>
                        <b style={{ minWidth: 24, textAlign: "center", alignSelf: "center" }}>{pickQty[p.id] || 1}</b>
                        <button onClick={() => setPickQty((q) => ({ ...q, [p.id]: Math.min(99, (q[p.id] || 1) + 1) }))}>+</button>
                        <button onClick={() => { addToTicket(p, pickQty[p.id] || 1); setPickQty((q) => ({ ...q, [p.id]: 1 })); }}>+ Agregar</button>
                      </div>
                    )}
                  </div>
                ))}
              </div>
              <div className="card prod" style={{ marginTop: 12 }}>
                <b>Otros · Precio variable</b>
                <span className="muted">Para cobrar artículos que no están en el menú. No se agrega al catálogo.</span>
                {showOtros ? (
                  <div style={{ display: "flex", gap: 8, flexWrap: "wrap", marginTop: 8 }}>
                    <input style={{ flex: 2, minWidth: 140 }} placeholder="Descripción (opcional), ej. vaso extra" value={otros.desc} onChange={(e) => setOtros({ ...otros, desc: e.target.value })} />
                    <input style={{ maxWidth: 130 }} type="number" placeholder="Monto $" value={otros.amount} onChange={(e) => setOtros({ ...otros, amount: e.target.value })} />
                    <input style={{ maxWidth: 90 }} type="number" placeholder="Cant. 1" value={otros.qty} onChange={(e) => setOtros({ ...otros, qty: e.target.value })} />
                    <button className="btn" onClick={agregarOtros}>Agregar al ticket</button>
                    <button className="btn sec" onClick={() => setShowOtros(false)}>Cancelar</button>
                  </div>
                ) : (
                  <div className="qty"><button onClick={() => setShowOtros(true)}>+ Agregar otro</button></div>
                )}
              </div>
            </div>
            <div className="card">
              <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 8 }}>
                {settings.logo_url && (
                  <img src={settings.logo_url} alt="Logo de EL RODEO" style={{ width: 40, height: 40, objectFit: "cover", borderRadius: "50%", background: "#fff" }} />
                )}
                <div><b>{settings.business_name}</b><div className="muted">{settings.slogan}</div></div>
              </div>
              <h2>Ticket · {mesaLabel(mesaActiva)}</h2>
              {!ticket.length && <p className="muted">Toca un producto para agregarlo a {mesaLabel(mesaActiva)}.</p>}
              {ticket.map((l, i) => (
                <div key={i} className="row">
                  <span>{l.product.name} × {l.qty} {l.product.unit}</span>
                  <span style={{ display: "flex", gap: 6, alignItems: "center" }}>
                    <button className="btn sec" onClick={() => ajustarTicket(i, -1)}>−</button>
                    <button className="btn sec" onClick={() => ajustarTicket(i, 1)}>+</button>
                    <b>{fmt(Math.round(l.product.price_cents * l.qty))}</b> <button className="btn sec" onClick={() => setTicket(ticket.filter((_, j) => j !== i))}>✕</button>
                  </span>
                </div>
              ))}
              <div className="row"><span>Total</span><span className="big">{fmt(total)}</span></div>
              <label>Cliente (opcional)</label>
              <input value={customer} onChange={(e) => setCustomer(e.target.value)} placeholder="Nombre del cliente" />
              <label>Método de pago</label>
              <select value={pay} onChange={(e) => setPay(e.target.value)}>
                <option value="efectivo">Efectivo</option><option value="tarjeta">Tarjeta</option><option value="transferencia">Transferencia</option>
              </select>
              {pay === "efectivo" && (<><label>Efectivo recibido ($)</label><input type="number" value={cash} onChange={(e) => setCash(e.target.value)} placeholder="0.00" /><p>Cambio: <b>{fmt(cambio)}</b></p></>)}
              <button className="btn" style={{ width: "100%" }} disabled={!ticket.length} onClick={cobrar}>Cobrar {mesaLabel(mesaActiva)} · {fmt(total)}</button>
            </div>
          </div>
        )}

        {tab === "Tickets" && (
          <div>
            <h2>Tickets de hoy</h2>
            <p className="muted">Solo los tickets de hoy ({new Date().toLocaleDateString("es-MX", { day: "numeric", month: "long", year: "numeric" })}). A las 12:00 AM dejan de verse aquí; las ventas quedan guardadas en la nube y se descargan en Reportes. Los tickets de antes de la función de mesas no tienen mesa registrada.</p>
            <button className="btn sec" style={{ marginBottom: 12 }} onClick={() => setTab("Ventas")}>← Volver a Ventas</button>
            {ventasHoy.length > 0 && <p className="muted">{ventasHoy.length} {ventasHoy.length === 1 ? "ticket" : "tickets"} hoy · Total: <b>{fmt(ventasHoy.reduce((s, x) => s + x.total_cents, 0))}</b></p>}
            {ventasHoy.map((s) => (
              <div key={s.id} className="card" style={{ marginBottom: 10 }}>
                <div className="row">
                  <span>{s.folio ? `#${s.folio}` : "Pendiente"} · <b>{s.notes || "Sin mesa"}</b> · {s.payment_method} · {new Date(s.created_at).toLocaleString("es-MX")}{s.sold_by_name || s.sold_by_email ? ` · ${s.sold_by_name || s.sold_by_email}` : ""}{s.pending ? " · ⏳ pendiente de sincronizar" : ""}</span>
                  <span style={{ display: "flex", gap: 8, alignItems: "center" }}><b>{fmt(s.total_cents)}</b><button className="btn sec" onClick={() => reimprimir(s)}>🖨️ Imprimir</button></span>
                </div>
                {s.items?.length ? <div className="muted" style={{ marginTop: 6 }}>{s.items.map((i) => `${i.product_name} × ${i.quantity}`).join(" · ")}</div> : null}
              </div>
            ))}
            {!ventasHoy.length && <p className="muted">Aún no hay tickets hoy.</p>}
          </div>
        )}

        {tab === "Catálogo" && (
          <div>
            <h2>Catálogo — menú a utilizar</h2>
            <p className="muted">Agrega productos al menú o quítalos. Lo que quites deja de aparecer en Ventas, pero no borra tus ventas anteriores.</p>
            <div className="card" style={{ marginBottom: 16 }}>
              <h2>Agregar al menú</h2>
              <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
                <input style={{ flex: 2, minWidth: 160 }} placeholder="Nombre, ej. Taco de barbacoa" value={nuevo.name} onChange={(e) => setNuevo({ ...nuevo, name: e.target.value })} />
                <input style={{ maxWidth: 130 }} type="number" placeholder="Precio $" value={nuevo.price} onChange={(e) => setNuevo({ ...nuevo, price: e.target.value })} />
                <select style={{ maxWidth: 130 }} value={nuevo.unit} onChange={(e) => setNuevo({ ...nuevo, unit: e.target.value })}>
                  <option value="pieza">pieza</option><option value="kg">kg</option><option value="litro">litro</option><option value="orden">orden</option>
                </select>
                <input style={{ flex: 2, minWidth: 160 }} placeholder="Descripción (opcional)" value={nuevo.description} onChange={(e) => setNuevo({ ...nuevo, description: e.target.value })} />
                <button className="btn" onClick={agregarProducto}>Agregar</button>
              </div>
            </div>
            {products.map((p) => {
              const e = edit[p.id];
              return (
                <div key={p.id} className="card" style={{ marginBottom: 10, opacity: p.active ? 1 : 0.55 }}>
                  <div className="row"><span><b>{p.name}</b> · {fmt(p.price_cents)} / {p.unit}{p.active ? "" : " · fuera del menú"}</span></div>
                  {p.description && <div className="muted">{p.description}</div>}
                  {e ? (
                    <div style={{ display: "flex", gap: 8, flexWrap: "wrap", marginTop: 8 }}>
                      <input style={{ flex: 2, minWidth: 140 }} value={e.name} onChange={(ev) => setEdit((v) => ({ ...v, [p.id]: { ...e, name: ev.target.value } }))} />
                      <input style={{ maxWidth: 120 }} type="number" value={e.price} onChange={(ev) => setEdit((v) => ({ ...v, [p.id]: { ...e, price: ev.target.value } }))} />
                      <select style={{ maxWidth: 120 }} value={e.unit} onChange={(ev) => setEdit((v) => ({ ...v, [p.id]: { ...e, unit: ev.target.value } }))}>
                        <option value="pieza">pieza</option><option value="kg">kg</option><option value="litro">litro</option><option value="orden">orden</option>
                      </select>
                      <input style={{ flex: 2, minWidth: 140 }} placeholder="Descripción" value={e.description} onChange={(ev) => setEdit((v) => ({ ...v, [p.id]: { ...e, description: ev.target.value } }))} />
                      <button className="btn" onClick={() => guardarEdicion(p)}>Guardar</button>
                      <button className="btn sec" onClick={() => setEdit((v) => { const n = { ...v }; delete n[p.id]; return n; })}>Cancelar</button>
                    </div>
                  ) : (
                    <div style={{ display: "flex", gap: 8, flexWrap: "wrap", marginTop: 8 }}>
                      <button className="btn sec" onClick={() => setEdit((v) => ({ ...v, [p.id]: { name: p.name, price: String(p.price_cents / 100), unit: p.unit, description: p.description || "" } }))}>Editar</button>
                      <button className="btn sec" onClick={() => toggleActivo(p)}>{p.active ? "Quitar del menú" : "Volver al menú"}</button>
                    </div>
                  )}
                </div>
              );
            })}
            {!products.length && <p className="muted">No hay productos en el catálogo todavía.</p>}
          </div>
        )}

        {tab === "Gastos" && (
          <div>
            <h2>Gastos del día</h2>
            <p className="muted">Salidas de caja de hoy. Se descuentan del efectivo esperado en el corte de caja.</p>
            <div className="card" style={{ marginBottom: 16 }}>
              <h2>Registrar gasto</h2>
              <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
                <input style={{ flex: 2, minWidth: 160 }} placeholder="Descripción, ej. Gas para el comal" value={gasto.description} onChange={(e) => setGasto({ ...gasto, description: e.target.value })} onKeyDown={(e) => { if (e.key === "Enter") agregarGasto(); }} />
                <input style={{ maxWidth: 130 }} type="number" placeholder="Monto $" value={gasto.amount} onChange={(e) => setGasto({ ...gasto, amount: e.target.value })} onKeyDown={(e) => { if (e.key === "Enter") agregarGasto(); }} />
                <select style={{ maxWidth: 160 }} value={gasto.category} onChange={(e) => setGasto({ ...gasto, category: e.target.value })}>
                  <option value="Insumos">Insumos</option><option value="Servicios">Servicios</option><option value="Transporte">Transporte</option><option value="Nómina">Nómina</option><option value="Otros">Otros</option>
                </select>
                <button className="btn" onClick={agregarGasto}>Agregar gasto</button>
              </div>
            </div>
            <div className="card" style={{ marginBottom: 16 }}>
              <div className="row"><span>Total de gastos hoy</span><span className="big">{fmt(totalGastosHoy)}</span></div>
              <div className="muted">{gastosHoy.length} {gastosHoy.length === 1 ? "gasto" : "gastos"} hoy</div>
            </div>
            {expenseStatus === "missing" && (
              <p className="card">Los gastos se guardan solo en pantalla por ahora: la tabla <b>expenses</b> aún no existe en Supabase. Créala con el SQL de README.md para que se guarden en la nube.</p>
            )}
            {expenseStatus === "error" && (
              <p className="card">No se pudieron leer los gastos de Supabase. Revisa la tabla expenses.</p>
            )}
            {expenseStatus === "loading" && <p className="muted">Cargando gastos…</p>}
            {gastosHoy.map((e) => (
              <div key={e.id} className="row">
                <span>{new Date(e.created_at).toLocaleTimeString("es-MX", { hour: "2-digit", minute: "2-digit" })} · {e.description} · {e.category || "Otros"}{e.pending ? " · ⏳ pendiente de sincronizar" : ""}</span>
                <span><b>{fmt(e.amount_cents)}</b> <button className="btn sec" onClick={() => eliminarGasto(e)}>Eliminar</button></span>
              </div>
            ))}
            {!gastosHoy.length && expenseStatus !== "loading" && <p className="muted">Sin gastos registrados hoy.</p>}
          </div>
        )}

        {tab === "Corte de caja" && (
          <div>
            <h2>Corte de caja</h2>
            {!cajaAbierta ? (
              <div className="card">
                <label>Fondo inicial ($)</label>
                <input type="number" value={fondo} onChange={(e) => setFondo(parseFloat(e.target.value) || 0)} />
                <button className="btn" onClick={() => setCajaAbierta(true)}>Abrir caja</button>
              </div>
            ) : (
              <div className="card">
                <div className="row"><span>Fondo</span><b>{fmt(Math.round(fondo * 100))}</b></div>
                <div className="row"><span>Ventas en efectivo hoy</span><b>{fmt(efectivoHoy)}</b></div>
                <div className="row"><span>Gastos del día (salidas de caja)</span><b>− {fmt(totalGastosHoy)}</b></div>
                {(pendientesHoy.ventasEfectivo > 0 || pendientesHoy.gastos > 0) && (
                  <>
                    <div className="row"><span>⏳ Aún sin sincronizar (incluido en lo esperado)</span><b>efectivo {fmt(pendientesHoy.ventasEfectivo)} − gastos {fmt(pendientesHoy.gastos)}</b></div>
                    <p className="muted">El efectivo esperado ya incluye las ventas y gastos pendientes; esa parte aún no está guardada en Supabase, solo en este equipo.</p>
                  </>
                )}
                <div className="row"><span>Ventas con tarjeta hoy</span><b>{fmt(tarjetaHoy)}</b></div>
                <div className="row"><span>Ventas por transferencia hoy</span><b>{fmt(transfHoy)}</b></div>
                <div className="row"><span>Efectivo esperado</span><b>{fmt(esperado)}</b></div>
                <p className="muted">Efectivo esperado = fondo + ventas en efectivo − gastos del día.</p>
                <label>Efectivo contado ($)</label>
                <input type="number" value={contado} onChange={(e) => setContado(e.target.value)} placeholder="0.00" />
                <p>Sobrante / faltante: <b>{contado ? fmt(Math.round(parseFloat(contado) * 100) - esperado) : "—"}</b></p>
                <button className="btn" onClick={cerrarCorte}>Cerrar corte</button>
              </div>
            )}
            <h2 style={{ marginTop: 20 }}>Historial de cortes</h2>
            {cuts.map((c) => (<div key={c.id} className="row"><span>{new Date(c.created_at).toLocaleString("es-MX")} · {c.status}{c.pending ? " · ⏳ pendiente de sincronizar" : ""}</span><b>Esperado {fmt(c.expected_cents)} · Contado {fmt(c.counted_cents)} · Dif. {fmt(c.difference_cents)}</b></div>))}
            {!cuts.length && <p className="muted">Sin cortes todavía.</p>}
          </div>
        )}

        {tab === "Reportes" && (
          <div>
            <h2>Reportes</h2>
            <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center", marginBottom: 12 }}>
              <label style={{ marginBottom: 0 }}>Fecha del reporte</label>
              <input type="date" value={fechaReporte ?? ""} onChange={(e) => setFechaReporte(e.target.value || null)} style={{ width: "auto" }} />
              <button className="btn sec" onClick={() => setFechaReporte(hoy)}>Hoy</button>
              <button className="btn sec" onClick={() => setFechaReporte(null)}>Todo</button>
            </div>
            <p className="muted">{fechaReporte ? `Mostrando solo las ventas del ${fechaReporte.split("-").reverse().join("/")} (las de otros días, como los datos de prueba, no se cuentan).` : "Mostrando todas las ventas cargadas."}</p>
            <div className="grid">
              <div className="card"><div className="muted">{fechaReporte ? "Ventas del día elegido" : "Ventas totales"}</div><div className="big">{fmt(totalVentasReporte)}</div><div className="muted">{ventasReporte.length} ventas</div></div>
              <div className="card"><div className="muted">Ventas hoy</div><div className="big">{fmt(ventasHoy.reduce((s, x) => s + x.total_cents, 0))}</div><div className="muted">{ventasHoy.length} ventas</div></div>
              <div className="card"><div className="muted">Productos activos</div><div className="big">{products.filter((p) => p.active).length}</div></div>
            </div>
            <h2 style={{ marginTop: 20 }}>Exportar para Google Sheets</h2>
            <p className="muted">Descarga los datos en CSV y ábrelos en Google Sheets (Archivo → Importar), o copia las ventas y pégalas directo en una hoja. Las ventas pendientes de sincronizar se marcan como “Pendiente de sincronizar”.</p>
            <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
              <button className="btn" onClick={descargarCSVVentas} disabled={!ventasReporte.length}>Descargar CSV de ventas</button>
              <button className="btn" onClick={descargarCSVCortes} disabled={!cuts.length}>Descargar CSV de cortes</button>
              <button className="btn sec" onClick={copiarVentasTSV} disabled={!ventasReporte.length}>Copiar ventas (para Sheets)</button>
            </div>
            <h2 style={{ marginTop: 20 }}>Ventas por producto</h2>
            {products.map((p) => {
              const qty = ventasReporte.flatMap((s) => s.items || []).filter((i) => i.product_name === p.name).reduce((s, i) => s + Number(i.quantity), 0);
              const imp = ventasReporte.flatMap((s) => s.items || []).filter((i) => i.product_name === p.name).reduce((s, i) => s + Number(i.subtotal_cents), 0);
              return (<div key={p.id} className="row"><span>{p.name}</span><b>{qty} · {fmt(imp)}</b></div>);
            })}
            <h2 style={{ marginTop: 20 }}>Ventas por persona</h2>
            <p className="muted">Quién vendió cada venta (nombre de usuario o correo). Las ventas viejas, de antes de este cambio, aparecen como “Sin registro”.</p>
            <h3>Hoy</h3>
            {ventasPorPersonaHoy.length ? ventasPorPersonaHoy.map(([nombre, v]) => (
              <div key={nombre} className="row"><span>{nombre}</span><b>{v.count} {v.count === 1 ? "venta" : "ventas"} · {fmt(v.total_cents)}</b></div>
            )) : <p className="muted">Sin ventas hoy todavía.</p>}
            <h3>Del reporte</h3>
            {ventasPorPersonaReporte.length ? ventasPorPersonaReporte.map(([nombre, v]) => (
              <div key={nombre} className="row"><span>{nombre}</span><b>{v.count} {v.count === 1 ? "venta" : "ventas"} · {fmt(v.total_cents)}</b></div>
            )) : <p className="muted">Sin ventas registradas todavía.</p>}
          </div>
        )}

        {tab === "Personalizar" && (
          <div className="card">
            <h2>Personalizar — {settings.business_name}</h2>
            <label>Nombre del negocio</label>
            <input value={settings.business_name} onChange={(e) => setSettings({ ...settings, business_name: e.target.value })} />
            <label>Eslogan</label>
            <input value={settings.slogan || ""} onChange={(e) => setSettings({ ...settings, slogan: e.target.value })} />
            <label>Subir imagen del logo</label>
            {settings.logo_url ? (
              <div style={{ display: "flex", alignItems: "center", gap: 12, marginBottom: 8 }}>
                <img src={settings.logo_url} alt="Vista previa del logo" style={{ width: 72, height: 72, objectFit: "cover", borderRadius: "50%", background: "#fff", border: "1px solid #ddd" }} />
                <button className="btn sec" onClick={quitarLogo}>Quitar imagen</button>
              </div>
            ) : (
              <p className="muted">Sin imagen subida: se muestra el logo por defecto de EL RODEO.</p>
            )}
            <input type="file" accept="image/jpeg,image/png,image/webp" onChange={onLogoFile} />
            <p className="muted">JPG, PNG o WebP (máx. 10 MB). Se comprime a 512×512 px y menos de 200 KB. Recuerda pulsar “Guardar datos del negocio”. El icono de la app instalada en el celular no cambia desde aquí: es un archivo fijo de la app.</p>
            {logoMsg && <p>{logoMsg}</p>}
            <label>Color principal</label>
            <input type="color" value={settings.main_color || "#c2410c"} onChange={(e) => setSettings({ ...settings, main_color: e.target.value })} />
            <label>Dirección</label>
            <input value={settings.address || ""} onChange={(e) => setSettings({ ...settings, address: e.target.value })} />
            <label>Teléfono / WhatsApp</label>
            <input value={settings.phone || ""} onChange={(e) => setSettings({ ...settings, phone: e.target.value })} />
            <label>Correo</label>
            <input value={settings.email || ""} onChange={(e) => setSettings({ ...settings, email: e.target.value })} />
            <label>RFC</label>
            <input value={settings.rfc || ""} onChange={(e) => setSettings({ ...settings, rfc: e.target.value })} />
            <label>Horario</label>
            <input value={settings.hours || ""} onChange={(e) => setSettings({ ...settings, hours: e.target.value })} />
            <label>Mensaje del ticket</label>
            <input value={settings.ticket_message || ""} onChange={(e) => setSettings({ ...settings, ticket_message: e.target.value })} />
            <label>Fondo inicial de caja (centavos)</label>
            <input type="number" value={settings.initial_cash_cents ?? 50000} onChange={(e) => setSettings({ ...settings, initial_cash_cents: parseInt(e.target.value) || 0 })} />
            <button className="btn" onClick={guardarSettings}>Guardar datos del negocio</button>
            <h2 style={{ marginTop: 24 }}>Instalar como app</h2>
            <p className="muted">Instala el POS como app en el celular o la computadora para abrirlo sin internet, como una app normal, sin entrar al navegador.</p>
            {isStandalone ? (
              <p className="card msgcard">✅ Ya estás usando la app instalada.</p>
            ) : installEvent ? (
              <button className="btn" onClick={instalarApp}>Instalar app EL RODEO</button>
            ) : (
              <div className="card msgcard">
                <p style={{ marginTop: 0 }}><b>Para instalarla desde el navegador:</b></p>
                <p style={{ marginBottom: 4 }}>• <b>Android (Chrome):</b> menú ⋮ → “Instalar app” o “Agregar a pantalla principal”.</p>
                <p style={{ marginBottom: 4 }}>• <b>iPhone (Safari):</b> botón Compartir → “Agregar a inicio”.</p>
                <p style={{ marginBottom: 0 }}>• <b>Computadora (Chrome/Edge):</b> icono de instalar en la barra de dirección o menú → “Instalar EL RODEO POS”.</p>
              </div>
            )}
            {installMsg && <p style={{ marginTop: 8 }}>{installMsg}</p>}
            <p className="muted">La primera instalación y el primer login necesitan internet. Después, la app abre sin internet con la sesión ya iniciada y el menú cargado, y vende en modo offline.</p>
          </div>
        )}

        {tab === "Bitácora" && isAdmin && (
          <div>
            <h2>Bitácora de accesos</h2>
            <p className="muted">Últimos 100 accesos. Solo la ve la cuenta admin principal.</p>
            <button className="btn sec" onClick={cargarBitacora}>Actualizar</button>
            {logStatus === "missing" && (
              <p className="card" style={{ marginTop: 12 }}>Bitácora aún no activada en Supabase. Crea la tabla <b>access_log</b> con el SQL de README.md y recarga.</p>
            )}
            {logStatus === "error" && (
              <p className="card" style={{ marginTop: 12 }}>No se pudo leer la bitácora. Revisa la tabla access_log en Supabase.</p>
            )}
            {logStatus === "loading" && <p className="muted">Cargando bitácora…</p>}
            {logStatus === "ok" && !logEntries.length && <p className="muted">Sin accesos registrados todavía.</p>}
            {logEntries.map((l) => (
              <div key={l.id} className="row">
                <span>{new Date(l.created_at).toLocaleString("es-MX")} · {l.user_email || "—"}</span>
                <b>{l.action === "login" ? "Entrada" : l.action === "logout" ? "Salida" : l.action}</b>
              </div>
            ))}
          </div>
        )}

        {tab === "Usuarios" && isAdmin && (
          <div>
            <h2>Usuarios</h2>
            <p className="muted">Cuentas que pueden entrar al POS. Solo la ve la cuenta admin. Los usuarios nuevos entran con rol cajero por defecto.</p>
            <button className="btn sec" onClick={cargarUsuarios} disabled={usersStatus === "loading"}>Actualizar</button>
            {usersStatus === "no-service-key" && (
              <p className="card" style={{ marginTop: 12 }}>⚠️ La gestión de usuarios aún no está activada: falta la variable <b>SUPABASE_SERVICE_ROLE_KEY</b> en Cloudflare. Sin ella no se pueden crear ni administrar usuarios desde aquí. Pasos en README.md (sección "Usuarios y roles"). El resto del POS sigue funcionando normal.</p>
            )}
            {usersStatus === "error" && (
              <p className="card" style={{ marginTop: 12 }}>No se pudieron cargar los usuarios: {usersError || "revisa la configuración."}</p>
            )}
            {usersStatus === "loading" && <p className="muted">Cargando usuarios…</p>}
            {usersStatus === "ok" && (
              <>
                <div className="card" style={{ marginTop: 12, marginBottom: 16 }}>
                  <h2>Crear usuario</h2>
                  <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
                    <input style={{ flex: 2, minWidth: 180 }} type="email" placeholder="Correo (opcional), ej. cajero@correo.com" value={nuevoUsuario.email} onChange={(e) => setNuevoUsuario({ ...nuevoUsuario, email: e.target.value })} />
                    <input style={{ flex: 1, minWidth: 140 }} type="password" placeholder="Contraseña (mín. 6 caracteres)" value={nuevoUsuario.password} onChange={(e) => setNuevoUsuario({ ...nuevoUsuario, password: e.target.value })} />
                    <input style={{ flex: 1, minWidth: 140 }} placeholder="Usuario, ej. cajero1" value={nuevoUsuario.username} onChange={(e) => setNuevoUsuario({ ...nuevoUsuario, username: e.target.value })} />
                    <select style={{ maxWidth: 130 }} value={nuevoUsuario.role} onChange={(e) => setNuevoUsuario({ ...nuevoUsuario, role: e.target.value })}>
                      <option value="cajero">Cajero</option>
                      <option value="admin">Admin</option>
                    </select>
                    <button className="btn" onClick={crearUsuario} disabled={usersBusy}>{usersBusy ? "Creando…" : "Crear usuario"}</button>
                  </div>
                  <p className="muted" style={{ marginBottom: 0 }}>El correo es opcional: basta el nombre de usuario y la contraseña para entrar. Si no pones correo, el acceso se crea solo con el usuario. El usuario usa solo letras, números, guion bajo (_) y punto (.), mínimo 3 caracteres, sin espacios.</p>
                  {usersError && <p className="err" style={{ marginTop: 8 }}>{usersError}</p>}
                </div>
                {appUsers.map((u) => {
                  const bloqueado = !!u.banned_until && new Date(u.banned_until) > new Date();
                  const esYo = u.id === user?.id;
                  const esAdminPrincipal = (u.email || "").toLowerCase() === ADMIN_EMAIL;
                  return (
                    <div key={u.id} className="card" style={{ marginBottom: 10, opacity: bloqueado ? 0.6 : 1 }}>
                      <div className="row">
                        <span><b>{u.username ? `@${u.username}` : (u.email || "Sin correo")}</b>{u.username ? (u.internal_email ? " · correo interno, solo entra con su usuario" : ` · ${u.email}`) : " · sin usuario"} · {u.role === "admin" ? "Admin" : "Cajero"}{bloqueado ? " · ⛔ Desactivado" : ""}{esYo ? " · (tú)" : ""}</span>
                        <span className="muted">Creado: {new Date(u.created_at).toLocaleDateString("es-MX")} · Último acceso: {u.last_sign_in_at ? new Date(u.last_sign_in_at).toLocaleString("es-MX") : "nunca"}</span>
                      </div>
                      <div style={{ display: "flex", gap: 8, flexWrap: "wrap", marginTop: 8, alignItems: "center" }}>
                        <input style={{ maxWidth: 180 }} placeholder="Usuario, ej. cajero1" value={editUsername[u.id] ?? u.username ?? ""} onChange={(e) => setEditUsername((v) => ({ ...v, [u.id]: e.target.value }))} />
                        <button className="btn sec" disabled={usersBusy || (editUsername[u.id] ?? u.username ?? "") === (u.username ?? "")} onClick={() => guardarUsuario(u)}>Guardar usuario</button>
                        <span className="muted">{u.internal_email ? "Esta cuenta no tiene correo real: necesita un usuario para entrar." : "Vacío = entra solo con su correo."}</span>
                      </div>
                      <div style={{ display: "flex", gap: 8, flexWrap: "wrap", marginTop: 8 }}>
                        <select value={u.role} disabled={usersBusy || esYo || esAdminPrincipal} onChange={(e) => cambiarRolUsuario(u, e.target.value as "admin" | "cajero")}>
                          <option value="cajero">Cajero</option>
                          <option value="admin">Admin</option>
                        </select>
                        <button className="btn sec" disabled={usersBusy || esYo || esAdminPrincipal} onClick={() => toggleBloqueoUsuario(u)}>{bloqueado ? "Activar" : "Desactivar"}</button>
                        <button className="btn sec" disabled={usersBusy || esYo || esAdminPrincipal} onClick={() => eliminarUsuario(u)}>Eliminar</button>
                        <button className="btn sec" disabled={usersBusy || esYo || esAdminPrincipal} onClick={() => setResetPass((v) => ({ ...v, [u.id]: { pass: "", confirm: "" } }))}>Restablecer contraseña</button>
                      </div>
                      {resetPass[u.id] !== undefined && (
                        <div style={{ display: "flex", gap: 8, flexWrap: "wrap", marginTop: 8, alignItems: "center" }}>
                          <input style={{ maxWidth: 200 }} type="password" placeholder="Nueva contraseña (mín. 6)" value={resetPass[u.id].pass} onChange={(e) => setResetPass((v) => ({ ...v, [u.id]: { ...v[u.id], pass: e.target.value } }))} />
                          <input style={{ maxWidth: 200 }} type="password" placeholder="Confirmar contraseña" value={resetPass[u.id].confirm} onChange={(e) => setResetPass((v) => ({ ...v, [u.id]: { ...v[u.id], confirm: e.target.value } }))} />
                          <button className="btn" disabled={usersBusy} onClick={() => restablecerContrasena(u)}>Guardar nueva contraseña</button>
                          <button className="btn sec" disabled={usersBusy} onClick={() => setResetPass((v) => { const n = { ...v }; delete n[u.id]; return n; })}>Cancelar</button>
                          <span className="muted">Entra de inmediato con la contraseña nueva. Si estaba desactivado, sigue desactivado.</span>
                        </div>
                      )}
                    </div>
                  );
                })}
                {!appUsers.length && <p className="muted">Sin usuarios todavía.</p>}
              </>
            )}
          </div>
        )}
      </main>
    </div>
  );
}
