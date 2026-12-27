// Dashboard settings. Fill in from Supabase: Project Settings > API.
// The anon (public) key is meant to be published: the database only lets it
// read, never write (see supabase/schema.sql). Never put the service_role key here.
// Leave both empty to see the dashboard with simulated demo data.
window.DASHBOARD_CONFIG = {
  supabaseUrl: "",
  supabaseAnonKey: "",
  // A tent with no reading for this many minutes is flagged as stale.
  staleMinutes: 30,
};
