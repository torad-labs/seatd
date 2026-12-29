const schema = `
  CREATE TABLE IF NOT EXISTS batches(
    id TEXT PRIMARY KEY, plan TEXT NOT NULL, batch TEXT NOT NULL,
    capacity INTEGER NOT NULL, provider TEXT, slots INTEGER, turn INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS batch_items(
    run TEXT PRIMARY KEY, client TEXT NOT NULL REFERENCES batches(id), id TEXT NOT NULL,
    subject TEXT NOT NULL, state TEXT NOT NULL, disposition TEXT, withdrawn INTEGER DEFAULT 0,
    UNIQUE(client,id));
  CREATE TABLE IF NOT EXISTS batch_replacements(
    run TEXT PRIMARY KEY REFERENCES batch_items(run),
    supersedes TEXT NOT NULL UNIQUE REFERENCES batch_items(run),
    client TEXT NOT NULL REFERENCES batches(id), slot TEXT NOT NULL);
  CREATE INDEX IF NOT EXISTS batch_links ON batch_replacements(client);
  CREATE INDEX IF NOT EXISTS batch_ready ON batch_items(client,state);
  CREATE TABLE IF NOT EXISTS batch_events(
    seq INTEGER PRIMARY KEY, run TEXT NOT NULL REFERENCES batch_items(run),
    state TEXT NOT NULL, disposition TEXT, withdrawn INTEGER NOT NULL);
  CREATE INDEX IF NOT EXISTS batch_history ON batch_events(run,seq);
  CREATE TRIGGER IF NOT EXISTS batch_admission AFTER INSERT ON batch_items BEGIN
    INSERT INTO batch_events(run,state,withdrawn) VALUES(new.run,new.state,new.withdrawn);
  END;
  CREATE TRIGGER IF NOT EXISTS batch_transition AFTER UPDATE ON batch_items
    WHEN old.state <> new.state OR old.withdrawn <> new.withdrawn BEGIN
    INSERT INTO batch_events(run,state,disposition,withdrawn)
      VALUES(new.run,new.state,new.disposition,new.withdrawn);
    UPDATE batches SET turn=last_insert_rowid() WHERE id=new.client AND new.state='active';
  END;`;

// A new client joins just ahead of the last recipient, behind every earlier waiter.
// Completed clients retain their turns so restart and re-admission cannot reset the clock.
const admitClient = `
  INSERT INTO batches VALUES(?,?,?,?,?,?,(SELECT max(1,coalesce(max(turn),1))-1 FROM batches WHERE provider IS ?))`;

// Only verified cleanup removes occupancy: a finished slot whose tools were never confirmed stopped
// (the JSON list in ?1) keeps its place. Select one FIFO head per eligible client;
// each grant moves that client to the back before we consider the next slot.
const grant = `
  WITH demand AS (
    SELECT client, min(rowid) FILTER (WHERE state='queued') AS head,
      count(*) FILTER (WHERE state<>'queued') AS held
    FROM batch_items
    WHERE state NOT IN ('settled','cancelled') OR run IN (SELECT value FROM json_each(?1))
    GROUP BY client
  ), clients AS (
    SELECT head,held,capacity,turn,b.rowid AS arrival,provider,slots,b.id,
      json_extract(batch,'$.completion.stopAfterSuccesses') AS target,
      sum(held) OVER (PARTITION BY provider) AS occupied
    FROM demand JOIN batches b ON b.id=client
  )
  UPDATE batch_items SET state='active' WHERE rowid=(
    SELECT head FROM clients WHERE head IS NOT NULL AND held<capacity
      AND (provider IS NULL OR occupied<slots)
      AND (target IS NULL OR held=0 OR
        (SELECT count(*) FROM batch_items i WHERE i.client=clients.id
          AND i.state='settled' AND i.disposition IN ('success','graduated')) < target)
    ORDER BY turn,arrival LIMIT 1
  )`;

const withdraw = `
  UPDATE batch_items SET withdrawn=1, state=CASE state
    WHEN 'queued' THEN 'cancelled' WHEN 'active' THEN 'withdrawing' ELSE state END
  WHERE client=? AND (? IS NULL OR id=?) AND state IN ('queued','active','quarantined')`;

// Archive the old key outside the admitted slot alphabet. Keep the original run and
// event rows intact; the unique (client,id) now belongs to the successor alone.
const archive = `
  UPDATE batch_items SET id=':' || run
  WHERE run=? AND state='settled' AND disposition='expired' AND id NOT LIKE ':%'`;

const complete = `
  UPDATE batch_items SET disposition=?, state=CASE
    WHEN ? THEN 'quarantined' WHEN withdrawn THEN 'cancelled' ELSE 'settled' END
  WHERE run=? AND (state IN ('active','withdrawing') OR (state='quarantined' AND NOT ?))
    AND (state='active' OR ?='uncertain' OR NOT EXISTS (
      SELECT 1 FROM batches b WHERE b.id=batch_items.client AND json_type(b.batch,'$.completion')='object'
    ) OR (state='withdrawing' AND withdrawn=1 AND (disposition IS NULL OR (disposition='early-stop' AND ?='early-stop'))))`;

// The places that stand between a batch and its next slot: every place of the batch and, with a
// shared provider, of the batches beside it, that a slot at work or a failed cleanup occupies.
const places = `
  SELECT i.client AS batch, i.id AS slot, i.run, i.state FROM batch_items i JOIN batches b ON b.id=i.client
  WHERE (b.id=?2 OR (b.provider IS NOT NULL AND b.provider=(SELECT provider FROM batches WHERE id=?2)))
    AND (i.state IN ('active','withdrawing','quarantined') OR i.run IN (SELECT value FROM json_each(?1)))
  ORDER BY i.rowid`;

const pending = `
  SELECT id,plan,batch FROM batches WHERE id IN (
    SELECT client FROM batch_items WHERE state NOT IN ('settled','cancelled')
  ) ORDER BY rowid`;

const outstanding = `
  SELECT batch FROM batches b WHERE provider=? AND EXISTS (
    SELECT 1 FROM batch_items i WHERE i.client=b.id AND state NOT IN ('settled','cancelled'))`;

// The waiting slots of batch ?1, each with how many waiting slots of its service are due a place
// before it. `grant` gives one place to each batch in turn, so the nth waiting slot of every batch
// comes before the next one of any.
const waiting = `
  SELECT run, service, ahead FROM (
    SELECT q.run, q.client, b.provider AS service,
      row_number() OVER (ORDER BY q.nth, b.turn, b.rowid) - 1 AS ahead
    FROM (
      SELECT run, client, row_number() OVER (PARTITION BY client ORDER BY rowid) AS nth
      FROM batch_items WHERE state='queued'
    ) q JOIN batches b ON b.id=q.client
    WHERE b.provider=(SELECT provider FROM batches WHERE id=?1)
  ) WHERE client=?1 ORDER BY ahead`;

export { admitClient, archive, complete, grant, outstanding, pending, places, schema, waiting, withdraw };
