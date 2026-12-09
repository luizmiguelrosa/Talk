-- Additive changes for databases created before these objects existed. The
-- container's init script only runs when the volume is first created, so an
-- existing database would otherwise never gain a table or column added later.
--
-- Every statement here must be idempotent: this file runs on every startup.

-- `messages.is_file` marks a message whose content is a JSON FileContent rather
-- than free text. Older rows are plain text, so the default is false.
ALTER TABLE messages ADD COLUMN IF NOT EXISTS is_file BOOLEAN NOT NULL DEFAULT false;

-- A reply stores the id of the message it quotes. Nullable: every message that
-- predates replies has none, and a deleted parent leaves the reply in place.
ALTER TABLE messages ADD COLUMN IF NOT EXISTS reply_to_id BIGINT REFERENCES messages(id) ON DELETE SET NULL;

-- Legacy user columns. `role` keeps a historical name label and `role_id` the
-- display role link; neither drives authorization any more. They stay so an
-- existing installation does not lose the data.
ALTER TABLE users ADD COLUMN IF NOT EXISTS email TEXT NOT NULL DEFAULT '';
ALTER TABLE users ADD COLUMN IF NOT EXISTS role_id TEXT;
ALTER TABLE users ADD COLUMN IF NOT EXISTS is_deleted BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE users ALTER COLUMN role SET DEFAULT '';

-- One-time markers are created before the guarded data migrations below.
CREATE TABLE IF NOT EXISTS migration_markers (
    name        TEXT PRIMARY KEY,
    applied_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Display roles: one per user, shown in the profile preview. They carry a colour
-- for the chip but no permissions. On a database that still has the old
-- permission-bearing `roles` table this is a no-op; the migration below clears
-- it once its rows have moved into `groups`.
CREATE TABLE IF NOT EXISTS roles (
    id          TEXT PRIMARY KEY,
    name        TEXT NOT NULL UNIQUE,
    color       TEXT NOT NULL DEFAULT '#00519F',
    is_deleted  BOOLEAN NOT NULL DEFAULT false,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

ALTER TABLE roles ADD COLUMN IF NOT EXISTS color TEXT NOT NULL DEFAULT '#00519F';
ALTER TABLE roles ADD COLUMN IF NOT EXISTS is_deleted BOOLEAN NOT NULL DEFAULT false;

-- Groups are the permission-bearing grouping of users. A user may hold several,
-- so membership lives in `group_members`.
CREATE TABLE IF NOT EXISTS groups (
    id          TEXT PRIMARY KEY,
    name        TEXT NOT NULL UNIQUE,
    color       TEXT NOT NULL DEFAULT '#00519F',
    is_deleted  BOOLEAN NOT NULL DEFAULT false,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

ALTER TABLE groups ADD COLUMN IF NOT EXISTS color TEXT NOT NULL DEFAULT '#00519F';

CREATE TABLE IF NOT EXISTS group_members (
    user_id     TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    group_id    TEXT NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
    PRIMARY KEY (user_id, group_id)
);

CREATE TABLE IF NOT EXISTS group_permissions (
    group_id    TEXT NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
    permission  TEXT NOT NULL,
    PRIMARY KEY (group_id, permission)
);

CREATE TABLE IF NOT EXISTS room_permissions (
    room_id     TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
    user_id     TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    permission  TEXT NOT NULL,
    PRIMARY KEY (room_id, user_id, permission)
);

-- Group grants are resolved through `group_members`, so a group assignment
-- applies the room permissions to every member without a per-user row.
CREATE TABLE IF NOT EXISTS room_group_permissions (
    room_id     TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
    group_id    TEXT NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
    permission  TEXT NOT NULL,
    PRIMARY KEY (room_id, group_id, permission)
);

CREATE INDEX IF NOT EXISTS idx_group_members_user_id ON group_members(user_id);
CREATE INDEX IF NOT EXISTS idx_room_permissions_user_id ON room_permissions(user_id);
CREATE INDEX IF NOT EXISTS idx_room_group_permissions_group_id ON room_group_permissions(group_id);

-- One-time move from the permission-bearing roles into groups. The marker is
-- inserted in the same block as the data changes, so a failure rolls the whole
-- migration back and a later startup retries it.
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM migration_markers WHERE name = 'groups-restored') THEN
        RETURN;
    END IF;

    -- A fresh database never had the permission-bearing role tables, so there is
    -- nothing to move.
    IF to_regclass('user_roles') IS NULL THEN
        INSERT INTO migration_markers (name) VALUES ('groups-restored');
        RETURN;
    END IF;

    INSERT INTO groups (id, name, color, is_deleted, created_at)
    SELECT id, name, color, is_deleted, created_at FROM roles
    ON CONFLICT DO NOTHING;

    INSERT INTO group_members (user_id, group_id)
    SELECT user_id, role_id FROM user_roles
    ON CONFLICT DO NOTHING;

    INSERT INTO group_permissions (group_id, permission)
    SELECT role_id, permission FROM role_permissions
    ON CONFLICT DO NOTHING;

    INSERT INTO room_group_permissions (room_id, group_id, permission)
    SELECT room_id, role_id, permission FROM room_role_permissions
    ON CONFLICT DO NOTHING;

    -- `roles` is now the display-only label table; it starts empty.
    DELETE FROM roles;

    DROP TABLE IF EXISTS room_role_permissions;
    DROP TABLE IF EXISTS role_permissions;
    DROP TABLE IF EXISTS user_roles;

    INSERT INTO migration_markers (name) VALUES ('groups-restored');
END $$;

-- Generates a UUID v7 (RFC 9562): a 48-bit big-endian millisecond timestamp
-- followed by the version nibble, 12 random bits, the variant nibble and 62 more
-- random bits.
--
-- Used only to backfill rows during migrations — the application generates its
-- own v7 ids (`internal/uuid`). Deriving the timestamp from the row's own
-- `created_at`/`sended_at` rather than `now()` keeps the rewritten primary key
-- index in the same insertion order, so a historically ordered table stays
-- ordered after the rewrite instead of becoming random and fragmenting the index.
CREATE OR REPLACE FUNCTION uuid_generate_v7(at_time timestamptz DEFAULT now())
RETURNS uuid
LANGUAGE sql
VOLATILE
AS $$
    SELECT (
        lpad(to_hex((extract(epoch FROM at_time) * 1000)::bigint), 12, '0')
        || '7'
        || substr(md5(random()::text), 1, 3)
        || substr('89ab', (floor(random() * 4))::int + 1, 1)
        || substr(md5(random()::text), 1, 15)
    )::uuid;
$$;

-- The Admin group is seeded through a discovery lookup rather than a fixed id:
-- every identifier is now a UUID v7, so the group is found by the name it is
-- created with.
INSERT INTO groups (id, name)
SELECT uuid_generate_v7(), 'Admin'
ON CONFLICT (name) DO NOTHING;

INSERT INTO group_permissions (group_id, permission)
SELECT g.id, permission
FROM groups g
CROSS JOIN unnest(ARRAY[
    'admin.all',
    'rooms.create',
    'rooms.edit',
    'rooms.view',
    'users.manage',
    'roles.manage',
    'groups.manage'
]) AS permission
WHERE g.name = 'Admin'
  AND NOT EXISTS (SELECT 1 FROM group_permissions WHERE group_id = g.id)
ON CONFLICT DO NOTHING;

-- One-time rewrite of every identifier from the old scheme (TEXT holding a
-- nanosecond timestamp, and BIGSERIAL for messages) to a native UUID.
--
-- This is the one migration in this file that cannot be expressed as an additive
-- statement: the primary keys themselves change type, so every dependent foreign
-- key has to be dropped first and rebuilt afterwards. Everything runs inside one
-- block, so a failure leaves the database exactly as it was and the next startup
-- retries the whole thing. The guard is a marker row rather than a type check,
-- because a fresh database already creates the columns as UUID through
-- `schema.sql` and would otherwise look migrated without the marker.
--
-- Old ids are not reused: each row gets a freshly generated v7 uuid, and the
-- references between rows are remapped through a temporary mapping table per
-- entity so a reply, a room participant or a file keeps pointing at its parent.
DO $$
DECLARE
    already_uuid boolean;
BEGIN
    IF EXISTS (SELECT 1 FROM migration_markers WHERE name = 'uuid-v7-ids') THEN
        RETURN;
    END IF;

    -- A fresh database is created straight from `schema.sql`, where the key
    -- columns are already `uuid`; there is nothing to rewrite there.
    SELECT data_type = 'uuid' INTO already_uuid
    FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name = 'users'
      AND column_name = 'id';

    IF already_uuid IS TRUE THEN
        INSERT INTO migration_markers (name) VALUES ('uuid-v7-ids');
        RETURN;
    END IF;

    -- 1. Drop every foreign key that crosses or lands on a rewritten key. The
    --    names are looked up rather than written out, so a differently named
    --    constraint on an older installation is still found.
    EXECUTE (
        SELECT string_agg(format('ALTER TABLE %I DROP CONSTRAINT %I', conrelid::regclass, conname), '; ')
        FROM pg_constraint
        WHERE connamespace = 'public'::regnamespace
          AND contype = 'f'
    );

    -- 2. Collect the mapping for each entity. Old ids are carried as text, since
    --    that is the only representation every legacy column already shares.
    CREATE TEMP TABLE id_map (
        entity text NOT NULL,
        old_id text NOT NULL,
        new_id uuid NOT NULL,
        PRIMARY KEY (entity, old_id)
    ) ON COMMIT DROP;

    INSERT INTO id_map (entity, old_id, new_id)
    SELECT 'users', id::text, uuid_generate_v7(created_at) FROM users
    UNION ALL
    SELECT 'roles', id::text, uuid_generate_v7(created_at) FROM roles
    UNION ALL
    SELECT 'groups', id::text, uuid_generate_v7(created_at) FROM groups
    UNION ALL
    SELECT 'rooms', id::text, uuid_generate_v7(created_at) FROM rooms
    UNION ALL
    SELECT 'files', id::text, uuid_generate_v7(created_at) FROM files
    UNION ALL
    SELECT 'messages', id::text, uuid_generate_v7(sended_at) FROM messages;

    -- 3. Retype the key columns. Widening first and narrowing afterwards would
    --    not be safe here, since a legacy text key is not a uuid; the column is
    --    recreated by adding a new one, backfilling it, and swapping.
    ALTER TABLE users ADD COLUMN id_uuid uuid;
    UPDATE users u SET id_uuid = m.new_id FROM id_map m WHERE m.entity = 'users' AND m.old_id = u.id::text;
    ALTER TABLE users DROP COLUMN id;
    ALTER TABLE users RENAME COLUMN id_uuid TO id;
    ALTER TABLE users ADD PRIMARY KEY (id);

    ALTER TABLE roles ADD COLUMN id_uuid uuid;
    UPDATE roles r SET id_uuid = m.new_id FROM id_map m WHERE m.entity = 'roles' AND m.old_id = r.id::text;
    ALTER TABLE roles DROP COLUMN id;
    ALTER TABLE roles RENAME COLUMN id_uuid TO id;
    ALTER TABLE roles ADD PRIMARY KEY (id);

    ALTER TABLE groups ADD COLUMN id_uuid uuid;
    UPDATE groups g SET id_uuid = m.new_id FROM id_map m WHERE m.entity = 'groups' AND m.old_id = g.id::text;
    ALTER TABLE groups DROP COLUMN id;
    ALTER TABLE groups RENAME COLUMN id_uuid TO id;
    ALTER TABLE groups ADD PRIMARY KEY (id);

    ALTER TABLE rooms ADD COLUMN id_uuid uuid;
    UPDATE rooms r SET id_uuid = m.new_id FROM id_map m WHERE m.entity = 'rooms' AND m.old_id = r.id::text;
    ALTER TABLE rooms DROP COLUMN id;
    ALTER TABLE rooms RENAME COLUMN id_uuid TO id;
    ALTER TABLE rooms ADD PRIMARY KEY (id);

    ALTER TABLE files ADD COLUMN id_uuid uuid;
    UPDATE files f SET id_uuid = m.new_id FROM id_map m WHERE m.entity = 'files' AND m.old_id = f.id::text;
    ALTER TABLE files DROP COLUMN id;
    ALTER TABLE files RENAME COLUMN id_uuid TO id;
    ALTER TABLE files ADD PRIMARY KEY (id);

    -- `messages.id` was BIGSERIAL. Its sequence is owned by the column, so it
    -- goes away with the column itself; the default only has to be cleared
    -- first, or the sequence is still referenced when the column is dropped. A
    -- v7 id is generated by the application and needs no default.
    ALTER TABLE messages ALTER COLUMN id DROP DEFAULT;
    ALTER TABLE messages ADD COLUMN id_uuid uuid;
    UPDATE messages msg SET id_uuid = m.new_id FROM id_map m WHERE m.entity = 'messages' AND m.old_id = msg.id::text;
    ALTER TABLE messages DROP COLUMN id;
    ALTER TABLE messages RENAME COLUMN id_uuid TO id;
    ALTER TABLE messages ADD PRIMARY KEY (id);
    DROP SEQUENCE IF EXISTS messages_id_seq;

    -- 4. Remap every referencing column through the same mapping.
    ALTER TABLE users ADD COLUMN role_id_uuid uuid;
    UPDATE users u SET role_id_uuid = m.new_id
    FROM id_map m
    WHERE u.role_id IS NOT NULL AND m.entity = 'roles' AND m.old_id = u.role_id::text;
    ALTER TABLE users DROP COLUMN role_id;
    ALTER TABLE users RENAME COLUMN role_id_uuid TO role_id;

    ALTER TABLE group_members ADD COLUMN user_id_uuid uuid;
    ALTER TABLE group_members ADD COLUMN group_id_uuid uuid;
    UPDATE group_members gm SET user_id_uuid = m.new_id
    FROM id_map m WHERE m.entity = 'users' AND m.old_id = gm.user_id::text;
    UPDATE group_members gm SET group_id_uuid = m.new_id
    FROM id_map m WHERE m.entity = 'groups' AND m.old_id = gm.group_id::text;
    ALTER TABLE group_members DROP COLUMN user_id;
    ALTER TABLE group_members DROP COLUMN group_id;
    ALTER TABLE group_members RENAME COLUMN user_id_uuid TO user_id;
    ALTER TABLE group_members RENAME COLUMN group_id_uuid TO group_id;
    ALTER TABLE group_members ALTER COLUMN user_id SET NOT NULL;
    ALTER TABLE group_members ALTER COLUMN group_id SET NOT NULL;
    ALTER TABLE group_members ADD PRIMARY KEY (user_id, group_id);

    ALTER TABLE group_permissions ADD COLUMN group_id_uuid uuid;
    UPDATE group_permissions gp SET group_id_uuid = m.new_id
    FROM id_map m WHERE m.entity = 'groups' AND m.old_id = gp.group_id::text;
    ALTER TABLE group_permissions DROP COLUMN group_id;
    ALTER TABLE group_permissions RENAME COLUMN group_id_uuid TO group_id;
    ALTER TABLE group_permissions ALTER COLUMN group_id SET NOT NULL;
    ALTER TABLE group_permissions ADD PRIMARY KEY (group_id, permission);

    ALTER TABLE room_participants ADD COLUMN room_id_uuid uuid;
    ALTER TABLE room_participants ADD COLUMN user_id_uuid uuid;
    UPDATE room_participants rp SET room_id_uuid = m.new_id
    FROM id_map m WHERE m.entity = 'rooms' AND m.old_id = rp.room_id::text;
    UPDATE room_participants rp SET user_id_uuid = m.new_id
    FROM id_map m WHERE m.entity = 'users' AND m.old_id = rp.user_id::text;
    ALTER TABLE room_participants DROP COLUMN room_id;
    ALTER TABLE room_participants DROP COLUMN user_id;
    ALTER TABLE room_participants RENAME COLUMN room_id_uuid TO room_id;
    ALTER TABLE room_participants RENAME COLUMN user_id_uuid TO user_id;
    ALTER TABLE room_participants ALTER COLUMN room_id SET NOT NULL;
    ALTER TABLE room_participants ALTER COLUMN user_id SET NOT NULL;
    ALTER TABLE room_participants ADD PRIMARY KEY (room_id, user_id);

    ALTER TABLE room_permissions ADD COLUMN room_id_uuid uuid;
    ALTER TABLE room_permissions ADD COLUMN user_id_uuid uuid;
    UPDATE room_permissions rp SET room_id_uuid = m.new_id
    FROM id_map m WHERE m.entity = 'rooms' AND m.old_id = rp.room_id::text;
    UPDATE room_permissions rp SET user_id_uuid = m.new_id
    FROM id_map m WHERE m.entity = 'users' AND m.old_id = rp.user_id::text;
    ALTER TABLE room_permissions DROP COLUMN room_id;
    ALTER TABLE room_permissions DROP COLUMN user_id;
    ALTER TABLE room_permissions RENAME COLUMN room_id_uuid TO room_id;
    ALTER TABLE room_permissions RENAME COLUMN user_id_uuid TO user_id;
    ALTER TABLE room_permissions ALTER COLUMN room_id SET NOT NULL;
    ALTER TABLE room_permissions ALTER COLUMN user_id SET NOT NULL;
    ALTER TABLE room_permissions ADD PRIMARY KEY (room_id, user_id, permission);

    ALTER TABLE room_group_permissions ADD COLUMN room_id_uuid uuid;
    ALTER TABLE room_group_permissions ADD COLUMN group_id_uuid uuid;
    UPDATE room_group_permissions rgp SET room_id_uuid = m.new_id
    FROM id_map m WHERE m.entity = 'rooms' AND m.old_id = rgp.room_id::text;
    UPDATE room_group_permissions rgp SET group_id_uuid = m.new_id
    FROM id_map m WHERE m.entity = 'groups' AND m.old_id = rgp.group_id::text;
    ALTER TABLE room_group_permissions DROP COLUMN room_id;
    ALTER TABLE room_group_permissions DROP COLUMN group_id;
    ALTER TABLE room_group_permissions RENAME COLUMN room_id_uuid TO room_id;
    ALTER TABLE room_group_permissions RENAME COLUMN group_id_uuid TO group_id;
    ALTER TABLE room_group_permissions ALTER COLUMN room_id SET NOT NULL;
    ALTER TABLE room_group_permissions ALTER COLUMN group_id SET NOT NULL;
    ALTER TABLE room_group_permissions ADD PRIMARY KEY (room_id, group_id, permission);

    ALTER TABLE files ADD COLUMN room_id_uuid uuid;
    ALTER TABLE files ADD COLUMN uploader_uuid uuid;
    UPDATE files f SET room_id_uuid = m.new_id
    FROM id_map m WHERE m.entity = 'rooms' AND m.old_id = f.room_id::text;
    UPDATE files f SET uploader_uuid = m.new_id
    FROM id_map m WHERE m.entity = 'users' AND m.old_id = f.uploader::text;
    ALTER TABLE files DROP COLUMN room_id;
    ALTER TABLE files DROP COLUMN uploader;
    ALTER TABLE files RENAME COLUMN room_id_uuid TO room_id;
    ALTER TABLE files RENAME COLUMN uploader_uuid TO uploader;
    ALTER TABLE files ALTER COLUMN room_id SET NOT NULL;
    ALTER TABLE files ALTER COLUMN uploader SET NOT NULL;

    -- The reply pointer is remapped before the message id is swapped, so it
    -- still refers to the old numbering it was stored with.
    ALTER TABLE messages ADD COLUMN room_id_uuid uuid;
    ALTER TABLE messages ADD COLUMN author_uuid uuid;
    ALTER TABLE messages ADD COLUMN reply_to_uuid uuid;
    UPDATE messages msg SET room_id_uuid = m.new_id
    FROM id_map m WHERE m.entity = 'rooms' AND m.old_id = msg.room_id::text;
    UPDATE messages msg SET author_uuid = m.new_id
    FROM id_map m WHERE m.entity = 'users' AND m.old_id = msg.author::text;
    UPDATE messages msg SET reply_to_uuid = m.new_id
    FROM id_map m WHERE msg.reply_to_id IS NOT NULL AND m.entity = 'messages' AND m.old_id = msg.reply_to_id::text;
    ALTER TABLE messages DROP COLUMN room_id;
    ALTER TABLE messages DROP COLUMN author;
    ALTER TABLE messages DROP COLUMN reply_to_id;

    -- 5. A stored file message holds the file's old text id inside its JSON
    --    content. It has to travel with the same mapping, or the message would
    --    point at a file that no longer exists.
    UPDATE messages msg
    SET content = jsonb_set(msg.content::jsonb, '{file_id}', to_jsonb(m.new_id::text))::text
    FROM id_map m
    WHERE msg.is_file
      AND m.entity = 'files'
      AND msg.content::jsonb ->> 'file_id' = m.old_id;

    ALTER TABLE messages RENAME COLUMN room_id_uuid TO room_id;
    ALTER TABLE messages RENAME COLUMN author_uuid TO author;
    ALTER TABLE messages RENAME COLUMN reply_to_uuid TO reply_to_id;
    ALTER TABLE messages ALTER COLUMN room_id SET NOT NULL;
    ALTER TABLE messages ALTER COLUMN author SET NOT NULL;

    -- 6. Rebuild every foreign key the drop in step 1 removed.
    ALTER TABLE users
        ADD CONSTRAINT users_role_id_fkey FOREIGN KEY (role_id) REFERENCES roles(id) ON DELETE SET NULL;
    ALTER TABLE group_members
        ADD CONSTRAINT group_members_user_id_fkey FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
        ADD CONSTRAINT group_members_group_id_fkey FOREIGN KEY (group_id) REFERENCES groups(id) ON DELETE CASCADE;
    ALTER TABLE group_permissions
        ADD CONSTRAINT group_permissions_group_id_fkey FOREIGN KEY (group_id) REFERENCES groups(id) ON DELETE CASCADE;
    ALTER TABLE room_participants
        ADD CONSTRAINT room_participants_room_id_fkey FOREIGN KEY (room_id) REFERENCES rooms(id) ON DELETE CASCADE,
        ADD CONSTRAINT room_participants_user_id_fkey FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE;
    ALTER TABLE room_permissions
        ADD CONSTRAINT room_permissions_room_id_fkey FOREIGN KEY (room_id) REFERENCES rooms(id) ON DELETE CASCADE,
        ADD CONSTRAINT room_permissions_user_id_fkey FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE;
    ALTER TABLE room_group_permissions
        ADD CONSTRAINT room_group_permissions_room_id_fkey FOREIGN KEY (room_id) REFERENCES rooms(id) ON DELETE CASCADE,
        ADD CONSTRAINT room_group_permissions_group_id_fkey FOREIGN KEY (group_id) REFERENCES groups(id) ON DELETE CASCADE;
    ALTER TABLE files
        ADD CONSTRAINT files_room_id_fkey FOREIGN KEY (room_id) REFERENCES rooms(id) ON DELETE CASCADE,
        ADD CONSTRAINT files_uploader_fkey FOREIGN KEY (uploader) REFERENCES users(id) ON DELETE CASCADE;
    ALTER TABLE messages
        ADD CONSTRAINT messages_room_id_fkey FOREIGN KEY (room_id) REFERENCES rooms(id) ON DELETE CASCADE,
        ADD CONSTRAINT messages_author_fkey FOREIGN KEY (author) REFERENCES users(id) ON DELETE CASCADE,
        ADD CONSTRAINT messages_reply_to_id_fkey FOREIGN KEY (reply_to_id) REFERENCES messages(id) ON DELETE SET NULL;

    INSERT INTO migration_markers (name) VALUES ('uuid-v7-ids');

    RAISE NOTICE 'uuid-v7-ids migration applied';
END $$;

-- Indexes are (re)declared here as well, because the rewrite above drops and
-- re-adds the key columns: an index built on the old column does not survive it,
-- and a pre-existing database would otherwise keep the old single-column one.
DROP INDEX IF EXISTS idx_messages_room_id;
CREATE INDEX IF NOT EXISTS idx_messages_room_time ON messages(room_id, sended_at, id);
CREATE INDEX IF NOT EXISTS idx_messages_room_latest ON messages(room_id, sended_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_messages_reply_to_id ON messages(reply_to_id);
CREATE INDEX IF NOT EXISTS idx_messages_author ON messages(author);
CREATE INDEX IF NOT EXISTS idx_files_uploader ON files(uploader);
CREATE INDEX IF NOT EXISTS idx_users_role_id ON users(role_id);
CREATE INDEX IF NOT EXISTS idx_users_live_username ON users(username) WHERE is_deleted = false;
CREATE INDEX IF NOT EXISTS idx_groups_live_name ON groups(name) WHERE is_deleted = false;
CREATE INDEX IF NOT EXISTS idx_roles_live_name ON roles(name) WHERE is_deleted = false;
