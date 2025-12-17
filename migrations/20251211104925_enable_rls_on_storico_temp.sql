-- Migration: Enable RLS and add service_role policy for storico_temp
-- Descrizione: This migration secures the `storico_temp` table by enabling Row-Level Security (RLS)
-- and ensuring that only the `service_role` (used by edge functions) has access to it.
-- This prevents the table from being publicly accessible via the API.

-- 1. Enable Row-Level Security on the table
ALTER TABLE public.storico_temp ENABLE ROW LEVEL SECURITY;

-- 2. Create a policy that allows all actions for the service_role.
-- The `USING (true)` and `WITH CHECK (true)` means the policy applies to all rows
-- for both access (SELECT) and modification (INSERT, UPDATE, DELETE).
CREATE POLICY "Allow full access for service_role"
ON public.storico_temp
FOR ALL
TO service_role
USING (true)
WITH CHECK (true);
