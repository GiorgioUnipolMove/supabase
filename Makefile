FRODI_COMBINED_ARGS ?= --min-contracts 2 --max-contracts 2 --skip-email
BACKFILL_ESTRAZIONI_ARGS ?= --days 30 --source all

.PHONY: frodi-combined frodi-combined-start frodi-combined-continue frodi-combined-status
.PHONY: frodi-combined-resume frodi-lookup frodi-lookup-start frodi-lookup-continue frodi-lookup-status frodi-lookup-resume
.PHONY: backfill-estrazioni backfill-estrazioni-dry

frodi-combined:
	node scripts/run-elabora-frodi-storico-combined.mjs auto $(FRODI_COMBINED_ARGS)

frodi-combined-resume:
	node scripts/run-elabora-frodi-storico-combined.mjs auto --job-id $(JOB_ID)

frodi-combined-start:
	node scripts/run-elabora-frodi-storico-combined.mjs start $(FRODI_COMBINED_ARGS)

frodi-combined-continue:
	node scripts/run-elabora-frodi-storico-combined.mjs continue --job-id $(JOB_ID)

frodi-combined-status:
	node scripts/run-elabora-frodi-storico-combined.mjs status --job-id $(JOB_ID)

frodi-lookup:
	node scripts/run-elabora-frodi-lookup.mjs auto

frodi-lookup-resume:
	node scripts/run-elabora-frodi-lookup.mjs auto --job-id $(JOB_ID)

frodi-lookup-start:
	node scripts/run-elabora-frodi-lookup.mjs start

frodi-lookup-continue:
	node scripts/run-elabora-frodi-lookup.mjs continue --job-id $(JOB_ID)

frodi-lookup-status:
	node scripts/run-elabora-frodi-lookup.mjs status --job-id $(JOB_ID)

backfill-estrazioni:
	node scripts/backfill-frodi-estrazioni.mjs $(BACKFILL_ESTRAZIONI_ARGS)

backfill-estrazioni-dry:
	node scripts/backfill-frodi-estrazioni.mjs $(BACKFILL_ESTRAZIONI_ARGS) --dry-run
