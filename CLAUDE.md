# unipolMove — Supabase Fraud Detection System

> **IMPORTANTE:** Aggiorna questo file ogni volta che apporti modifiche al servizio (funzioni, schema DB, soglie, logica di business).

---

## Panoramica

Sistema di **fraud detection** per Unipol Move. Analizza dati di Marketing ID e contratti da Adobe Analytics (via Google Cloud Storage) per identificare dispositivi sospetti (un singolo device associato a troppi contratti).

---

## Architettura

```
Google Cloud Storage (CSV/ZIP)
        ↓
Edge Functions (Deno/TypeScript)
        ↓
PostgreSQL (staging + processing)
        ↓
Output: Email (Resend) + GCS Storage
```

---

## Edge Functions

### 1. `elabora_frodi_gcs` — Analisi giornaliera
- **Frequenza:** Giornaliera (via cron-job.org)
- **Sorgente:** File CSV in GCS (dati recenti)
- **Soglia:** `N_MINIMO` da env var (default 2) → flagga ID con `> N_MINIMO` contratti unici
- **Deduplicazione:** Sì — finestra 30 giorni via `processed_contracts` (SHA256 hash)
- **Output:** Email + log in `elaborazioni_frodi`

### 2. `elabora_frodi_bisettimanale` — Analisi bi-settimanale (7 giorni)
- **Frequenza:** 2x settimana (lunedì/giovedì, via cron-job.org)
- **Sorgente:** File `input_7days_web_*` e `input_7days_app_*` da GCS
- **Soglia:** `N_MINIMO` hardcoded in `index.ts` (attualmente `= 1`, soglia effettiva `>= N_MINIMO+1` = `>= 2`)
- **Canali:** Web + App elaborati separatamente, output unificato
- **Deduplicazione:** NO (ogni estrazione è indipendente)
- **Campi extra:** Include geo (Countries, States, Cities)
- **Analisi storica rolling:** Dopo l'analisi corrente (7gg), interroga `frodi_estrazioni` su tutta la finestra 30gg via `frodi_get_suspect_devices_rolling` e `frodi_get_suspect_cf_rolling` (contratti deduplicati cross-date). Intercetta device/CF che distribuiscono i contratti su più estrazioni, mai sopra soglia singolarmente ma sospetti in cumulato
- **Output:** Email con fino a 2 allegati:
  - `output_bisettimanale_*.csv` — sospetti estrazione corrente (se presenti)
  - `output_storico_bisettimanale_*.csv` — nuovi sospetti solo da storico 30gg (se presenti, non già nel corrente)
  - Se nessun sospetto in entrambe le analisi → email "tutto ok" senza allegati

### 3. `elabora_frodi_storico` — Elaborazione storico bulk
- **Frequenza:** On-demand
- **Sorgente:** File ZIP da GCS (anni di dati)
- **Chunking:** 10.000 righe per invocazione (gestisce CPU limit 2s)
- **Batch DB:** 5.000 righe per transazione
- **Deduplicazione:** NO
- **Output:** File CSV (allegato se < 10 MB, signed URL se > 10 MB) + email

### 4. `elabora_frodi_storico_combined` — Storico combinato Web + App
- **Frequenza:** On-demand
- **Sorgente:** Due file in GCS: uno con "STORICO" senza "app" (web) + uno con "STORICO" + "app"
- **Orchestrazione:** Job-based per piano Supabase Free (`action: start | continue | status`)
- **Chunking:** 1 chunk per invocazione (`CHUNK_SIZE=2500`, `BATCH_SIZE=500`), elabora web poi app senza truncare staging
- **Start lazy:** non conta più tutte le righe all'avvio; legge header/totali solo quando servono
- **Idempotenza:** tabella chunk completati per evitare duplicazioni su retry
- **Riutilizzo staging:** se i fingerprint dei file GCS web/app coincidono con l’ultimo dataset già caricato, salta l’import e va direttamente in aggregazione
- **Deduplicazione:** NO
- **Output CSV:** Colonne normalizzate `Device ID, Contratto, Countries, States, Cities, Canale` (Web/App)
- **Naming file GCS:** `storico_web_YYYYMMDD_YYYYMMDD.zip` e `storico_app_YYYYMMDD_YYYYMMDD.zip`
- **Parametri start:** `{ "action": "start", "min_contracts": 2, "max_contracts": 2, "skip_email": true }`
- **Parametri continue:** `{ "action": "continue", "job_id": "..." }`
- **Parametri status:** `{ "action": "status", "job_id": "..." }`
- **Runner locale:** `node scripts/run-elabora-frodi-storico-combined.mjs auto --min-contracts 2 --max-contracts 2 --skip-email`
- **Env runner locale:** copia `.env.frodi-combined.example` in `.env.frodi-combined.local` e imposta `FRODI_COMBINED_KEY`
- **Make target:** `make frodi-combined` oppure `make frodi-combined-status JOB_ID=...`

### 5. `elabora_frodi_lookup` — Lookup contratti per lista Device ID
- **Frequenza:** On-demand (richieste una tantum tipo quella di Pietro)
- **Sorgente:** File `lookup_*.csv` in GCS (colonne: `DEVICE ID`, `CANALE`) + file storici web+app
- **Orchestrazione:** Job-based per piano Supabase Free (`action: start | continue | status`)
- **Chunking:** 1 chunk per invocazione (`CHUNK_SIZE=2500`, `BATCH_SIZE=500`)
- **Idempotenza:** tabella chunk completati per evitare duplicazioni su retry
- **Riutilizzo staging:** se lo storico web/app già caricato in `storico_temp` corrisponde ai file GCS correnti, salta il reimport e fa solo il match dei Device ID
- **Output CSV:** Tutti i contratti trovati per i Device ID forniti, con colonna `Canale`
- **Naming file GCS:** `lookup_device_ids.csv` + `storico_web_*.zip` + `storico_app_*.zip`
- **Parametri start:** `{ "action": "start", "skip_email": false }`
- **Parametri continue:** `{ "action": "continue", "job_id": "..." }`
- **Parametri status:** `{ "action": "status", "job_id": "..." }`
- **Runner locale:** `node scripts/run-elabora-frodi-lookup.mjs auto`
- **Make target:** `make frodi-lookup` oppure `make frodi-lookup-status JOB_ID=...`

### 6. `backfill_frodi_estrazioni` — Backfill storico 30gg in `frodi_estrazioni`
- **Frequenza:** On-demand (una tantum per popolare `frodi_estrazioni` dopo la prima deploy, o per ricostruire dopo gap)
- **Sorgente:** File `input_*.csv` in GCS (esclude `output_`, `lookup_`, `STORICO`), aggiornati negli ultimi N giorni
- **Canali gestiti:** `web` (input_7days_web_*), `app` (input_7days_app_*), `daily` (altri input_*)
- **Orchestrazione:** Job-based per piano Supabase Free (`action: start | continue | status`)
- **Chunking:** 1 file GCS per invocazione, upsert in batch di 500 righe
- **Insert:** Upsert in `frodi_estrazioni` con `ignoreDuplicates` su `(marketing_id, contratto, canale, extraction_date)`
- **Stato job:** tabella `frodi_backfill_jobs` (files, current_index, totali, last_error)
- **Parametri start:** `{ "action": "start", "days": 30, "source": "web|app|daily|all" }`
- **Parametri continue:** `{ "action": "continue", "job_id": "..." }`
- **Parametri status:** `{ "action": "status", "job_id": "..." }`
- **Runner locale:** `node scripts/run-backfill-frodi-estrazioni.mjs auto --days 30 --source all`
- **Env runner locale:** `.env.frodi-combined.local` con `FRODI_BACKFILL_URL` + `FRODI_BACKFILL_KEY` (fallback su `SB_SERVICE_ROLE_KEY`)
- **Secrets edge function:** `SB_URL`, `SB_SERVICE_ROLE_KEY`, `GCS_BUCKET`, `GCS_KEY_JSON` (già configurati)
- **Make target:** `make backfill-estrazioni` oppure `make backfill-estrazioni-resume JOB_ID=...`

---

## Database

### Tabelle

| Tabella | Scopo | RLS |
|---|---|---|
| `elaborazioni_frodi` | Log di ogni esecuzione | Public read/insert |
| `processed_contracts` | Cache deduplicazione 30gg | Public CRUD |
| `storico_temp` | Staging import storico | Service role only |
| `storico_output_temp` | Staging output filtrato | Service role only |
| `frodi_combined_jobs` | Stato job per storico combined | Service role only |
| `frodi_combined_job_chunks` | Chunk completati per storico combined | Service role only |
| `frodi_lookup_jobs` | Stato job per lookup | Service role only |
| `frodi_lookup_job_chunks` | Chunk completati per lookup | Service role only |
| `frodi_staging_state` | Stato del dataset storico caricato in `storico_temp` | Service role only |
| `frodi_estrazioni` | Storico rolling 30gg delle estrazioni grezze (web/app/daily) per analisi ad-hoc via SQL. Include `cf` (codice fiscale, evar149) per analisi parallele device/CF | Service role only |
| `frodi_backfill_jobs` | Stato job per backfill_frodi_estrazioni (1 file GCS per invocazione) | Service role only |

### Funzioni principali

| Funzione | Scopo |
|---|---|
| `crea_output_storico_filtrato(min, max, source)` | Filtra device per range contratti, timeout 120s |
| `cleanup_old_contracts()` | Elimina contratti `processed_contracts` > 30 giorni |
| `cleanup_old_estrazioni()` | Elimina righe `frodi_estrazioni` > 30 giorni |
| `truncate_staging_tables()` | Svuota staging (più efficiente di DELETE) |

---

## Logica Soglie

La soglia determina quanti contratti unici un device deve avere per essere considerato sospetto.

```
contratti.size > N_MINIMO  →  soglia effettiva >= N_MINIMO + 1
```

| Funzione | N_MINIMO attuale | Soglia effettiva | Dove cambiarlo |
|---|---|---|---|
| `elabora_frodi_gcs` | env var `N_MINIMO` (default 2) | >= 3 | Env var su Supabase |
| `elabora_frodi_bisettimanale` | `const N_MINIMO = 1` in `index.ts:29` | >= 2 | `index.ts` riga 29 |
| `elabora_frodi_storico` | parametro funzione DB | variabile | Chiamata a `crea_output_storico_filtrato` |

---

## CSV Column Detection

Le colonne vengono rilevate per nome (case-insensitive). Se Adobe Analytics cambia i nomi, il parsing si rompe silenziosamente.

| Campo | Web | App |
|---|---|---|
| Marketing ID | `Marketing Cloud ID`, `eVar101` | `Experience Cloud ID (ECID)`, `eVar25` |
| Contratto | `Telepedaggio Contratto`, `eVar186` | `Order ID`, `eVar17` |
| Geo | `GeoSegmentation Countries/States`, `Cities` | stessi |

---

## Servizi Esterni

| Servizio | Uso | Config |
|---|---|---|
| Google Cloud Storage | Input CSV/ZIP + output file | `GCS_BUCKET`, `GCS_KEY_JSON` (JWT RSA manuale) |
| Resend | Invio email risultati | `RESEND_API_KEY`, `EMAIL_SENDER`, `EMAIL_RECIPIENTS` |
| cron-job.org | Trigger automatico funzioni | Rilevato da campo `trigger` nel body |

---

## Env Vars (per funzione)

```
SB_URL, SB_SERVICE_ROLE_KEY   # Tutte le funzioni
GCS_BUCKET, GCS_KEY_JSON      # Tutte le funzioni
RESEND_API_KEY                # Tutte le funzioni
EMAIL_SENDER, EMAIL_RECIPIENTS # Tutte le funzioni
N_MINIMO                      # Solo elabora_frodi_gcs
DEDUPLICATION_ENABLED         # Solo elabora_frodi_gcs
```

---

## Changelog

| Data | Modifica | Funzione |
|---|---|---|
| 2025-11-26 | Schema iniziale, tabelle fraud detection | DB |
| 2025-12-11 | Staging tables storico, ottimizzazione JOIN, expression index | DB + storico |
| 2025-12-12 | Security hardening: RLS, search_path, SECURITY DEFINER | DB |
| 2025-12-15 | Parametri min/max range contratti | DB |
| 2025-12-17 | Supporto multi-source (web/app), normalizzazione UPPERCASE | DB + storico |
| 2026-03-30 | Commenti aggiornati a >= N_MINIMO+1, soglia aggiunta alla mail | bisettimanale |
| 2026-03-30 | Nuova funzione storico combinato web+app con colonna Canale | elabora_frodi_storico_combined |
| 2026-03-30 | Refactor combined per piano Free: job state, chunk idempotenti, start lazy | elabora_frodi_storico_combined + DB |
| 2026-03-30 | Nuova funzione lookup contratti per lista Device ID | elabora_frodi_lookup |
| 2026-03-30 | Refactor lookup per piano Free: job state, chunk idempotenti, runner locale | elabora_frodi_lookup + DB |
| 2026-03-30 | Fix invio allegati email grandi senza stack overflow in base64 | elabora_frodi_storico_combined + elabora_frodi_lookup |
| 2026-03-30 | Aumento chunk size job-based da 1000 a 2500 mantenendo batch insert a 500 | elabora_frodi_storico_combined + elabora_frodi_lookup |
| 2026-03-30 | Reuse automatico di `storico_temp` tramite fingerprint GCS e stato staging condiviso | elabora_frodi_storico_combined + elabora_frodi_lookup + DB |
| 2026-04-21 | Nuova tabella `frodi_estrazioni` (rolling 30gg) popolata da bisettimanale + daily; drop di `filtra_storico_1_2_contratti`, `insert_processed_contract`, `is_contract_processed` (orfane) | DB + bisettimanale + gcs |
| 2026-04-21 | Nuova edge function `backfill_frodi_estrazioni` (job-based, 1 file GCS per invocazione) + tabella `frodi_backfill_jobs`; rimpiazza lo script locale | backfill_frodi_estrazioni + DB + scripts |
| 2026-04-27 | Aggiunta colonna `cf` (evar149) a `frodi_estrazioni` + parsing in bisettimanale, daily e backfill. Match keyword: `evar149` / `user cf` (app) / `user fiscal code` (web). Output email/CSV invariato — CF resta in DB per future analisi parallele device/CF | DB + bisettimanale + gcs + backfill |
| 2026-04-27 | Refactor bisettimanale a flow DB-based: analisi spostata da TS in-memory a SQL function `frodi_get_suspect_devices(p_extraction_date, p_min_contratti, p_canali[])`. Aggiunti: log start/update con `run_id` propagato a `frodi_estrazioni.run_id`, ingestion per-canale isolata in try/catch, stats calcolate dal result set SQL. Output email/CSV byte-per-byte identico al pre-refactor. `filtraCSVBisettimanale` deprecato (rimuovere dopo 2026-05-15) | DB + bisettimanale |
| 2026-04-27 | Aggiunta analisi cluster CF nella bisettimanale: nuova SQL function `frodi_get_suspect_cf(p_extraction_date, p_min_contratti, p_canali[])` (raggruppa per cf, anche cross-canale web+app). CSV output unificato con colonne `Marketing Cloud ID, Telepedaggio Contratto, Canale, CF Hash, Countries, States, Cities, Tipo Sospetto` (device \| cf). Email con due sezioni stats (device + CF) | DB + bisettimanale |
| 2026-05-19 | Aggiunta analisi storica rolling 30gg in bisettimanale: nuove SQL function `frodi_get_suspect_devices_rolling` e `frodi_get_suspect_cf_rolling` (contratti deduplicati cross-data, intera finestra `frodi_estrazioni`). Se emergono nuovi sospetti non presenti nell'estrazione corrente: secondo CSV allegato `output_storico_bisettimanale_YYYY-MM-DD.csv` + sezione aggiuntiva nell'email. Se storico coincide con corrente: email standard invariata | DB + bisettimanale |
| 2026-06-17 | Abbassata soglia bisettimanale da `>= 3` a `>= 2` contratti (`N_MINIMO` da 2 a 1 in `index.ts:29`). Si applica a tutte e 4 le analisi (device/cf, corrente/storico rolling) e al testo soglia in email | bisettimanale |
| 2026-07-30 | Fix parsing `EMAIL_RECIPIENTS`: `.filter(e => e.trim())` non rimuoveva gli spazi (verificava solo la truthiness senza mutare la stringa). Ora `.map(e => e.trim()).filter(e => e)` in tutte le 5 edge function che leggono questa env var | gcs + bisettimanale + storico + storico_combined + lookup |
| 2026-07-30 | Investigato errore Resend "Domain is not verified" sulla bisettimanale (run 286, 30/7 9:30). Verificati e confermati corretti: `EMAIL_RECIPIENTS`/`EMAIL_SENDER` (digest secrets), API key Resend Full Access, nessun dominio custom registrato, nessun mismatch col destinatario. Retry con payload identico (stessi 2 allegati) pochi minuti dopo (run 287): consegna riuscita. Conclusione: blip transitorio lato piattaforma Resend, non riproducibile, nessuna azione di codice necessaria oltre al fix trimming sopra | bisettimanale |
