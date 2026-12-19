ALTER TABLE tags ADD COLUMN color text;
CREATE INDEX tags_label_idx ON tags (label);
