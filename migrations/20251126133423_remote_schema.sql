drop extension if exists "pg_net";

create sequence "public"."elaborazioni_frodi_id_seq";


  create table "public"."elaborazioni_frodi" (
    "id" bigint not null default nextval('public.elaborazioni_frodi_id_seq'::regclass),
    "timestamp" timestamp without time zone not null,
    "status" text not null,
    "file_input" text not null,
    "file_output" text not null,
    "id_validi" integer,
    "righe_elaborate" integer,
    "errore" text,
    "created_at" timestamp without time zone default now()
      );


alter table "public"."elaborazioni_frodi" enable row level security;


  create table "public"."processed_contracts" (
    "id" uuid not null default gen_random_uuid(),
    "marketing_id" text not null,
    "contratto" text not null,
    "contract_hash" text not null,
    "elaboration_date" timestamp with time zone default now(),
    "created_at" timestamp with time zone default now()
      );


alter table "public"."processed_contracts" enable row level security;

alter sequence "public"."elaborazioni_frodi_id_seq" owned by "public"."elaborazioni_frodi"."id";

CREATE UNIQUE INDEX elaborazioni_frodi_pkey ON public.elaborazioni_frodi USING btree (id);

CREATE INDEX idx_elaborazioni_status ON public.elaborazioni_frodi USING btree (status);

CREATE INDEX idx_elaborazioni_timestamp ON public.elaborazioni_frodi USING btree ("timestamp" DESC);

CREATE INDEX idx_processed_contracts_cleanup ON public.processed_contracts USING btree (elaboration_date);

CREATE INDEX idx_processed_contracts_composite ON public.processed_contracts USING btree (marketing_id, contratto);

CREATE INDEX idx_processed_contracts_elaboration_date ON public.processed_contracts USING btree (elaboration_date DESC);

CREATE UNIQUE INDEX processed_contracts_contract_hash_key ON public.processed_contracts USING btree (contract_hash);

CREATE UNIQUE INDEX processed_contracts_pkey ON public.processed_contracts USING btree (id);

alter table "public"."elaborazioni_frodi" add constraint "elaborazioni_frodi_pkey" PRIMARY KEY using index "elaborazioni_frodi_pkey";

alter table "public"."processed_contracts" add constraint "processed_contracts_pkey" PRIMARY KEY using index "processed_contracts_pkey";

alter table "public"."processed_contracts" add constraint "processed_contracts_contract_hash_key" UNIQUE using index "processed_contracts_contract_hash_key";

set check_function_bodies = off;

CREATE OR REPLACE FUNCTION public.cleanup_old_contracts()
 RETURNS TABLE(deleted_count integer)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_deleted_count integer;
BEGIN
  DELETE FROM processed_contracts
  WHERE elaboration_date < NOW() - INTERVAL '30 days';
  
  GET DIAGNOSTICS v_deleted_count = ROW_COUNT;
  
  RETURN QUERY SELECT v_deleted_count;
END;
$function$
;

CREATE OR REPLACE FUNCTION public.insert_processed_contract(p_marketing_id text, p_contratto text, p_contract_hash text)
 RETURNS TABLE(success boolean, message text)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
BEGIN
  INSERT INTO processed_contracts (marketing_id, contratto, contract_hash)
  VALUES (p_marketing_id, p_contratto, p_contract_hash)
  ON CONFLICT (contract_hash) DO NOTHING;
  
  RETURN QUERY SELECT true::boolean, 'Contract inserted or already exists'::text;
  
EXCEPTION WHEN OTHERS THEN
  RETURN QUERY SELECT false::boolean, SQLERRM::text;
END;
$function$
;

CREATE OR REPLACE FUNCTION public.is_contract_processed(p_marketing_id text, p_contratto text)
 RETURNS TABLE(is_processed boolean, last_date timestamp with time zone)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
BEGIN
  RETURN QUERY
  SELECT 
    EXISTS(
      SELECT 1 FROM processed_contracts
      WHERE marketing_id = p_marketing_id
        AND contratto = p_contratto
        AND elaboration_date > NOW() - INTERVAL '30 days'
    ) as is_processed,
    MAX(elaboration_date) as last_date
  FROM processed_contracts
  WHERE marketing_id = p_marketing_id
    AND contratto = p_contratto
    AND elaboration_date > NOW() - INTERVAL '30 days';
END;
$function$
;

grant delete on table "public"."elaborazioni_frodi" to "anon";

grant insert on table "public"."elaborazioni_frodi" to "anon";

grant references on table "public"."elaborazioni_frodi" to "anon";

grant select on table "public"."elaborazioni_frodi" to "anon";

grant trigger on table "public"."elaborazioni_frodi" to "anon";

grant truncate on table "public"."elaborazioni_frodi" to "anon";

grant update on table "public"."elaborazioni_frodi" to "anon";

grant delete on table "public"."elaborazioni_frodi" to "authenticated";

grant insert on table "public"."elaborazioni_frodi" to "authenticated";

grant references on table "public"."elaborazioni_frodi" to "authenticated";

grant select on table "public"."elaborazioni_frodi" to "authenticated";

grant trigger on table "public"."elaborazioni_frodi" to "authenticated";

grant truncate on table "public"."elaborazioni_frodi" to "authenticated";

grant update on table "public"."elaborazioni_frodi" to "authenticated";

grant delete on table "public"."elaborazioni_frodi" to "service_role";

grant insert on table "public"."elaborazioni_frodi" to "service_role";

grant references on table "public"."elaborazioni_frodi" to "service_role";

grant select on table "public"."elaborazioni_frodi" to "service_role";

grant trigger on table "public"."elaborazioni_frodi" to "service_role";

grant truncate on table "public"."elaborazioni_frodi" to "service_role";

grant update on table "public"."elaborazioni_frodi" to "service_role";

grant delete on table "public"."processed_contracts" to "anon";

grant insert on table "public"."processed_contracts" to "anon";

grant references on table "public"."processed_contracts" to "anon";

grant select on table "public"."processed_contracts" to "anon";

grant trigger on table "public"."processed_contracts" to "anon";

grant truncate on table "public"."processed_contracts" to "anon";

grant update on table "public"."processed_contracts" to "anon";

grant delete on table "public"."processed_contracts" to "authenticated";

grant insert on table "public"."processed_contracts" to "authenticated";

grant references on table "public"."processed_contracts" to "authenticated";

grant select on table "public"."processed_contracts" to "authenticated";

grant trigger on table "public"."processed_contracts" to "authenticated";

grant truncate on table "public"."processed_contracts" to "authenticated";

grant update on table "public"."processed_contracts" to "authenticated";

grant delete on table "public"."processed_contracts" to "service_role";

grant insert on table "public"."processed_contracts" to "service_role";

grant references on table "public"."processed_contracts" to "service_role";

grant select on table "public"."processed_contracts" to "service_role";

grant trigger on table "public"."processed_contracts" to "service_role";

grant truncate on table "public"."processed_contracts" to "service_role";

grant update on table "public"."processed_contracts" to "service_role";


  create policy "Allow insert all"
  on "public"."elaborazioni_frodi"
  as permissive
  for insert
  to public
with check (true);



  create policy "Allow select all"
  on "public"."elaborazioni_frodi"
  as permissive
  for select
  to public
using (true);



  create policy "Allow delete all processed_contracts"
  on "public"."processed_contracts"
  as permissive
  for delete
  to public
using (true);



  create policy "Allow insert all processed_contracts"
  on "public"."processed_contracts"
  as permissive
  for insert
  to public
with check (true);



  create policy "Allow select all processed_contracts"
  on "public"."processed_contracts"
  as permissive
  for select
  to public
using (true);



  create policy "Allow service role to insert 1qge3k6_0"
  on "storage"."objects"
  as permissive
  for insert
  to public
with check (((bucket_id = 'frodi-output'::text) AND (auth.role() = 'service_role'::text)));



