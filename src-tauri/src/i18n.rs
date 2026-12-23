//! Native-side texts (menus, tray, errors told to the page, the Wi-Fi welcome
//! page) in English (default) and Italian. The choice is the web app's
//! language: the page tells it with `set_locale`, it is kept in the store.

use std::sync::RwLock;

use tauri::AppHandle;
use tauri_plugin_store::StoreExt;

const STORE: &str = "settings.json";
const KEY: &str = "locale";

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Locale {
    En,
    It,
}

impl Locale {
    pub fn parse(s: &str) -> Option<Locale> {
        match s {
            "en" => Some(Locale::En),
            "it" => Some(Locale::It),
            _ => None,
        }
    }

    pub fn code(self) -> &'static str {
        match self {
            Locale::En => "en",
            Locale::It => "it",
        }
    }
}

static CURRENT: RwLock<Locale> = RwLock::new(Locale::En);

pub fn current() -> Locale {
    CURRENT.read().map(|l| *l).unwrap_or(Locale::En)
}

fn set_current(locale: Locale) {
    if let Ok(mut l) = CURRENT.write() {
        *l = locale;
    }
}

/// Loads the saved language (call once at startup).
pub fn init(app: &AppHandle) {
    let saved = app.store(STORE).ok().and_then(|s| s.get(KEY)).and_then(|v| v.as_str().and_then(Locale::parse));
    if let Some(l) = saved {
        set_current(l);
    }
}

/// Validates, remembers and applies a language.
pub fn set(app: &AppHandle, locale: &str) -> Result<Locale, String> {
    let l = Locale::parse(locale).ok_or_else(|| format!("unsupported locale: {locale}"))?;
    let store = app.store(STORE).map_err(fault)?;
    store.set(KEY, l.code());
    store.save().map_err(fault)?;
    set_current(l);
    Ok(l)
}

/// Text for `key` in the current language.
pub fn tr(key: &str) -> &'static str {
    lookup(current(), key)
}

/// Text with `{name}` placeholders filled.
pub fn trf(key: &str, vars: &[(&str, &str)]) -> String {
    vars.iter().fold(tr(key).to_string(), |s, (k, v)| s.replace(&format!("{{{k}}}"), v))
}

/// A fault of this device (a file, the store, a certificate, the window) as the page
/// tells it: in the user's language, the system's own words kept after it (there is no
/// server log to look them up in; a caller that only logs it logs these words).
pub fn fault(e: impl std::fmt::Display) -> String {
    trf("err.system", &[("err", &e.to_string())])
}

fn lookup(locale: Locale, key: &str) -> &'static str {
    match TABLE.iter().find(|(k, _, _)| *k == key) {
        Some((_, en, it)) => match locale {
            Locale::En => en,
            Locale::It => it,
        },
        None => "",
    }
}

/// (key, English, Italian).
const TABLE: &[(&str, &str, &str)] = &[
    // Tray and menus
    ("tray.none", "No active timer", "Nessun timer attivo"),
    ("tray.pause", "Pause", "Pausa"),
    ("tray.resume", "Resume", "Riprendi"),
    ("tray.stop", "Stop and log…", "Ferma e registra…"),
    ("tray.quick_start", "Start timer…", "Avvia timer…"),
    ("tray.show", "Open inkledger", "Apri inkledger"),
    ("tray.quit", "Quit inkledger", "Esci da inkledger"),
    ("tray.widget", "Floating widget", "Widget flottante"),
    ("menu.server", "Server", "Server"),
    ("menu.manage", "Manage servers…", "Gestisci server…"),
    ("menu.go", "Go", "Vai"),
    ("menu.back", "Back", "Indietro"),
    ("menu.forward", "Forward", "Avanti"),
    // Global shortcuts
    ("shortcut.start", "Start a timer", "Avvia un timer"),
    ("shortcut.toggle", "Pause / resume the timer", "Pausa / riprendi il timer"),
    ("shortcut.show", "Show inkledger", "Mostra inkledger"),
    // Errors told to the page
    ("err.invalid_address", "Invalid address", "Indirizzo non valido"),
    ("err.use_http", "Use an http or https address", "Usa un indirizzo http o https"),
    ("err.no_credentials", "The address can't contain credentials", "L'indirizzo non può contenere credenziali"),
    ("err.no_host", "Address without a host", "Indirizzo senza host"),
    ("err.not_inkledger", "This doesn't look like an inkledger server", "Non sembra un server inkledger"),
    ("err.no_response", "no response", "nessuna risposta"),
    ("err.refused", "connection refused or wrong protocol", "connessione rifiutata o protocollo errato"),
    ("err.network", "network error", "errore di rete"),
    (
        "err.unreachable_ts",
        "{place} is unreachable ({why}). Check that Tailscale is running on this device and on the server.",
        "{place} non raggiungibile ({why}). Controlla che Tailscale sia attivo su questo dispositivo e sul server.",
    ),
    (
        "err.unreachable_local",
        "{place} is unreachable ({why}). Is the server running on this computer?",
        "{place} non raggiungibile ({why}). Il server è avviato su questo computer?",
    ),
    (
        "err.unreachable_other",
        "{place} is unreachable ({why}). Check the address and the network.",
        "{place} non raggiungibile ({why}). Controlla l'indirizzo e la rete.",
    ),
    ("err.no_window", "Window not found", "Finestra non trovata"),
    ("err.untrusted_page", "Only the app's own pages and saved servers can do that", "Solo le pagine dell'app e i server salvati possono farlo"),
    ("lan.bad_name", "Not a network name: {name}", "Non è un nome di rete: {name}"),
    ("err.invalid_name", "Invalid name", "Nome non valido"),
    ("profile.remove_title", "Remove a server from this app?", "Rimuovere un server da questa app?"),
    (
        "profile.remove_body",
        "The page of {page} asks to remove {server}. That server also loses its permission to run Claude Code here and its agent link.",
        "La pagina di {page} chiede di rimuovere {server}. Quel server perde anche il permesso di eseguire Claude Code qui e il suo collegamento per gli agenti.",
    ),
    ("err.setting_unavailable", "Setting not available on this system", "Impostazione non disponibile su questo sistema"),
    ("err.not_on_mobile", "Not available on mobile", "Non disponibile su mobile"),
    // Updates (update.rs)
    ("update.unreachable", "The server can't tell its version right now", "Il server ora non sa dire la sua versione"),
    ("update.bad_version", "The server's version can't be read", "La versione del server non si legge"),
    (
        "update.no_release",
        "This server runs a build with no published release: there is nothing to update to",
        "Questo server usa una build senza release pubblicata: non c'è nulla a cui aggiornare",
    ),
    (
        "update.mismatch",
        "The release found doesn't match this server's version: nothing was installed",
        "La release trovata non corrisponde alla versione del server: non è stato installato nulla",
    ),
    ("update.not_newer", "This app is already at that version or newer", "Questa app è già a quella versione o più recente"),
    ("update.none", "Check for the update first", "Prima cerca l'aggiornamento"),
    ("err.system", "Something went wrong on this device ({err})", "Qualcosa non ha funzionato su questo dispositivo ({err})"),
    // Tailscale
    ("ts.not_installed", "Tailscale is not installed on this computer", "Tailscale non è installato su questo computer"),
    (
        "ts.approve",
        "Tailscale asks you to approve Serve: open {link} and confirm, then try again.",
        "Tailscale chiede di approvare Serve: apri {link} e conferma, poi riprova.",
    ),
    (
        "ts.https_off",
        "HTTPS certificates are off on the tailnet: Tailscale admin console → DNS → HTTPS Certificates → Enable, then try again.",
        "Nella tailnet i certificati HTTPS sono spenti: console di Tailscale → DNS → HTTPS Certificates → Enable, poi riprova.",
    ),
    ("ts.serve_failed", "Tailscale did not enable Serve: {out}", "Tailscale non ha attivato Serve: {out}"),
    (
        "ts.only_this_server",
        "Only the server this window shows from this computer (localhost) can be published",
        "Si può pubblicare solo il server che questa finestra mostra da questo computer (localhost)",
    ),
    // Wi-Fi sharing
    ("lan.only_this_mac", "Only a server on this computer can be shared", "Si può condividere solo un server di questo computer"),
    (
        "lan.only_localhost",
        "Only a server on this computer (localhost) can be shared",
        "Si può condividere solo un server di questo computer (localhost)",
    ),
    (
        "lan.no_network",
        "No local network: this computer is not connected to a Wi-Fi or a network",
        "Nessuna rete locale: il computer non è collegato a una Wi-Fi o a una rete",
    ),
    ("lan.port_busy", "Port {port} is busy: {err}", "Porta {port} occupata: {err}"),
    ("lan.bad_cert", "invalid certificate", "certificato non valido"),
    ("lan.bad_ca", "invalid CA", "CA non valida"),
    ("lan.bad_key", "invalid key", "chiave non valida"),
    (
        "lan.profile_desc",
        "Certificate to open inkledger on the local network of the computer running inkledger.",
        "Certificato per aprire inkledger sulla rete locale del computer su cui gira inkledger.",
    ),
    // The Desk chat's code tools (code.rs)
    ("code.allow_title", "Let the chat read this repository?", "Permettere alla chat di leggere questo repository?"),
    (
        "code.allow_message",
        "{server} asks to let the Desk chat's local model read the files and the git history of:\n\n{path}\n\nRead only: nothing is changed, and the files never go to the server, only what the model quotes. You can allow it once; it is remembered for this server.",
        "{server} chiede che il modello locale della chat della Scrivania possa leggere i file e la cronologia git di:\n\n{path}\n\nSolo lettura: nulla viene modificato e i file non vanno al server, solo ciò che il modello cita. Basta permetterlo una volta: viene ricordato per questo server.",
    ),
    ("code.allow", "Allow", "Permetti"),
    ("code.deny", "Don't allow", "Non permettere"),
    ("agent.no_home", "The home folder can't be found", "Non si trova la cartella dell'utente"),
    ("agent.only_mac", "Linking a coding agent needs the inkledger app for macOS or Windows", "Per collegare un agente di programmazione serve l'app inkledger per macOS o Windows"),
    ("agent.confirm_title", "Let coding agents read your issues?", "Permettere agli agenti di programmazione di leggere le tue issue?"),
    ("agent.confirm_body", "Coding agents on this computer (Claude Code with the inkledger plugin) will be able to list and read your issues on {server}. Next you choose whether they may also write plans and resolutions. The key stays in the system's credential store (Keychain, Credential Manager); you can unlink at any time.", "Gli agenti di programmazione su questo computer (Claude Code con il plugin inkledger) potranno elencare e leggere le tue issue su {server}. Poi scegli se possono anche scrivere piani e risoluzioni. La chiave resta nell'archivio delle credenziali del sistema (Portachiavi, Gestione credenziali); puoi scollegare in qualsiasi momento."),
    ("agent.confirm_write_title", "Also let them write plans and resolutions?", "Permettere anche di scrivere piani e risoluzioni?"),
    ("agent.confirm_write_body", "Coding agents will also be able to save plans and resolutions for your issues on {server}, in your name: teammates who hold those issues see them. Don't allow keeps the link read only. To change your mind later, link again: the new key replaces the old one.", "Gli agenti di programmazione potranno anche salvare piani e risoluzioni delle tue issue su {server}, a tuo nome: i colleghi che hanno quelle issue li vedono. Non permettere lascia il collegamento in sola lettura. Per cambiare idea più tardi, ricollega: la nuova chiave sostituisce quella vecchia."),
    ("agent.confirm_issues_title", "Also let them comment and change status on the tracker?", "Permettere anche di commentare e cambiare stato sul tracker?"),
    ("agent.confirm_issues_body", "Coding agents will also be able to comment on your issues and move them to another status on their tracker (Jira, GitHub…) for {server}, in your name: everyone on the tracker sees it. Each write waits for your approval in inkledger before it goes out. Don't allow keeps the tracker read only.", "Gli agenti di programmazione potranno anche commentare le tue issue e spostarle in un altro stato sul loro tracker (Jira, GitHub…) per {server}, a tuo nome: tutti sul tracker lo vedono. Ogni scrittura aspetta la tua approvazione in inkledger prima di partire. Non permettere lascia il tracker in sola lettura."),
    ("agent.confirm_timers_title", "Also let them track time on your issues?", "Permettere anche di registrare il tempo sulle tue issue?"),
    ("agent.confirm_timers_body", "Coding agents will also be able to start and stop your timers on {server} for the issues they work on: a timer starts when an agent begins working on an issue and stops when the work is done or the session goes quiet. Nothing is logged by itself: you confirm the time as for any timer, and approve in inkledger each time an agent asks to log time for work already done, or to correct or delete time you logged. Don't allow keeps your timers and your time in your hands only.", "Gli agenti di programmazione potranno anche avviare e fermare i tuoi timer su {server} per le issue su cui lavorano: un timer parte quando un agente inizia a lavorare su un'issue e si ferma quando il lavoro è finito o la sessione resta inattiva. Niente viene registrato da solo: confermi il tempo come per ogni timer, e approvi in inkledger ogni volta che un agente chiede di registrare tempo per lavoro già fatto, o di correggere o eliminare tempo che hai registrato. Non permettere lascia i timer e il tuo tempo solo nelle tue mani."),
    ("agent.not_confirmed", "Confirm the link in the dialog first", "Conferma prima il collegamento nella finestra di dialogo"),
    ("agent.not_linkable", "Only a server reached over HTTPS, or on this computer, can be linked: over plain http on the network the key could be read", "Si può collegare solo un server raggiunto in HTTPS o su questo computer: in http sulla rete la chiave potrebbe essere letta"),
    ("agent.untrusted_cert", "This computer doesn't trust the certificate of {server}: install the server's CA (ca.crt) among the system's trusted root authorities, then link again", "Questo computer non si fida del certificato di {server}: installa la CA del server (ca.crt) tra le autorità di certificazione radice attendibili del sistema, poi ricollega"),
    ("agent.cert_not_valid", "The certificate of {server} isn't valid for that address (another name or IP, or out of date): open the server by a name or address its certificate covers, then link again", "Il certificato di {server} non vale per questo indirizzo (un altro nome o IP, o scaduto): apri il server con un nome o un indirizzo coperto dal certificato, poi ricollega"),
    ("agent.bad_key", "That is not an agent key", "Non è una chiave agente"),
    ("code.no_dialog", "Allowing a repository needs the macOS or Windows app", "Per permettere un repository serve l'app per macOS o Windows"),
    ("code.bad_root", "{path} is not an absolute path or a path from home (~/)", "{path} non è un percorso assoluto o dalla home (~/)"),
    ("code.no_root", "No folder at {path} on this computer", "Nessuna cartella {path} su questo computer"),
    ("code.not_allowed", "{path} isn't allowed yet: allow it from the chat first", "{path} non è ancora permesso: permettilo prima dalla chat"),
    ("code.leaves", "{path} leaves the repository: use a path relative to its root, without ..", "{path} esce dal repository: usa un percorso relativo alla radice, senza .."),
    ("code.private", "{path} is private (version control or secrets): it is never read", "{path} è privato (controllo versione o segreti): non viene mai letto"),
    ("code.broad_root", "{path} is a whole disk or your home folder: choose a project's folder", "{path} è un disco intero o la tua cartella home: scegli la cartella di un progetto"),
    ("code.not_found", "No such file or folder: {path}", "File o cartella inesistente: {path}"),
    ("code.not_a_folder", "{path} is not a folder", "{path} non è una cartella"),
    ("code.not_a_file", "{path} is not a file", "{path} non è un file"),
    ("code.not_text", "{path} is too big or not a text file", "{path} è troppo grande o non è un file di testo"),
    ("code.past_end", "{path} has {count} lines", "{path} ha {count} righe"),
    ("code.bad_pattern", "{pattern} is not a valid pattern", "{pattern} non è uno schema valido"),
    ("code.bad_commit", "{commit} is not a commit id (hex digits)", "{commit} non è l'id di un commit (cifre esadecimali)"),
    ("code.no_git", "git is not installed on this computer", "git non è installato su questo computer"),
    ("code.git_slow", "git took too long", "git ha impiegato troppo"),
    ("code.git_failed", "git failed: {err}", "git non è riuscito: {err}"),
    // Issue planning with the user's own Claude Code (ai_local.rs)
    ("ai.consent_title", "Let inkledger run your Claude Code?", "Permettere a inkledger di usare il tuo Claude Code?"),
    (
        "ai.consent_manual",
        "{server} asks to run your Claude Code ({program}) to plan the issues you ask it to.\n\nIt reads the repository folders you allowed for this server, never the files the project excludes or secrets such as .env and keys, and changes nothing. What it reads goes to Anthropic with your Claude account, as when you use Claude Code yourself; the plan is stored on the server.",
        "{server} chiede di usare il tuo Claude Code ({program}) per pianificare le issue che gli chiedi.\n\nLegge le cartelle dei repository che hai permesso per questo server, mai i file esclusi dal progetto né segreti come .env e chiavi, e non modifica nulla. Ciò che legge va ad Anthropic con il tuo account Claude, come quando usi Claude Code da solo; il piano viene salvato sul server.",
    ),
    (
        "ai.consent_auto",
        "{server} asks to run your Claude Code ({program}) to plan issues, also on its own when an issue is assigned to you, while this app is open.\n\nIt reads the repository folders you allowed for this server, never the files the project excludes or secrets such as .env and keys, and changes nothing. What it reads goes to Anthropic with your Claude account and uses your Claude allowance; the plan is stored on the server. You can stop it in Settings.",
        "{server} chiede di usare il tuo Claude Code ({program}) per pianificare le issue, anche da solo quando ti viene assegnata un'issue, mentre questa app è aperta.\n\nLegge le cartelle dei repository che hai permesso per questo server, mai i file esclusi dal progetto né segreti come .env e chiavi, e non modifica nulla. Ciò che legge va ad Anthropic con il tuo account Claude e usa il tuo utilizzo di Claude; il piano viene salvato sul server. Puoi fermarlo dalle Impostazioni.",
    ),
    ("ai.no_program", "Claude Code is not installed on this computer", "Claude Code non è installato su questo computer"),
    ("ai.busy", "Claude Code is already planning an issue on this computer", "Claude Code sta già pianificando un'issue su questo computer"),
    ("ai.bad_job", "The server sent a planning run this app can't take ({what})", "Il server ha inviato una pianificazione che questa app non può eseguire ({what})"),
    // Wi-Fi welcome page (served to phones)
    ("welcome.title", "inkledger on the local network", "inkledger sulla rete locale"),
    (
        "welcome.intro",
        "The computer “{mac}” shares inkledger on this Wi-Fi, over an encrypted connection. Once only, install its certificate.",
        "Il computer «{mac}» condivide inkledger su questa Wi-Fi, con una connessione cifrata. Una volta sola, installa il suo certificato.",
    ),
    ("welcome.step1", "1. Install the certificate", "1. Installa il certificato"),
    (
        "welcome.ios",
        "<b>iPhone:</b> Settings → Profile Downloaded → Install. Then Settings → General → About → Certificate Trust Settings → turn on “{ca}”.",
        "<b>iPhone:</b> Impostazioni → Profilo scaricato → Installa. Poi Impostazioni → Generali → Info → Impostazioni certificati attendibili → attiva «{ca}».",
    ),
    (
        "welcome.android",
        "<b>Android:</b> Settings → Security → Encryption &amp; credentials → Install a certificate → CA certificate → ikl-ca.crt.",
        "<b>Android:</b> Impostazioni → Sicurezza → Crittografia e credenziali → Installa un certificato → Certificato CA → ikl-ca.crt.",
    ),
    (
        "welcome.fingerprint",
        "Before trusting the certificate, compare the SHA-256 fingerprint your phone shows for it with the one in the inkledger app on that computer (this page alone proves nothing):",
        "Prima di fidarti del certificato, confronta l'impronta SHA-256 che il telefono mostra per esso con quella nell'app inkledger su quel computer (questa pagina da sola non prova nulla):",
    ),
    ("welcome.step2", "2. Open inkledger", "2. Apri inkledger"),
    (
        "welcome.note",
        "In the Android app add one of these addresses as a server; on iPhone open it in Safari and add it to the Home Screen.",
        "Nell'app Android aggiungi uno di questi indirizzi come server; su iPhone aprilo in Safari e aggiungilo alla schermata Home.",
    ),
];

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_key_has_both_languages_and_matching_placeholders() {
        let holes = |s: &str| {
            let mut v: Vec<String> = s.split('{').skip(1).filter_map(|p| p.split('}').next().map(str::to_string)).collect();
            v.sort();
            v
        };
        for (k, en, it) in TABLE {
            assert!(!en.is_empty() && !it.is_empty(), "{k}");
            assert_eq!(holes(en), holes(it), "{k}");
        }
        let mut keys: Vec<_> = TABLE.iter().map(|t| t.0).collect();
        keys.sort();
        keys.dedup();
        assert_eq!(keys.len(), TABLE.len());
    }

    #[test]
    fn looks_up_by_language() {
        assert_eq!(lookup(Locale::En, "err.invalid_name"), "Invalid name");
        assert_eq!(lookup(Locale::It, "err.invalid_name"), "Nome non valido");
        assert_eq!(Locale::parse("fr"), None);
        assert_eq!(Locale::parse("it"), Some(Locale::It));
    }

    #[test]
    fn a_fault_keeps_the_system_words_after_the_users() {
        let told = fault("Permission denied (os error 13)");
        assert!(told.ends_with("(Permission denied (os error 13))"), "{told}");
        assert!(told.len() > "(Permission denied (os error 13))".len());
    }
}
