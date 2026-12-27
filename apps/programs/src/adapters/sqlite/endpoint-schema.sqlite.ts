export const SCHEMA = `
CREATE TABLE IF NOT EXISTS endpoints(run TEXT PRIMARY KEY, record TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS endpoint_stream_cursors(
  run TEXT NOT NULL,
  cap_id TEXT NOT NULL,
  source TEXT NOT NULL,
  watch TEXT,
  cursor INTEGER NOT NULL,
  PRIMARY KEY(run, cap_id)
);
CREATE TABLE IF NOT EXISTS endpoint_channel_reads(
  run TEXT NOT NULL,
  cap_id TEXT NOT NULL,
  cursor INTEGER NOT NULL,
  id TEXT NOT NULL UNIQUE,
  channel TEXT NOT NULL,
  PRIMARY KEY(run, cap_id, cursor)
);
CREATE TABLE IF NOT EXISTS service_tickets(
  service_id TEXT NOT NULL,
  run TEXT NOT NULL,
  ticket_id TEXT NOT NULL,
  capacity INTEGER,
  revision TEXT NOT NULL,
  state TEXT NOT NULL,
  seq INTEGER NOT NULL,
  PRIMARY KEY(service_id, run)
);
CREATE TABLE IF NOT EXISTS service_dispatches(
  run TEXT NOT NULL,
  operation TEXT NOT NULL,
  launch TEXT NOT NULL,
  PRIMARY KEY(run, operation)
);
CREATE TABLE IF NOT EXISTS service_endpoints(
  service_id TEXT PRIMARY KEY,
  record TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS workspace_locks(
  environment_id TEXT PRIMARY KEY,
  workspace_path TEXT NOT NULL DEFAULT '',
  run TEXT NOT NULL,
  cap_id TEXT NOT NULL,
  state TEXT NOT NULL
);
`;
