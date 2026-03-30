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
- **Soglia:** `N_MINIMO` hardcoded in `index.ts` (attualmente `= 2`, soglia effettiva `>= N_MINIMO+1`)
- **Canali:** Web + App elaborati separatamente, output unificato
- **Deduplicazione:** NO (ogni estrazione è indipendente)
- **Campi extra:** Include geo (Countries, States, Cities)
- **Output:** Email con allegato + statistiche per canale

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
- **Chunking:** 10.000 righe per invocazione, elabora web poi app senza truncare staging
- **Deduplicazione:** NO
- **Output CSV:** Colonne normalizzate `Device ID, Contratto, Countries, States, Cities, Canale` (Web/App)
- **Naming file GCS:** `storico_web_YYYYMMDD_YYYYMMDD.zip` e `storico_app_YYYYMMDD_YYYYMMDD.zip`
- **Parametri:** `{ "min_contracts": 2, "max_contracts": 2 }` per estrarre esattamente 2 contratti

### 5. `elabora_frodi_lookup` — Lookup contratti per lista Device ID
- **Frequenza:** On-demand (richieste una tantum tipo quella di Pietro)
- **Sorgente:** File `lookup_*.csv` in GCS (colonne: `DEVICE ID`, `CANALE`) + file storici web+app
- **Chunking:** Stesso approccio di storico_combined per i file storici
- **Output CSV:** Tutti i contratti trovati per i Device ID forniti, con colonna `Canale`
- **Naming file GCS:** `lookup_device_ids.csv` + `storico_web_*.zip` + `storico_app_*.zip`
- **Parametri:** `{}` (nessun parametro richiesto, legge tutto da GCS)

---

## Database

### Tabelle

| Tabella | Scopo | RLS |
|---|---|---|
| `elaborazioni_frodi` | Log di ogni esecuzione | Public read/insert |
| `processed_contracts` | Cache deduplicazione 30gg | Public CRUD |
| `storico_temp` | Staging import storico | Service role only |
| `storico_output_temp` | Staging output filtrato | Service role only |

### Funzioni principali

| Funzione | Scopo |
|---|---|
| `crea_output_storico_filtrato(min, max, source)` | Filtra device per range contratti, timeout 120s |
| `filtra_storico_1_2_contratti()` | Filtra device con 1-2 contratti unici |
| `cleanup_old_contracts()` | Elimina contratti > 30 giorni |
| `truncate_staging_tables()` | Svuota staging (più efficiente di DELETE) |
| `insert_processed_contract(...)` | Inserisce contratto processato (ON CONFLICT DO NOTHING) |
| `is_contract_processed(...)` | Controlla se contratto già processato negli ultimi 30gg |

---

## Logica Soglie

La soglia determina quanti contratti unici un device deve avere per essere considerato sospetto.

```
contratti.size > N_MINIMO  →  soglia effettiva >= N_MINIMO + 1
```

| Funzione | N_MINIMO attuale | Soglia effettiva | Dove cambiarlo |
|---|---|---|---|
| `elabora_frodi_gcs` | env var `N_MINIMO` (default 2) | >= 3 | Env var su Supabase |
| `elabora_frodi_bisettimanale` | `const N_MINIMO = 2` in `index.ts:22` | >= 3 | `index.ts` riga 22 |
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
| 2026-03-30 | Nuova funzione lookup contratti per lista Device ID | elabora_frodi_lookup |
