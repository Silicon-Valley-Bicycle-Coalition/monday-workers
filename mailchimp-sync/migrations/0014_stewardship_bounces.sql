-- Bounces and spam complaints for stewardship emails (src/stewardship/bounces.ts), from Email
-- Sending's event subscription. stewardship_sends gains what matches an event to a send:
-- message_id (the provider's id for the message) and address_hash, a keyed fingerprint of the
-- address it went to (src/stewardship/addressHash.ts). No email address is stored.
ALTER TABLE stewardship_sends ADD COLUMN message_id TEXT;
ALTER TABLE stewardship_sends ADD COLUMN address_hash TEXT;
CREATE INDEX stewardship_sends_message_id ON stewardship_sends (message_id);
CREATE INDEX stewardship_sends_address_hash ON stewardship_sends (address_hash, sent_at);

-- One row per event (event_id is the event's own id, so a redelivery changes nothing). kind:
-- hard, soft or complaint. A hard or complaint row pauses its address_hash; a complaint row also
-- pauses its item_id (src/db/stewardshipBounces.ts readPauses). reason is the receiving server's
-- answer with addresses scrubbed. written_at: the People timeline entry is confirmed.
CREATE TABLE stewardship_bounces (
  event_id TEXT PRIMARY KEY,
  item_id TEXT NOT NULL,
  stage TEXT NOT NULL,
  cycle_key TEXT NOT NULL,
  address_hash TEXT NOT NULL,
  kind TEXT NOT NULL,
  reason TEXT,
  bounced_at TEXT NOT NULL,
  written_at TEXT
);
CREATE INDEX stewardship_bounces_address_hash ON stewardship_bounces (address_hash);
CREATE INDEX stewardship_bounces_item_id ON stewardship_bounces (item_id);
