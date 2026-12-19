/*
 * Client del backend del portale.
 *
 * Espone:
 *   window.gildaApi.call(method, args) -> Promise
 *   window.gildaApi.getToken() / setToken() / clearToken()
 *   window.google.script.run            (shim di compatibilità)
 *
 * Il monolite legacy chiamava il backend con `google.script.run` (159 punti di
 * chiamata). Lo shim mantiene quella sintassi — `.withSuccessHandler(fn)
 * .withFailureHandler(fn).nomeMetodo(arg…)` — traducendola in una chiamata
 * HTTP, così il codice applicativo resta invariato durante la migrazione.
 *
 * Protocollo:
 *   POST {apiUrl}  Content-Type: text/plain
 *   body: {"method":"…","args":[…],"token":"…"}
 *   risposta: {"__gilda":1,"ok":true,"result":…} | {"__gilda":1,"ok":false,"error":"…","code":"…"}
 *
 * Funziona anche cross-origin (GitHub Pages → Apps Script /exec): Apps Script
 * risponde con Access-Control-Allow-Origin: *, e una POST text/plain senza
 * header custom né credenziali non fa partire il preflight. Niente JSONP:
 * il token resta nel corpo, mai nell'URL.
 *
 * Sessione: il backend emette un token al login (`verificaPasswordOrg`).
 * Il token viene salvato in sessionStorage e allegato a ogni richiesta; se il
 * backend risponde `code: "AUTH"` viene scartato e l'app riceve l'evento
 * `gilda:auth-expired`.
 */
(function () {
  "use strict";

  var cfg = window.GILDA_CONFIG || (window.GILDA_CONFIG = {});
  var TOKEN_KEY = "gilda.api.token";

  // ── Sessione ────────────────────────────────────────────────────────────
  function getToken() {
    try {
      return sessionStorage.getItem(TOKEN_KEY) || "";
    } catch (err) {
      return "";
    }
  }

  function setToken(token) {
    var value = String(token || "").trim();
    if (!value) return clearToken();
    try {
      sessionStorage.setItem(TOKEN_KEY, value);
    } catch (err) {
      /* storage non disponibile: il token resta solo in memoria */
      memoryToken = value;
    }
    return value;
  }

  var memoryToken = "";

  function readToken() {
    return getToken() || memoryToken;
  }

  function clearToken() {
    memoryToken = "";
    try {
      sessionStorage.removeItem(TOKEN_KEY);
    } catch (err) {
      /* niente da fare */
    }
  }

  // ── Trasporto ───────────────────────────────────────────────────────────
  function endpoint() {
    if (cfg.apiUrl) return String(cfg.apiUrl);
    return window.location.origin + "/api/run";
  }

  function toError(payload, fallback) {
    var message = (payload && (payload.error || payload.errore || payload.message)) || fallback;
    var error = new Error(message);
    if (payload && payload.code) error.code = payload.code;
    if (payload && payload.stack) error.stack = payload.stack;
    return error;
  }

  function unwrap(data) {
    if (data && typeof data === "object" && data.__gilda) {
      if (data.ok === false) throw toError(data, "Errore dal backend");
      if (data.result && typeof data.result === "object" && data.result.token) {
        setToken(data.result.token);
      }
      return data.result;
    }
    return data;
  }

  function safeParse(text) {
    try {
      return JSON.parse(text);
    } catch (err) {
      return text;
    }
  }

  function handleFailure(err) {
    // Solo una sessione realmente scaduta deve riportare l'utente al login:
    // se il token non c'era (pagina appena aperta), l'errore AUTH riguarda
    // una chiamata fatta prima del login e va lasciato al chiamante.
    if (err && err.code === "AUTH" && readToken()) {
      clearToken();
      try {
        window.dispatchEvent(new CustomEvent("gilda:auth-expired", { detail: { message: err.message } }));
      } catch (e) {
        /* CustomEvent non disponibile: ignora */
      }
    }
    throw err;
  }

  function fetchCall(method, args) {
    var timeout = Number(cfg.timeoutMs) || 30000;
    var controller = typeof AbortController === "function" ? new AbortController() : null;
    var timer = controller ? setTimeout(function () { controller.abort(); }, timeout) : null;

    return fetch(endpoint(), {
      method: "POST",
      headers: { "Content-Type": "text/plain;charset=utf-8" },
      body: JSON.stringify({ method: method, args: args || [], token: readToken() }),
      signal: controller ? controller.signal : undefined
    })
      .then(function (response) {
        return response.text().then(function (text) {
          if (!response.ok) throw toError(safeParse(text), "HTTP " + response.status);
          return unwrap(safeParse(text));
        });
      })
      .catch(function (err) {
        if (err && err.name === "AbortError") throw new Error("Richiesta scaduta (" + timeout + " ms)");
        throw err;
      })
      .then(
        function (result) { return result; },
        function (err) { return handleFailure(err); }
      )
      .finally(function () {
        if (timer) clearTimeout(timer);
      });
  }

  // ── Letture già su Supabase (Edge Functions) ────────────────────────────
  // Instradate solo se cfg.supabaseUrl è impostato: con la configurazione vuota tutto resta su GAS.
  var SUPABASE_FUNZIONI = {
    getFasceEtaConfig: "fasce-eta",
    getCollaboratoriAttivi: "collaboratori-pubblici",
    getEventiConSessioni: "eventi-sessioni",
    getTavoliPerSessione: "tavoli-sessione"
  };

  // Le letture dirette devono essere veloci: oltre questo tempo si passa ad Apps Script.
  var SUPABASE_TIMEOUT_MS = 8000;

  // Scritture dirette: niente ripiego su Apps Script, perché una richiesta arrivata ma senza risposta rifatta due volte duplicherebbe la prenotazione.
  var SUPABASE_SCRITTURE = { registraPrenotazioneMulti: "registra-prenotazione" };
  var SUPABASE_SCRITTURA_TIMEOUT_MS = 30000;

  function scritturaDiretta(method, args) {
    if (!SUPABASE_SCRITTURE[method]) return "";
    // Le sessioni aggiunte a una prenotazione esistente restano su Apps Script.
    var p = args && args[0];
    if (method === "registraPrenotazioneMulti" && p && p.sessioniAggiunte && p.sessioniAggiunte.length) return "";
    return SUPABASE_SCRITTURE[method];
  }

  function supabaseCall(method, args, funzione, timeoutMs) {
    var timeout = timeoutMs || SUPABASE_TIMEOUT_MS;
    var controller = typeof AbortController === "function" ? new AbortController() : null;
    var timer = controller ? setTimeout(function () { controller.abort(); }, timeout) : null;
    var base = String(cfg.supabaseUrl).replace(/\/+$/, "");
    var chiave = String(cfg.supabaseAnonKey || "");

    return fetch(base + "/functions/v1/" + (funzione || SUPABASE_FUNZIONI[method]), {
      method: "POST",
      headers: { "Content-Type": "application/json", apikey: chiave, Authorization: "Bearer " + chiave },
      body: JSON.stringify({ args: args || [] }),
      signal: controller ? controller.signal : undefined
    })
      .then(function (response) {
        return response.text().then(function (text) {
          if (!response.ok) throw toError(safeParse(text), "HTTP " + response.status);
          return unwrap(safeParse(text));
        });
      })
      .catch(function (err) {
        if (err && err.name === "AbortError") throw new Error("Richiesta scaduta (" + timeout + " ms)");
        throw err;
      })
      .finally(function () {
        if (timer) clearTimeout(timer);
      });
  }

  function chiamaBackend(method, args) {
    if (!method) return Promise.reject(new Error("Metodo backend mancante"));
    // La pagina sta passando alla cartella giusta: nessuna chiamata (es. un OTP non va consumato due volte).
    if (cfg.redirecting) return new Promise(function () {});
    var viaGas = function () { return cfg.transport === "gas" ? gasCall(method, args || []) : fetchCall(method, args || []); };
    // Supabase non risponde o è in manutenzione: la stessa lettura si rifà su Apps Script.
    var scrittura = cfg.supabaseUrl ? scritturaDiretta(method, args) : "";
    if (scrittura) return supabaseCall(method, args || [], scrittura, SUPABASE_SCRITTURA_TIMEOUT_MS);
    if (cfg.supabaseUrl && SUPABASE_FUNZIONI[method]) return supabaseCall(method, args || []).catch(viaGas);
    return viaGas();
  }

  // ── Statistiche interne: solo conteggi, senza dati personali, mai bloccanti ──
  var LOGIN_RUOLO = {
    verificaPasswordOrg: "organizzatore",
    verificaPasswordMembro: "master",
    verificaOtpMembro: "master",
    verificaOtpUtente: "utente",
    verificaOtpDaLink: "utente",
    riscattaLinkUtente: "utente",
    verificaAccessoCollaboratore: "collaboratore"
  };
  var PAGINE_STAT = { prenotazione: "index", utente: "utente", organizzatore: "organizzatore", master: "master", accoglienza: "accoglienza", feedback: "feedback" };

  function conta(method, valore) {
    try { chiamaBackend(method, [valore]).catch(function () {}); } catch (err) { /* conteggio perso, la pagina va avanti */ }
  }

  function call(method, args) {
    var p = chiamaBackend(method, args);
    if (LOGIN_RUOLO[method]) {
      p = p.then(function (r) {
        if (r && r.ok) conta("statRegistraAccesso", LOGIN_RUOLO[method]);
        return r;
      });
    }
    return p;
  }

  var paginaStat = PAGINE_STAT[String(cfg.pagina || "prenotazione").toLowerCase()];
  if (paginaStat && !cfg.redirecting) conta("statRegistraVisita", paginaStat);

  var nativeRunGetter = null;
  try {
    var scriptObj = window.google && window.google.script;
    var cursor = scriptObj;
    while (cursor && !nativeRunGetter) {
      var runDesc = Object.getOwnPropertyDescriptor(cursor, "run");
      if (runDesc && runDesc.get) nativeRunGetter = runDesc.get.bind(scriptObj);
      cursor = Object.getPrototypeOf(cursor);
    }
  } catch (err) {
    nativeRunGetter = null;
  }

  function gasCall(method, args) {
    return new Promise(function (resolve, reject) {
      var runner = (window.__gildaRunGet && window.__gildaRunGet()) || window.__gildaRun || (nativeRunGetter ? nativeRunGetter() : null);
      if (!runner || !runner.withSuccessHandler) {
        reject(new Error("google.script.run non è disponibile"));
        return;
      }
      var settled = false;
      var timer = setTimeout(function () {
        if (settled) return;
        settled = true;
        reject(new Error("Il server non risponde. Ricarica la pagina."));
      }, cfg.timeoutMs || 30000);
      function fine(fn, value) {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        fn(value);
      }
      runner
        .withSuccessHandler(function (payload) {
          try {
            fine(resolve, unwrap(payload));
          } catch (err) {
            try {
              handleFailure(err);
            } catch (rethrown) {
              fine(reject, rethrown);
            }
          }
        })
        .withFailureHandler(function (err) {
          fine(reject, err instanceof Error ? err : new Error(String(err && err.message || err || "Errore dal backend")));
        })
        .apiEsegui(method, args || [], readToken());
    });
  }

  window.gildaApi = {
    call: call,
    endpoint: endpoint,
    transport: function () { return cfg.transport === "gas" ? "gas" : "fetch"; },
    getToken: readToken,
    setToken: setToken,
    clearToken: clearToken
  };

  // ── Shim google.script.run ───────────────────────────────────────────────
  // Ogni accesso a `google.script.run` crea una catena nuova, con handler
  // isolati: stesso comportamento del runtime Apps Script.
  function createChain() {
    var state = { success: null, failure: null };
    var target = {};

    var proxy = new Proxy(target, {
      get: function (obj, prop) {
        if (prop === "withSuccessHandler") {
          return function (fn) { state.success = fn; return proxy; };
        }
        if (prop === "withFailureHandler") {
          return function (fn) { state.failure = fn; return proxy; };
        }
        if (prop in obj) return obj[prop];
        if (typeof prop === "string" && prop.charAt(0) !== "_") {
          return function () {
            var args = Array.prototype.slice.call(arguments);
            var onSuccess = state.success;
            var onFailure = state.failure;
            call(prop, args).then(
              function (result) { if (onSuccess) onSuccess(result); },
              function (err) { if (onFailure) onFailure(err); }
            );
          };
        }
        return undefined;
      }
    });

    return proxy;
  }

  window.google = window.google || {};
  window.google.script = window.google.script || {};
  try {
    Object.defineProperty(window.google.script, "run", {
      configurable: true,
      get: function () { return createChain(); }
    });
  } catch (err) {
    /* Il runtime Apps Script non lascia sostituire run: restano le funzioni native. */
  }
})();
