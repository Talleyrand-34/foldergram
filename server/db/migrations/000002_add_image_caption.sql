-- migrate:up

ALTER TABLE images ADD COLUMN caption TEXT NULL;

-- migrate:down

-- Forward-only. Hypergram does not automatically roll back local user data migrations.
