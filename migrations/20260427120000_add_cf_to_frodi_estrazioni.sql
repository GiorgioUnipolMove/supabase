-- Migration: aggiunge colonna cf (codice fiscale utente) a frodi_estrazioni.
-- Scopo: abilitare analisi parallela "stesso CF -> N contratti" oltre alla
-- esistente "stesso device -> N contratti", anche cross-canale (web + app).
-- Sorgente: colonna evar149 dei feed Adobe Analytics web/app
--   - app: "User CF (eVar149)"
--   - web: "User Fiscal Code (eVar149)"

ALTER TABLE public.frodi_estrazioni
  ADD COLUMN IF NOT EXISTS cf TEXT NULL;

CREATE INDEX IF NOT EXISTS idx_frodi_estrazioni_cf
  ON public.frodi_estrazioni (cf)
  WHERE cf IS NOT NULL;

COMMENT ON COLUMN public.frodi_estrazioni.cf IS
  'Codice fiscale utente (evar149). NULL per righe importate prima del 2026-04-27 o quando il CF non e presente nel feed.';
