-- Export destination: each space's exported notes, and how far each space has exported.
CREATE TABLE exported_note (space TEXT NOT NULL, id TEXT NOT NULL, body TEXT, PRIMARY KEY (space, id)) WITHOUT ROWID;
CREATE TABLE syncline_export_position (space TEXT PRIMARY KEY, epoch INTEGER NOT NULL, tables TEXT, position TEXT) WITHOUT ROWID;
