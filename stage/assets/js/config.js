/*
 * Configurazione runtime del portale.
 *
 * Deve essere caricato PRIMA di api-client.js e app.js: i valori qui sotto
 * sostituiscono quelli che nel monolite arrivavano dal template Apps Script
 * (`<?= uuid ?>`, `<?= mode ?>`, …).
 *
 * Ordine di caricamento in index.html:
 *   1. config.js      ← default derivati dalla query string
 *   2. /api/config.js ← override forniti dal backend (se disponibile)
 *   3. api-client.js
 *   4. bootstrap.js
 *   5. app.js
 *
 * Parametri di query riconosciuti:
 *   ?uuid=…            area utente / invito
 *   ?pagina=…          prenotazione | utente | feedback | organizzatore | accoglienza | master | partner
 *   ?mode=org          forza la vista organizzatore
 *   ?membroToken=…&membroId=…
 *   ?collaboratoreId=…
 *   ?token=…           token invito co-prenotante
 *   ?evento=…&sessione=…  parametri del modulo feedback
 */
(function () {
  "use strict";

  var params = new URLSearchParams(window.location.search);
  var get = function (key) {
    var value = params.get(key);
    return value === null ? "" : String(value).trim();
  };

  // Nomi di pagina di prima (link già inviati e pagine WordPress)
  var DI_PRIMA = { master: "membri", partner: "collaboratori", collaboratore: "collaboratori", sede: "collaboratori" };
  var pagina = get("pagina");
  pagina = DI_PRIMA[pagina.toLowerCase()] || pagina;
  var baseUrl = window.location.origin + window.location.pathname;
  var redirect = "";

  // Pagine separate (GitHub Pages): ogni cartella ha <html data-pagina="…">.
  // I link con ?pagina=… (email, WordPress) vengono portati alla cartella giusta.
  var paginaFile = document.documentElement.getAttribute("data-pagina") || "";
  paginaFile = DI_PRIMA[paginaFile] || paginaFile;
  if (paginaFile) {
    var cartelle = {
      prenotazione: "", utente: "utente", organizzatore: "organizzatore", membri: "membri",
      collaboratori: "collaboratori", accoglienza: "accoglienza", feedback: "feedback"
    };
    var qui = paginaFile === "prenotazione" ? "" : paginaFile;
    var root = window.location.pathname.replace(/[^/]*$/, "");
    if (qui) root = root.replace(/[^/]+\/$/, "");
    baseUrl = window.location.origin + root;

    // Stesse regole di paginaFile() in pack-gas-ui.js; sulle sottopagine conta solo ?pagina=.
    var richiesta = pagina.toLowerCase();
    if (!richiesta && !qui) {
      if (get("mode") === "org") richiesta = "organizzatore";
      else if (get("membroId") || get("mid") || get("master") || get("masterId")) richiesta = "membri";
      else if (get("collaboratoreId") || get("sid") || get("collaboratore") || get("sedeId") || get("sede")) richiesta = "collaboratori";
      else if (get("uuid")) richiesta = "utente";
    }
    if (Object.prototype.hasOwnProperty.call(cartelle, richiesta) && cartelle[richiesta] !== qui) {
      var dest = cartelle[richiesta];
      redirect = window.location.origin + root + (dest ? dest + "/" : "") + window.location.search + window.location.hash;
    }
    if (!pagina && qui) pagina = qui;
  }
  var mode = get("mode") || (pagina === "organizzatore" ? "org" : "");

  var stagePages = window.location.hostname === "gildadeidadi.github.io" && /^\/stage\//.test(window.location.pathname);

  var config = {
    uuid: get("uuid"),
    mode: mode,
    pagina: pagina,
    otp: get("otp") || get("codice"),
    membroToken: get("membroToken") || get("masterToken") || get("mt"),
    membroId: get("membroId") || get("mid") || get("masterId"),
    collaboratoreId: get("collaboratoreId") || get("sid") || get("collaboratore") || get("sedeId") || get("sede") ||
      ((pagina === "collaboratori") ? get("uuid") : ""),
    inviteToken: get("token") || get("invite"),
    buildId: "",
    orgNome: "Gilda dei Dadi",
    headerImageUrl: "",
    headerBackgroundImageUrl: "",
    webappUrlUtente: baseUrl,
    webappUrlMembro: baseUrl,
    webappUrlCollaboratore: baseUrl,
    feedbackParams: { evento: get("evento"), sessione: get("sessione") },
    // Endpoint del backend. Vuoto = stesso origin, path /api/run.
    apiUrl: "",
    // Supabase per le letture già migrate (Edge Functions). Vuoto = tutto su GAS.
    // La chiave anon è pubblica per progetto: le tabelle restano chiuse con RLS.
    // Attive solo sulla copia stage di GitHub Pages: prod legge ancora i fogli e non deve toccare questo database.
    supabaseUrl: stagePages ? "https://vfiknzctqqcvphvfobhw.supabase.co" : "",
    supabaseAnonKey: stagePages ? "sb_publishable_DDQhkaeQmXxzuaqKkISs1A_572CANN3" : "",
    // "fetch" (default) | "gas" (pagina servita da Apps Script, google.script.run)
    transport: "",
    // getDatiOrganizzatore("full") con i dati reali supera i 30 s: sotto i 90 la dashboard resterebbe con dati vecchi.
    timeoutMs: 90000,
    redirecting: redirect
  };

  window.GILDA_CONFIG = Object.assign(config, window.GILDA_CONFIG || {});
  if (redirect) window.location.replace(redirect);
})();
