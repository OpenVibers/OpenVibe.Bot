-- phase: expand
-- People's own Stage modules (Task G, 12-16): a versioned piece of game code published as @owner/name@N and
-- required by any game: require('@maticus/schools@2') loads that exact version; without @N it loads the newest.
-- Versions are immutable (the primary key is the version; there is no update or delete route). A game's saved record
-- lists the resolved modules it uses in stage_elements.modules (['@maticus/schools@2']). Older releases ignore both.
CREATE TABLE IF NOT EXISTS stage_modules (
    owner_username text COLLATE "C" NOT NULL,
    name text COLLATE "C" NOT NULL,
    version integer NOT NULL CHECK (version >= 1),
    code text NOT NULL,
    about text,
    created_at timestamptz NOT NULL,
    PRIMARY KEY (owner_username, name, version)
);
ALTER TABLE stage_elements ADD COLUMN IF NOT EXISTS modules jsonb NOT NULL DEFAULT '[]'::jsonb;
