// Dashboard settings. Fill in from Supabase: Project Settings > API Keys.
// Use the publishable key (sb_publishable_..., or the legacy "anon" key). It is
// meant to be published: the database only lets it read, never write (see
// supabase/schema.sql). Never put the secret key here.
// Leave both empty to see the dashboard with simulated demo data.
window.DASHBOARD_CONFIG = {
  supabaseUrl: "https://uzyirofiezyjpnibabkp.supabase.co",
  supabaseAnonKey: "sb_publishable_GbbRPq41Cs8WwBkgafZe1g_252s1y8d",
  // A tent with no reading for this many minutes is flagged as stale.
  staleMinutes: 30,
};
