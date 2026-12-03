"""Print the SQL that creates the base `jobs` table.

Only needed for the optional "bring your own Supabase database" setup. The files in
supabase/migrations/ alter this table, so it has to exist before they are applied.
Run the printed SQL once in your project's SQL editor (or with psql), then apply
the migrations in order. This script connects to nothing and needs no keys.

Usage: python src/scripts/setup_db.py
"""

BASE_SCHEMA_SQL = """
CREATE EXTENSION IF NOT EXISTS postgis;

CREATE TABLE IF NOT EXISTS jobs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  title TEXT NOT NULL,
  company TEXT NOT NULL,
  location_label TEXT,
  location GEOGRAPHY(POINT) NOT NULL,
  coords FLOAT8[],
  salary TEXT,
  workType TEXT,
  status TEXT DEFAULT 'Available',
  created_at TIMESTAMPTZ DEFAULT now()
);

CREATE INDEX IF NOT EXISTS jobs_geo_idx ON jobs USING GIST (location);
"""

if __name__ == "__main__":
    print(BASE_SCHEMA_SQL.strip())
