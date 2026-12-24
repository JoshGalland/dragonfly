import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

export type DB = DatabaseSync;

const MIGRATIONS: string[] = [
  `
  CREATE TABLE users (
    id INTEGER PRIMARY KEY,
    username TEXT NOT NULL UNIQUE COLLATE NOCASE,
    display_name TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('human','agent')),
    is_admin INTEGER NOT NULL DEFAULT 0,
    disabled INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL
  );
  CREATE TABLE api_tokens (
    id INTEGER PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id),
    name TEXT NOT NULL,
    hash TEXT NOT NULL UNIQUE,
    scopes TEXT NOT NULL,
    expires_at TEXT,
    revoked_at TEXT,
    last_used_at TEXT,
    created_at TEXT NOT NULL
  );
  CREATE TABLE projects (
    id INTEGER PRIMARY KEY,
    key TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    parent_id INTEGER REFERENCES projects(id),
    archived INTEGER NOT NULL DEFAULT 0,
    next_number INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL
  );
  CREATE TABLE memberships (
    project_id INTEGER NOT NULL REFERENCES projects(id),
    user_id INTEGER NOT NULL REFERENCES users(id),
    role INTEGER NOT NULL,
    PRIMARY KEY (project_id, user_id)
  );
  CREATE TABLE categories (
    id INTEGER PRIMARY KEY,
    project_id INTEGER NOT NULL REFERENCES projects(id),
    name TEXT NOT NULL COLLATE NOCASE,
    UNIQUE (project_id, name)
  );
  CREATE TABLE versions (
    id INTEGER PRIMARY KEY,
    project_id INTEGER NOT NULL REFERENCES projects(id),
    name TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    released INTEGER NOT NULL DEFAULT 0,
    released_at TEXT,
    created_at TEXT NOT NULL,
    UNIQUE (project_id, name)
  );
  CREATE TABLE issues (
    id INTEGER PRIMARY KEY,
    project_id INTEGER NOT NULL REFERENCES projects(id),
    number INTEGER NOT NULL,
    summary TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    steps TEXT NOT NULL DEFAULT '',
    expected TEXT NOT NULL DEFAULT '',
    actual TEXT NOT NULL DEFAULT '',
    environment TEXT,
    status TEXT NOT NULL,
    severity TEXT NOT NULL,
    priority TEXT NOT NULL,
    reproducibility TEXT NOT NULL,
    resolution TEXT NOT NULL,
    reporter_id INTEGER NOT NULL REFERENCES users(id),
    handler_id INTEGER REFERENCES users(id),
    category_id INTEGER REFERENCES categories(id),
    target_version_id INTEGER REFERENCES versions(id),
    fixed_version_id INTEGER REFERENCES versions(id),
    fingerprint TEXT,
    occurrences INTEGER NOT NULL DEFAULT 1,
    last_seen_at TEXT NOT NULL,
    commit_sha TEXT,
    branch TEXT,
    revision INTEGER NOT NULL DEFAULT 1,
    claim_user_id INTEGER REFERENCES users(id),
    claim_expires_at TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    UNIQUE (project_id, number)
  );
  CREATE INDEX issues_status ON issues(status);
  CREATE INDEX issues_fingerprint ON issues(project_id, fingerprint);
  CREATE INDEX issues_updated ON issues(updated_at);
  CREATE TABLE notes (
    id INTEGER PRIMARY KEY,
    issue_id INTEGER NOT NULL REFERENCES issues(id),
    author_id INTEGER NOT NULL REFERENCES users(id),
    kind TEXT NOT NULL,
    visibility TEXT NOT NULL CHECK (visibility IN ('public','private')),
    body TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE INDEX notes_issue ON notes(issue_id);
  CREATE TABLE relationships (
    id INTEGER PRIMARY KEY,
    source_id INTEGER NOT NULL REFERENCES issues(id),
    target_id INTEGER NOT NULL REFERENCES issues(id),
    type TEXT NOT NULL,
    created_by INTEGER NOT NULL REFERENCES users(id),
    created_at TEXT NOT NULL,
    UNIQUE (source_id, target_id, type)
  );
  CREATE TABLE tags (id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE COLLATE NOCASE);
  CREATE TABLE issue_tags (
    issue_id INTEGER NOT NULL REFERENCES issues(id),
    tag_id INTEGER NOT NULL REFERENCES tags(id),
    PRIMARY KEY (issue_id, tag_id)
  );
  CREATE TABLE monitors (
    issue_id INTEGER NOT NULL REFERENCES issues(id),
    user_id INTEGER NOT NULL REFERENCES users(id),
    PRIMARY KEY (issue_id, user_id)
  );
  CREATE TABLE events (
    id INTEGER PRIMARY KEY,
    issue_id INTEGER REFERENCES issues(id),
    project_id INTEGER NOT NULL REFERENCES projects(id),
    actor_id INTEGER NOT NULL REFERENCES users(id),
    type TEXT NOT NULL,
    field TEXT,
    old_value TEXT,
    new_value TEXT,
    data TEXT,
    created_at TEXT NOT NULL
  );
  CREATE INDEX events_project ON events(project_id, id);
  CREATE INDEX events_issue ON events(issue_id, id);
  CREATE TABLE idempotency (
    user_id INTEGER NOT NULL REFERENCES users(id),
    key TEXT NOT NULL,
    response TEXT NOT NULL,
    created_at TEXT NOT NULL,
    PRIMARY KEY (user_id, key)
  );
  CREATE TABLE saved_queries (
    id INTEGER PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id),
    name TEXT NOT NULL,
    query TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    UNIQUE (user_id, name)
  );
  `,
  `
  CREATE TABLE user_identities (
    issuer TEXT NOT NULL,
    subject TEXT NOT NULL,
    user_id INTEGER NOT NULL REFERENCES users(id),
    email TEXT,
    created_at TEXT NOT NULL,
    last_seen_at TEXT NOT NULL,
    PRIMARY KEY (issuer, subject)
  );
  `,
  // Every token expires: tokens made without an expiry get one 12 months after they were created.
  `
  UPDATE api_tokens SET expires_at = strftime('%Y-%m-%dT%H:%M:%fZ', created_at, '+365 days') WHERE expires_at IS NULL;
  `,
  // IP blocks (dragonfly block-ip). Lifting a block sets lifted_at; rows are kept as the record.
  `
  CREATE TABLE ip_blocks (
    id INTEGER PRIMARY KEY,
    cidr TEXT NOT NULL,
    reason TEXT NOT NULL DEFAULT '',
    until TEXT,
    created_at TEXT NOT NULL,
    lifted_at TEXT
  );
  CREATE INDEX ip_blocks_active ON ip_blocks (lifted_at, until);
  `,
  // Verification and documentation per issue. Tests are retired, never removed; runs and doc entries are append-only.
  `
  CREATE TABLE issue_tests (
    id INTEGER PRIMARY KEY,
    issue_id INTEGER NOT NULL REFERENCES issues(id),
    name TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('unit','integration','e2e','manual')),
    location TEXT,
    command TEXT,
    retired_at TEXT,
    retired_reason TEXT,
    created_by INTEGER NOT NULL REFERENCES users(id),
    created_at TEXT NOT NULL,
    UNIQUE (issue_id, name)
  );
  CREATE TABLE test_runs (
    id INTEGER PRIMARY KEY,
    test_id INTEGER NOT NULL REFERENCES issue_tests(id),
    result TEXT NOT NULL CHECK (result IN ('pass','fail','skipped')),
    commit_sha TEXT,
    environment TEXT,
    output TEXT,
    run_by INTEGER NOT NULL REFERENCES users(id),
    run_at TEXT NOT NULL
  );
  CREATE INDEX test_runs_test ON test_runs (test_id, id);
  CREATE TABLE issue_docs (
    id INTEGER PRIMARY KEY,
    issue_id INTEGER NOT NULL REFERENCES issues(id),
    title TEXT NOT NULL,
    url TEXT,
    path TEXT,
    kind TEXT NOT NULL CHECK (kind IN ('user','api','runbook','changelog','design','other')),
    note TEXT NOT NULL DEFAULT '',
    added_by INTEGER NOT NULL REFERENCES users(id),
    added_at TEXT NOT NULL,
    CHECK (url IS NOT NULL OR path IS NOT NULL)
  );
  CREATE INDEX issue_docs_issue ON issue_docs (issue_id, id);
  `,
  // Chat (CHAT.md): channels, DMs, threads, reactions, mentions. Messages are edited with history kept, never deleted.
  `
  CREATE TABLE chat_channels (
    id INTEGER PRIMARY KEY,
    slug TEXT NOT NULL UNIQUE COLLATE NOCASE,
    name TEXT NOT NULL,
    topic TEXT NOT NULL DEFAULT '',
    kind TEXT NOT NULL CHECK (kind IN ('channel','dm')),
    project_id INTEGER REFERENCES projects(id),
    archived_at TEXT,
    created_by INTEGER REFERENCES users(id),
    created_at TEXT NOT NULL
  );
  CREATE TABLE chat_members (
    channel_id INTEGER NOT NULL REFERENCES chat_channels(id),
    user_id INTEGER NOT NULL REFERENCES users(id),
    joined_at TEXT NOT NULL,
    left_at TEXT,
    last_read_id INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (channel_id, user_id)
  );
  CREATE TABLE chat_messages (
    id INTEGER PRIMARY KEY,
    channel_id INTEGER NOT NULL REFERENCES chat_channels(id),
    author_id INTEGER NOT NULL REFERENCES users(id),
    parent_id INTEGER REFERENCES chat_messages(id),
    body TEXT NOT NULL,
    reply_count INTEGER NOT NULL DEFAULT 0,
    last_reply_at TEXT,
    edited_at TEXT,
    created_at TEXT NOT NULL
  );
  CREATE INDEX chat_messages_channel ON chat_messages (channel_id, parent_id, id);
  CREATE INDEX chat_messages_parent ON chat_messages (parent_id, id);
  CREATE TABLE chat_message_edits (
    id INTEGER PRIMARY KEY,
    message_id INTEGER NOT NULL REFERENCES chat_messages(id),
    body TEXT NOT NULL,
    edited_by INTEGER NOT NULL REFERENCES users(id),
    edited_at TEXT NOT NULL
  );
  CREATE TABLE chat_reactions (
    message_id INTEGER NOT NULL REFERENCES chat_messages(id),
    user_id INTEGER NOT NULL REFERENCES users(id),
    emoji TEXT NOT NULL,
    created_at TEXT NOT NULL,
    PRIMARY KEY (message_id, user_id, emoji)
  );
  CREATE TABLE chat_mentions (
    message_id INTEGER NOT NULL REFERENCES chat_messages(id),
    user_id INTEGER NOT NULL REFERENCES users(id),
    PRIMARY KEY (message_id, user_id)
  );
  CREATE INDEX chat_mentions_user ON chat_mentions (user_id, message_id);
  INSERT INTO chat_channels (slug, name, topic, kind, project_id, created_at)
    VALUES ('general', 'general', 'Everyone, every project', 'channel', NULL, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'));
  INSERT INTO chat_channels (slug, name, topic, kind, project_id, created_at)
    SELECT CASE WHEN lower(key) = 'general' THEN 'general-project' ELSE lower(key) END, substr(name, 1, 80), '', 'channel', id, strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
    FROM projects ORDER BY id;
  `,
  // Chat: which issues each message references (issue keys in the body), so an issue can list where it was discussed.
  // An index, rebuilt for a message when it is edited.
  `
  CREATE TABLE chat_issue_refs (
    message_id INTEGER NOT NULL REFERENCES chat_messages(id),
    issue_id INTEGER NOT NULL REFERENCES issues(id),
    PRIMARY KEY (message_id, issue_id)
  );
  CREATE INDEX chat_issue_refs_issue ON chat_issue_refs (issue_id, message_id);
  `,
  // Chat: people mentioned in a channel they never joined become members (as posting now does), read up to just
  // before their first mention there.
  `
  INSERT OR IGNORE INTO chat_members (channel_id, user_id, joined_at, last_read_id)
  SELECT m.channel_id, x.user_id, MIN(m.created_at),
         COALESCE((SELECT MAX(p.id) FROM chat_messages p WHERE p.channel_id = m.channel_id AND p.id < MIN(m.id)), 0)
  FROM chat_mentions x JOIN chat_messages m ON m.id = x.message_id
  GROUP BY m.channel_id, x.user_id;
  `,
  // Idempotency keys are bound to the request they came with: method, route pattern and a SHA-256 of the route
  // parameters and body. Rows from before this have no hash and are treated as expired (the key runs afresh).
  `
  ALTER TABLE idempotency ADD COLUMN method TEXT;
  ALTER TABLE idempotency ADD COLUMN route TEXT;
  ALTER TABLE idempotency ADD COLUMN request_hash TEXT;
  `,
  // Attachments (files and photos on chat messages, issues and notes). The bytes live on disk under <data dir>/files,
  // content-addressed by SHA-256; rows here are metadata. An upload is pending (no target) until attached; pending rows
  // older than 24 h are swept, which is the only deletion. Attached files are hidden, never removed.
  // settings holds server secrets such as the key that signs file URLs, made here on first start.
  `
  CREATE TABLE settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );
  INSERT INTO settings (key, value) VALUES ('file_url_key', lower(hex(randomblob(32))));
  CREATE TABLE attachments (
    id INTEGER PRIMARY KEY,
    public_id TEXT NOT NULL UNIQUE,
    sha256 TEXT NOT NULL,
    size INTEGER NOT NULL,
    mime TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('image','text','file')),
    filename TEXT NOT NULL,
    width INTEGER,
    height INTEGER,
    thumb_sha256 TEXT,
    thumb_size INTEGER,
    uploader_id INTEGER NOT NULL REFERENCES users(id),
    message_id INTEGER REFERENCES chat_messages(id),
    issue_id INTEGER REFERENCES issues(id),
    note_id INTEGER REFERENCES notes(id),
    attached_at TEXT,
    hidden_at TEXT,
    hidden_by INTEGER REFERENCES users(id),
    created_at TEXT NOT NULL,
    CHECK (note_id IS NULL OR issue_id IS NOT NULL),
    CHECK (message_id IS NULL OR issue_id IS NULL)
  );
  CREATE INDEX attachments_message ON attachments (message_id) WHERE message_id IS NOT NULL;
  CREATE INDEX attachments_issue ON attachments (issue_id, note_id) WHERE issue_id IS NOT NULL;
  CREATE INDEX attachments_pending ON attachments (created_at) WHERE message_id IS NULL AND issue_id IS NULL;
  CREATE INDEX attachments_uploader ON attachments (uploader_id, created_at);
  CREATE INDEX attachments_sha ON attachments (sha256);
  CREATE INDEX attachments_thumb ON attachments (thumb_sha256) WHERE thumb_sha256 IS NOT NULL;
  `,
  // Board: when each issue entered its current status (a card's age in its column). Backfilled from the last
  // status_changed event, else the issue's creation. The service sets it on every status change.
  `
  ALTER TABLE issues ADD COLUMN status_changed_at TEXT;
  UPDATE issues SET status_changed_at = COALESCE(
    (SELECT max(e.created_at) FROM events e WHERE e.issue_id = issues.id AND e.type = 'status_changed'), created_at);
  `,
  // Full-text search (SQLite FTS5): issue fields, notes and chat messages. External-content indexes over the tables
  // themselves, kept in step by triggers, so every write path (and any future one) updates them in the same
  // transaction. Visibility is applied when searching (private notes, channels), never baked into the index.
  // Nothing is deleted in Dragonfly, but the delete triggers keep the indexes valid if a row ever is.
  `
  CREATE VIRTUAL TABLE issue_fts USING fts5(summary, description, steps, expected, actual,
    content = 'issues', content_rowid = 'id', tokenize = 'unicode61 remove_diacritics 2');
  CREATE TRIGGER issue_fts_ai AFTER INSERT ON issues BEGIN
    INSERT INTO issue_fts (rowid, summary, description, steps, expected, actual) VALUES (new.id, new.summary, new.description, new.steps, new.expected, new.actual);
  END;
  CREATE TRIGGER issue_fts_au AFTER UPDATE OF summary, description, steps, expected, actual ON issues BEGIN
    INSERT INTO issue_fts (issue_fts, rowid, summary, description, steps, expected, actual) VALUES ('delete', old.id, old.summary, old.description, old.steps, old.expected, old.actual);
    INSERT INTO issue_fts (rowid, summary, description, steps, expected, actual) VALUES (new.id, new.summary, new.description, new.steps, new.expected, new.actual);
  END;
  CREATE TRIGGER issue_fts_ad AFTER DELETE ON issues BEGIN
    INSERT INTO issue_fts (issue_fts, rowid, summary, description, steps, expected, actual) VALUES ('delete', old.id, old.summary, old.description, old.steps, old.expected, old.actual);
  END;
  CREATE VIRTUAL TABLE note_fts USING fts5(body, content = 'notes', content_rowid = 'id', tokenize = 'unicode61 remove_diacritics 2');
  CREATE TRIGGER note_fts_ai AFTER INSERT ON notes BEGIN
    INSERT INTO note_fts (rowid, body) VALUES (new.id, new.body);
  END;
  CREATE TRIGGER note_fts_au AFTER UPDATE OF body ON notes BEGIN
    INSERT INTO note_fts (note_fts, rowid, body) VALUES ('delete', old.id, old.body);
    INSERT INTO note_fts (rowid, body) VALUES (new.id, new.body);
  END;
  CREATE TRIGGER note_fts_ad AFTER DELETE ON notes BEGIN
    INSERT INTO note_fts (note_fts, rowid, body) VALUES ('delete', old.id, old.body);
  END;
  CREATE VIRTUAL TABLE chat_fts USING fts5(body, content = 'chat_messages', content_rowid = 'id', tokenize = 'unicode61 remove_diacritics 2');
  CREATE TRIGGER chat_fts_ai AFTER INSERT ON chat_messages BEGIN
    INSERT INTO chat_fts (rowid, body) VALUES (new.id, new.body);
  END;
  CREATE TRIGGER chat_fts_au AFTER UPDATE OF body ON chat_messages BEGIN
    INSERT INTO chat_fts (chat_fts, rowid, body) VALUES ('delete', old.id, old.body);
    INSERT INTO chat_fts (rowid, body) VALUES (new.id, new.body);
  END;
  CREATE TRIGGER chat_fts_ad AFTER DELETE ON chat_messages BEGIN
    INSERT INTO chat_fts (chat_fts, rowid, body) VALUES ('delete', old.id, old.body);
  END;
  INSERT INTO issue_fts (issue_fts) VALUES ('rebuild');
  INSERT INTO note_fts (note_fts) VALUES ('rebuild');
  INSERT INTO chat_fts (chat_fts) VALUES ('rebuild');
  `,
  // One chat thread per issue, in its project's channel, made on first discussion. The root message is an ordinary
  // message that names the issue. System messages (kind 'system': issue status changes posted into the thread) never
  // mention anyone and don't count as unread.
  `
  ALTER TABLE chat_messages ADD COLUMN kind TEXT NOT NULL DEFAULT 'message' CHECK (kind IN ('message', 'system'));
  CREATE TABLE issue_threads (
    issue_id INTEGER PRIMARY KEY REFERENCES issues(id),
    message_id INTEGER NOT NULL UNIQUE REFERENCES chat_messages(id),
    created_by INTEGER NOT NULL REFERENCES users(id),
    created_at TEXT NOT NULL
  );
  `,
  // 0.9.0 flow. Per project: work-in-progress limits per board column (JSON {status: limit}), whether they only warn
  // or are enforced for agents, and whether next_issue hands out only Ready issues. Per issue: acceptance criteria
  // (a Markdown checklist). Reviews: one row per review request, decided by approving, requesting changes or the
  // author withdrawing it; at most one undecided per issue. The 'review' status itself is just a new status value.
  // Values are checked by the service, not CHECK constraints, so these columns can be dropped again if ever needed.
  `
  ALTER TABLE projects ADD COLUMN wip_limits TEXT NOT NULL DEFAULT '{}';
  ALTER TABLE projects ADD COLUMN wip_mode TEXT NOT NULL DEFAULT 'warn';
  ALTER TABLE projects ADD COLUMN require_ready INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE issues ADD COLUMN acceptance_criteria TEXT NOT NULL DEFAULT '';
  CREATE TABLE reviews (
    id INTEGER PRIMARY KEY,
    issue_id INTEGER NOT NULL REFERENCES issues(id),
    requested_by INTEGER NOT NULL REFERENCES users(id),
    author_handler_id INTEGER REFERENCES users(id),
    request_note TEXT NOT NULL DEFAULT '',
    requested_at TEXT NOT NULL,
    reviewer_id INTEGER REFERENCES users(id),
    outcome TEXT,
    note TEXT NOT NULL DEFAULT '',
    decided_at TEXT
  );
  CREATE INDEX reviews_issue ON reviews (issue_id, id);
  CREATE UNIQUE INDEX reviews_open ON reviews (issue_id) WHERE decided_at IS NULL;
  `,
  // Skills (0.10.0): instructions agents load on demand, global (project_id NULL) or for one project. Names are unique
  // within their scope, archived ones included. Never deleted: archived instead. skill_revisions keeps every revision
  // (the current one too), so an edit never loses the text it replaced.
  `
  CREATE TABLE skills (
    id INTEGER PRIMARY KEY,
    project_id INTEGER REFERENCES projects(id),
    name TEXT NOT NULL COLLATE NOCASE,
    description TEXT NOT NULL,
    body TEXT NOT NULL,
    revision INTEGER NOT NULL DEFAULT 1,
    archived_at TEXT,
    created_by INTEGER NOT NULL REFERENCES users(id),
    created_at TEXT NOT NULL,
    updated_by INTEGER NOT NULL REFERENCES users(id),
    updated_at TEXT NOT NULL
  );
  CREATE UNIQUE INDEX skills_scope_name ON skills (COALESCE(project_id, 0), name);
  CREATE TABLE skill_revisions (
    id INTEGER PRIMARY KEY,
    skill_id INTEGER NOT NULL REFERENCES skills(id),
    revision INTEGER NOT NULL,
    description TEXT NOT NULL,
    body TEXT NOT NULL,
    archived INTEGER NOT NULL DEFAULT 0,
    edited_by INTEGER NOT NULL REFERENCES users(id),
    edited_at TEXT NOT NULL,
    UNIQUE (skill_id, revision)
  );
  `,
  // Project working agreement (0.10.0): instructions, definition of done and no-go areas, in Markdown, returned by
  // get_project and written into each agent folder's AGENTS.md by dfly sync. Earlier values stay in the event log.
  `
  ALTER TABLE projects ADD COLUMN instructions TEXT NOT NULL DEFAULT '';
  ALTER TABLE projects ADD COLUMN definition_of_done TEXT NOT NULL DEFAULT '';
  ALTER TABLE projects ADD COLUMN no_go_areas TEXT NOT NULL DEFAULT '';
  ALTER TABLE projects ADD COLUMN agreement_updated_at TEXT;
  ALTER TABLE projects ADD COLUMN agreement_updated_by INTEGER;
  `,
  // 0.10.1: links pointing at an issue (blocked_by, has_duplicate, child_of, related_to from the other side), so an
  // issue's links and the "blocked by an open issue" checks don't scan every relationship.
  `
  CREATE INDEX relationships_target ON relationships (target_id, type);
  `,
  // 0.10.1: acceptance criteria are searchable. The issue index is rebuilt with the extra column (an FTS5 table can't
  // gain a column), with triggers that keep it in step as before.
  `
  DROP TRIGGER IF EXISTS issue_fts_ai;
  DROP TRIGGER IF EXISTS issue_fts_au;
  DROP TRIGGER IF EXISTS issue_fts_ad;
  DROP TABLE IF EXISTS issue_fts;
  CREATE VIRTUAL TABLE issue_fts USING fts5(summary, description, steps, expected, actual, acceptance_criteria,
    content = 'issues', content_rowid = 'id', tokenize = 'unicode61 remove_diacritics 2');
  CREATE TRIGGER issue_fts_ai AFTER INSERT ON issues BEGIN
    INSERT INTO issue_fts (rowid, summary, description, steps, expected, actual, acceptance_criteria)
      VALUES (new.id, new.summary, new.description, new.steps, new.expected, new.actual, new.acceptance_criteria);
  END;
  CREATE TRIGGER issue_fts_au AFTER UPDATE OF summary, description, steps, expected, actual, acceptance_criteria ON issues BEGIN
    INSERT INTO issue_fts (issue_fts, rowid, summary, description, steps, expected, actual, acceptance_criteria)
      VALUES ('delete', old.id, old.summary, old.description, old.steps, old.expected, old.actual, old.acceptance_criteria);
    INSERT INTO issue_fts (rowid, summary, description, steps, expected, actual, acceptance_criteria)
      VALUES (new.id, new.summary, new.description, new.steps, new.expected, new.actual, new.acceptance_criteria);
  END;
  CREATE TRIGGER issue_fts_ad AFTER DELETE ON issues BEGIN
    INSERT INTO issue_fts (issue_fts, rowid, summary, description, steps, expected, actual, acceptance_criteria)
      VALUES ('delete', old.id, old.summary, old.description, old.steps, old.expected, old.actual, old.acceptance_criteria);
  END;
  INSERT INTO issue_fts (issue_fts) VALUES ('rebuild');
  `,
  // 0.12.0 quality gates. Per project: the Definition of Done mode (off | warn | enforce) and its rules as JSON
  // ({rule: {tags, categories}}; a rule present is switched on, empty lists mean every issue), and the tags and
  // categories whose issues need a person's sign-off before an agent resolves or closes them. The defaults keep what
  // came before: warn, with only the tests-verified rule, and no sign-off. Sign-offs: one row per request, decided by
  // a person approving or declining it; at most one undecided per issue. Nothing is deleted.
  `
  ALTER TABLE projects ADD COLUMN done_mode TEXT NOT NULL DEFAULT 'warn';
  ALTER TABLE projects ADD COLUMN done_rules TEXT NOT NULL DEFAULT '{"tests_verified":{}}';
  ALTER TABLE projects ADD COLUMN signoff_tags TEXT NOT NULL DEFAULT '[]';
  ALTER TABLE projects ADD COLUMN signoff_categories TEXT NOT NULL DEFAULT '[]';
  CREATE TABLE signoffs (
    id INTEGER PRIMARY KEY,
    issue_id INTEGER NOT NULL REFERENCES issues(id),
    requested_by INTEGER NOT NULL REFERENCES users(id),
    action TEXT NOT NULL DEFAULT 'resolve',
    note TEXT NOT NULL DEFAULT '',
    requested_at TEXT NOT NULL,
    decided_by INTEGER REFERENCES users(id),
    outcome TEXT,
    decision_note TEXT NOT NULL DEFAULT '',
    decided_at TEXT,
    implicit INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX signoffs_issue ON signoffs (issue_id, id);
  CREATE UNIQUE INDEX signoffs_open ON signoffs (issue_id) WHERE decided_at IS NULL;
  `,
  // 0.13.0 Factory view: the project's GitHub repository ("owner/name") and, optionally, its default branch (read from
  // GitHub when unset), used read-only to tell what is ready to push, in a pull request, merged and shipped. The
  // GitHub token is server-wide (DRAGONFLY_GITHUB_TOKEN) and never stored here.
  `
  ALTER TABLE projects ADD COLUMN github_repo TEXT;
  ALTER TABLE projects ADD COLUMN github_default_branch TEXT;
  `,
  // 0.14.0 version control (planning/version-control.md): git hosts reached through a provider (GitHub first), the
  // project's repos, branches made for issues, changes (pull requests) with every head they had, comments, checks,
  // commits that name issues, Dragonfly's merge queue, the log of short-lived git credentials handed to agents (never
  // the secret), and the webhook inbox. Reviews and test runs can point at a change and the head they were about.
  `
  CREATE TABLE git_connections (
    id INTEGER PRIMARY KEY,
    provider TEXT NOT NULL,
    name TEXT NOT NULL UNIQUE,
    config TEXT NOT NULL DEFAULT '{}',
    secret_ref TEXT,
    health TEXT NOT NULL DEFAULT '{}',
    created_by INTEGER REFERENCES users(id),
    created_at TEXT NOT NULL,
    archived_at TEXT
  );
  CREATE TABLE repos (
    id INTEGER PRIMARY KEY,
    project_id INTEGER NOT NULL REFERENCES projects(id),
    connection_id INTEGER NOT NULL REFERENCES git_connections(id),
    external_id TEXT NOT NULL,
    full_name TEXT NOT NULL,
    name TEXT NOT NULL COLLATE NOCASE,
    default_branch TEXT NOT NULL,
    visibility TEXT NOT NULL,
    sha_format TEXT NOT NULL DEFAULT 'sha1',
    settings TEXT NOT NULL DEFAULT '{}',
    capabilities TEXT NOT NULL DEFAULT '{}',
    health TEXT NOT NULL DEFAULT '{}',
    last_synced_at TEXT,
    archived_at TEXT,
    created_by INTEGER NOT NULL REFERENCES users(id),
    created_at TEXT NOT NULL,
    UNIQUE (project_id, name),
    UNIQUE (connection_id, external_id)
  );
  CREATE TABLE issue_branches (
    id INTEGER PRIMARY KEY,
    issue_id INTEGER NOT NULL REFERENCES issues(id),
    repo_id INTEGER NOT NULL REFERENCES repos(id),
    name TEXT NOT NULL,
    base_sha TEXT NOT NULL,
    head_sha TEXT,
    created_by INTEGER NOT NULL REFERENCES users(id),
    created_at TEXT NOT NULL,
    archived_at TEXT
  );
  CREATE UNIQUE INDEX issue_branches_live ON issue_branches (repo_id, name) WHERE archived_at IS NULL;
  CREATE INDEX issue_branches_issue ON issue_branches (issue_id);
  CREATE TABLE changes (
    id INTEGER PRIMARY KEY,
    repo_id INTEGER NOT NULL REFERENCES repos(id),
    issue_id INTEGER REFERENCES issues(id),
    external_id TEXT NOT NULL,
    url TEXT NOT NULL,
    branch TEXT NOT NULL,
    target_branch TEXT NOT NULL,
    title TEXT NOT NULL,
    body TEXT NOT NULL DEFAULT '',
    author_id INTEGER REFERENCES users(id),
    author_external TEXT,
    state TEXT NOT NULL,
    head_sha TEXT NOT NULL,
    base_sha TEXT NOT NULL,
    mergeable TEXT NOT NULL DEFAULT 'unknown',
    additions INTEGER NOT NULL DEFAULT 0,
    deletions INTEGER NOT NULL DEFAULT 0,
    files_changed INTEGER NOT NULL DEFAULT 0,
    merged_sha TEXT,
    merged_by INTEGER REFERENCES users(id),
    merged_at TEXT,
    closed_at TEXT,
    revision INTEGER NOT NULL DEFAULT 1,
    synced_at TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    UNIQUE (repo_id, external_id)
  );
  CREATE INDEX changes_issue ON changes (issue_id, id);
  CREATE INDEX changes_state ON changes (repo_id, state, updated_at);
  CREATE INDEX changes_head ON changes (repo_id, head_sha);
  CREATE TABLE change_heads (
    id INTEGER PRIMARY KEY,
    change_id INTEGER NOT NULL REFERENCES changes(id),
    number INTEGER NOT NULL,
    head_sha TEXT NOT NULL,
    base_sha TEXT NOT NULL,
    seen_at TEXT NOT NULL,
    UNIQUE (change_id, number)
  );
  CREATE TABLE change_comments (
    id INTEGER PRIMARY KEY,
    change_id INTEGER NOT NULL REFERENCES changes(id),
    head_sha TEXT NOT NULL,
    parent_id INTEGER REFERENCES change_comments(id),
    path TEXT,
    line INTEGER,
    start_line INTEGER,
    side TEXT CHECK (side IN ('old', 'new')),
    body TEXT NOT NULL,
    author_id INTEGER REFERENCES users(id),
    author_external TEXT,
    external_id TEXT,
    resolved_by INTEGER REFERENCES users(id),
    resolved_at TEXT,
    created_at TEXT NOT NULL,
    edited_at TEXT
  );
  CREATE INDEX change_comments_change ON change_comments (change_id, id);
  CREATE UNIQUE INDEX change_comments_external ON change_comments (change_id, external_id) WHERE external_id IS NOT NULL;
  CREATE TABLE change_checks (
    id INTEGER PRIMARY KEY,
    change_id INTEGER NOT NULL REFERENCES changes(id),
    head_sha TEXT NOT NULL,
    name TEXT NOT NULL,
    source TEXT NOT NULL,
    status TEXT NOT NULL,
    conclusion TEXT,
    url TEXT,
    external_id TEXT,
    summary TEXT,
    started_at TEXT,
    completed_at TEXT,
    UNIQUE (change_id, head_sha, name, source)
  );
  CREATE TABLE commit_issue_refs (
    repo_id INTEGER NOT NULL REFERENCES repos(id),
    sha TEXT NOT NULL,
    issue_id INTEGER NOT NULL REFERENCES issues(id),
    branch TEXT,
    author_name TEXT NOT NULL,
    message_head TEXT NOT NULL,
    url TEXT,
    committed_at TEXT NOT NULL,
    PRIMARY KEY (repo_id, sha, issue_id)
  );
  CREATE INDEX commit_issue_refs_issue ON commit_issue_refs (issue_id, committed_at);
  CREATE TABLE merge_jobs (
    id INTEGER PRIMARY KEY,
    change_id INTEGER NOT NULL REFERENCES changes(id),
    repo_id INTEGER NOT NULL REFERENCES repos(id),
    head_sha TEXT NOT NULL,
    method TEXT NOT NULL,
    state TEXT NOT NULL,
    detail TEXT NOT NULL DEFAULT '',
    override_reason TEXT,
    queued_by INTEGER NOT NULL REFERENCES users(id),
    queued_at TEXT NOT NULL,
    started_at TEXT,
    finished_at TEXT
  );
  CREATE INDEX merge_jobs_repo ON merge_jobs (repo_id, state, id);
  CREATE INDEX merge_jobs_change ON merge_jobs (change_id, id);
  CREATE TABLE git_credentials (
    id INTEGER PRIMARY KEY,
    repo_id INTEGER NOT NULL REFERENCES repos(id),
    user_id INTEGER NOT NULL REFERENCES users(id),
    token_id INTEGER REFERENCES api_tokens(id),
    access TEXT NOT NULL,
    workflows INTEGER NOT NULL DEFAULT 0,
    fingerprint TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    revoked_at TEXT,
    created_at TEXT NOT NULL
  );
  CREATE INDEX git_credentials_user ON git_credentials (user_id, expires_at);
  CREATE INDEX git_credentials_token ON git_credentials (token_id, expires_at);
  CREATE TABLE provider_deliveries (
    id INTEGER PRIMARY KEY,
    connection_id INTEGER NOT NULL REFERENCES git_connections(id),
    delivery_id TEXT NOT NULL,
    event TEXT NOT NULL,
    action TEXT,
    repo_external_id TEXT,
    payload TEXT NOT NULL,
    state TEXT NOT NULL,
    error TEXT,
    received_at TEXT NOT NULL,
    processed_at TEXT,
    UNIQUE (connection_id, delivery_id)
  );
  CREATE INDEX provider_deliveries_state ON provider_deliveries (state, id);
  ALTER TABLE reviews ADD COLUMN change_id INTEGER REFERENCES changes(id);
  ALTER TABLE reviews ADD COLUMN head_sha TEXT;
  ALTER TABLE test_runs ADD COLUMN change_id INTEGER REFERENCES changes(id);
  ALTER TABLE test_runs ADD COLUMN source TEXT NOT NULL DEFAULT 'agent';
  `,
  // 0.15.0 agent runner (planning/agent-runner.md): runners (a dfly runner process, holding a token with the runner
  // scope), runs (one agent run on one issue, or a dispatch run of a project's assigner), run tokens (api_tokens.run_id:
  // minted at lease, one project, revoked when the run ends), per-project runner settings (JSON, checked by the service),
  // and the global pause. Nothing is deleted: runs end in a final state and stay. Logs live in files beside the database.
  `
  CREATE TABLE runners (
    id INTEGER PRIMARY KEY,
    name TEXT NOT NULL UNIQUE,
    user_id INTEGER NOT NULL UNIQUE REFERENCES users(id),
    adapters TEXT NOT NULL DEFAULT '[]',
    labels TEXT NOT NULL DEFAULT '[]',
    max_concurrency INTEGER NOT NULL DEFAULT 1,
    executor TEXT,
    version TEXT,
    state TEXT NOT NULL DEFAULT 'active',
    last_seen_at TEXT,
    created_at TEXT NOT NULL,
    archived_at TEXT
  );
  CREATE TABLE runs (
    id INTEGER PRIMARY KEY,
    public_id TEXT NOT NULL UNIQUE,
    project_id INTEGER NOT NULL REFERENCES projects(id),
    issue_id INTEGER REFERENCES issues(id),
    job TEXT NOT NULL DEFAULT 'work',
    adapter TEXT NOT NULL,
    model TEXT,
    agent_user_id INTEGER REFERENCES users(id),
    runner_id INTEGER REFERENCES runners(id),
    token_id INTEGER REFERENCES api_tokens(id),
    state TEXT NOT NULL,
    reason TEXT,
    reason_detail TEXT,
    outcome TEXT,
    trigger TEXT NOT NULL,
    requested_by INTEGER REFERENCES users(id),
    request_reason TEXT NOT NULL DEFAULT '',
    attempt INTEGER NOT NULL DEFAULT 1,
    branch TEXT,
    change_id INTEGER REFERENCES changes(id),
    base_sha TEXT,
    head_sha TEXT,
    budget TEXT NOT NULL DEFAULT '{}',
    usage TEXT NOT NULL DEFAULT '{}',
    phase TEXT,
    exit_code INTEGER,
    log_bytes INTEGER NOT NULL DEFAULT 0,
    log_truncated INTEGER NOT NULL DEFAULT 0,
    summary TEXT,
    context TEXT,
    -- The issue's status and handler before the run claimed it, and what the claim set them to: a run that ends
    -- without a change puts them back, if nobody changed them meanwhile.
    prior_status TEXT,
    prior_handler_id INTEGER,
    set_status TEXT,
    set_handler_id INTEGER,
    cancel_requested_at TEXT,
    cancel_requested_by INTEGER REFERENCES users(id),
    last_heartbeat_at TEXT,
    deadline_at TEXT,
    created_at TEXT NOT NULL,
    started_at TEXT,
    finished_at TEXT
  );
  CREATE INDEX runs_state ON runs (state, id);
  CREATE INDEX runs_issue ON runs (issue_id, id);
  CREATE INDEX runs_project ON runs (project_id, created_at);
  CREATE UNIQUE INDEX runs_one_live ON runs (issue_id) WHERE state IN ('queued','starting','running') AND issue_id IS NOT NULL;
  CREATE UNIQUE INDEX runs_one_dispatch ON runs (project_id) WHERE state IN ('queued','starting','running') AND job = 'dispatch';
  ALTER TABLE api_tokens ADD COLUMN run_id INTEGER REFERENCES runs(id);
  ALTER TABLE projects ADD COLUMN runner_settings TEXT NOT NULL DEFAULT '{}';
  INSERT OR IGNORE INTO settings (key, value) VALUES ('runner_paused', '0');
  `,
  // 0.16.0 ticket types: bug, feature, suggestion, documentation or release (checked by the service, like severity).
  // Existing tickets take the type from a type:<value> tag (the earliest such tag, if several), else feature where the
  // severity is feature, else bug. The tags stay: nothing is deleted, and settings such as sign-off tags may name them.
  // A backfill, not a change anyone made: no events, and revision and updated_at are left alone.
  `
  ALTER TABLE issues ADD COLUMN type TEXT NOT NULL DEFAULT 'bug';
  UPDATE issues SET type = 'feature' WHERE severity = 'feature';
  UPDATE issues SET type = (
      SELECT lower(substr(t.name, 6)) FROM issue_tags it JOIN tags t ON t.id = it.tag_id
      WHERE it.issue_id = issues.id AND t.name IN ('type:bug', 'type:feature', 'type:suggestion', 'type:documentation', 'type:release')
      ORDER BY t.id LIMIT 1)
    WHERE EXISTS (
      SELECT 1 FROM issue_tags it JOIN tags t ON t.id = it.tag_id
      WHERE it.issue_id = issues.id AND t.name IN ('type:bug', 'type:feature', 'type:suggestion', 'type:documentation', 'type:release'));
  CREATE INDEX issues_type ON issues (project_id, type);
  `,
  // Skills pulled by function (DF-42). A member's functions (JSON array of short labels such as "lead" or "web", next to
  // the permission role). A skill's audience (JSON array of functions; empty means everyone) and always_load (a brief,
  // read at session start), both kept per revision too. Skill files are content-addressed: skill_blobs holds each text
  // once, skill_revision_files lists the files every revision had, so no revision ever loses its files. skill_usage
  // records each get_skill load and dfly sync pull. Existing skills: audience everyone, not always-load, no files.
  `
  ALTER TABLE memberships ADD COLUMN functions TEXT NOT NULL DEFAULT '[]';
  ALTER TABLE skills ADD COLUMN audience TEXT NOT NULL DEFAULT '[]';
  ALTER TABLE skills ADD COLUMN always_load INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE skill_revisions ADD COLUMN audience TEXT NOT NULL DEFAULT '[]';
  ALTER TABLE skill_revisions ADD COLUMN always_load INTEGER NOT NULL DEFAULT 0;
  CREATE TABLE skill_blobs (
    sha256 TEXT PRIMARY KEY,
    content TEXT NOT NULL,
    size INTEGER NOT NULL
  );
  CREATE TABLE skill_revision_files (
    skill_id INTEGER NOT NULL REFERENCES skills(id),
    revision INTEGER NOT NULL,
    path TEXT NOT NULL,
    sha256 TEXT NOT NULL REFERENCES skill_blobs(sha256),
    PRIMARY KEY (skill_id, revision, path)
  );
  CREATE TABLE skill_usage (
    id INTEGER PRIMARY KEY,
    skill_id INTEGER NOT NULL REFERENCES skills(id),
    revision INTEGER NOT NULL,
    user_id INTEGER NOT NULL REFERENCES users(id),
    project_id INTEGER REFERENCES projects(id),
    kind TEXT NOT NULL,
    at TEXT NOT NULL
  );
  CREATE INDEX skill_usage_skill ON skill_usage (skill_id, at);
  `,
  // DF-44 scheduled runs: a project's schedules (a job kind, a time of day in a time zone, days of the week), one row
  // per due slot (queued, refused with a reason, or missed while the server was down; the unique key is what makes it
  // one run per slot, across restarts and close ticks), and the schedule a run came from. A scheduled run has no
  // ticket, and one schedule has at most one live run. active_since: slots before it never fire (set on create, when
  // re-enabled and when the timing changes). Nothing is deleted: schedules are disabled or archived.
  `
  CREATE TABLE run_schedules (
    id INTEGER PRIMARY KEY,
    project_id INTEGER NOT NULL REFERENCES projects(id),
    name TEXT NOT NULL,
    kind TEXT NOT NULL DEFAULT 'prompt',
    prompt TEXT NOT NULL DEFAULT '',
    time_of_day TEXT NOT NULL,
    time_zone TEXT NOT NULL,
    days TEXT NOT NULL DEFAULT '["sun","mon","tue","wed","thu","fri","sat"]',
    enabled INTEGER NOT NULL DEFAULT 1,
    agent TEXT,
    adapter TEXT,
    model TEXT,
    max_minutes INTEGER,
    options TEXT NOT NULL DEFAULT '{}',
    active_since TEXT NOT NULL,
    created_by INTEGER REFERENCES users(id),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    archived_at TEXT,
    UNIQUE (project_id, name)
  );
  CREATE TABLE run_schedule_slots (
    id INTEGER PRIMARY KEY,
    schedule_id INTEGER NOT NULL REFERENCES run_schedules(id),
    slot_at TEXT NOT NULL,
    local_time TEXT NOT NULL,
    outcome TEXT NOT NULL,
    reason TEXT,
    detail TEXT,
    run_id INTEGER REFERENCES runs(id),
    created_at TEXT NOT NULL,
    UNIQUE (schedule_id, slot_at)
  );
  ALTER TABLE runs ADD COLUMN schedule_id INTEGER REFERENCES run_schedules(id);
  CREATE INDEX runs_schedule ON runs (schedule_id, id) WHERE schedule_id IS NOT NULL;
  CREATE UNIQUE INDEX runs_one_scheduled ON runs (schedule_id) WHERE state IN ('queued','starting','running') AND schedule_id IS NOT NULL;
  `,
  // 0.18.0 asks: one question to one person on a ticket (src/asks.ts), and @mentions in ticket notes. At most one open
  // ask per ticket. prev_status is where the ticket goes back to when the ask is answered, withdrawn or declined.
  // Existing tickets in feedback become asks, so Waiting on you shows them the new way (the tags stay, untouched):
  //   1. tagged owner-<username> for an enabled human user: an ask to that user (the earliest such tag); kind account
  //      when also tagged business, else decision;
  //   2. then, tagged needs-hands or needs-human: a hands ask to the project's one person who manages it (human,
  //      enabled, non-admin members with the manager role on the project itself; if there are none, the human
  //      administrators); skipped unless there is exactly one.
  // The question is the latest public handoff note, else the description, else the summary (at most 4000 characters).
  // asked_by is the reporter, asked_at when the ticket entered feedback. prev_status is the status the ticket had before
  // its latest move into feedback (from the events table) when that was new, acknowledged, confirmed or assigned, else
  // confirmed (a valid move from feedback). A backfill: no events, no chat messages, and issues are not touched.
  `
  CREATE TABLE asks (
    id INTEGER PRIMARY KEY,
    issue_id INTEGER NOT NULL REFERENCES issues(id),
    to_id INTEGER NOT NULL REFERENCES users(id),
    kind TEXT NOT NULL CHECK (kind IN ('decision','hands','account','info')),
    question TEXT NOT NULL,
    options TEXT NOT NULL DEFAULT '[]',
    recommended TEXT,
    asked_by INTEGER NOT NULL REFERENCES users(id),
    asked_at TEXT NOT NULL,
    prev_status TEXT NOT NULL,
    state TEXT NOT NULL DEFAULT 'open' CHECK (state IN ('open','answered','withdrawn','declined')),
    answer TEXT NOT NULL DEFAULT '',
    choice TEXT,
    answered_by INTEGER REFERENCES users(id),
    answered_at TEXT,
    note_id INTEGER REFERENCES notes(id),
    withdrawn_by INTEGER REFERENCES users(id),
    withdrawn_at TEXT,
    reason TEXT NOT NULL DEFAULT '',
    snoozed_until TEXT,
    -- The chat message that told the person (in the ticket's thread); Waiting on you lists the ask, not that mention.
    notice_id INTEGER REFERENCES chat_messages(id),
    migrated INTEGER NOT NULL DEFAULT 0
  );
  CREATE UNIQUE INDEX asks_one_open ON asks (issue_id) WHERE state = 'open';
  CREATE INDEX asks_issue ON asks (issue_id, id);
  CREATE INDEX asks_to ON asks (to_id, state);
  CREATE INDEX asks_by ON asks (asked_by, state);
  CREATE TABLE note_mentions (
    note_id INTEGER NOT NULL REFERENCES notes(id),
    user_id INTEGER NOT NULL REFERENCES users(id),
    created_at TEXT NOT NULL,
    read_at TEXT,
    PRIMARY KEY (note_id, user_id)
  );
  CREATE INDEX note_mentions_user ON note_mentions (user_id, read_at);

  INSERT INTO asks (issue_id, to_id, kind, question, asked_by, asked_at, prev_status, migrated)
  SELECT c.id, c.to_id,
    CASE WHEN EXISTS (SELECT 1 FROM issue_tags it JOIN tags t ON t.id = it.tag_id WHERE it.issue_id = c.id AND t.name = 'business') THEN 'account' ELSE 'decision' END,
    CASE WHEN length(c.q) > 4000 THEN substr(c.q, 1, 3999) || '…' ELSE c.q END,
    c.reporter_id, c.since, c.prev, 1
  FROM (
    SELECT i.id, i.reporter_id, COALESCE(i.status_changed_at, i.created_at) AS since,
      (SELECT u.id FROM issue_tags it JOIN tags t ON t.id = it.tag_id JOIN users u ON t.name = 'owner-' || u.username
        WHERE it.issue_id = i.id AND u.kind = 'human' AND u.disabled = 0 ORDER BY t.id LIMIT 1) AS to_id,
      COALESCE(
        (SELECT n.body FROM notes n WHERE n.issue_id = i.id AND n.kind = 'handoff' AND n.visibility = 'public' AND trim(n.body) <> '' ORDER BY n.id DESC LIMIT 1),
        NULLIF(trim(i.description), ''), i.summary) AS q,
      CASE WHEN (SELECT e.old_value FROM events e WHERE e.issue_id = i.id AND e.type = 'status_changed' AND e.new_value = 'feedback' ORDER BY e.id DESC LIMIT 1)
             IN ('new','acknowledged','confirmed','assigned')
           THEN (SELECT e.old_value FROM events e WHERE e.issue_id = i.id AND e.type = 'status_changed' AND e.new_value = 'feedback' ORDER BY e.id DESC LIMIT 1)
           ELSE 'confirmed' END AS prev
    FROM issues i
    WHERE i.status = 'feedback' AND NOT EXISTS (SELECT 1 FROM asks a WHERE a.issue_id = i.id AND a.state = 'open')
  ) c
  WHERE c.to_id IS NOT NULL;

  INSERT INTO asks (issue_id, to_id, kind, question, asked_by, asked_at, prev_status, migrated)
  SELECT c.id, c.to_id, 'hands',
    CASE WHEN length(c.q) > 4000 THEN substr(c.q, 1, 3999) || '…' ELSE c.q END,
    c.reporter_id, c.since, c.prev, 1
  FROM (
    SELECT i.id, i.reporter_id, COALESCE(i.status_changed_at, i.created_at) AS since,
      CASE
        WHEN (SELECT count(*) FROM memberships m JOIN users u ON u.id = m.user_id
              WHERE m.project_id = i.project_id AND m.role >= 70 AND u.kind = 'human' AND u.disabled = 0 AND u.is_admin = 0) = 1
          THEN (SELECT u.id FROM memberships m JOIN users u ON u.id = m.user_id
                WHERE m.project_id = i.project_id AND m.role >= 70 AND u.kind = 'human' AND u.disabled = 0 AND u.is_admin = 0)
        WHEN (SELECT count(*) FROM memberships m JOIN users u ON u.id = m.user_id
              WHERE m.project_id = i.project_id AND m.role >= 70 AND u.kind = 'human' AND u.disabled = 0 AND u.is_admin = 0) = 0
             AND (SELECT count(*) FROM users u WHERE u.kind = 'human' AND u.disabled = 0 AND u.is_admin = 1) = 1
          THEN (SELECT u.id FROM users u WHERE u.kind = 'human' AND u.disabled = 0 AND u.is_admin = 1)
      END AS to_id,
      COALESCE(
        (SELECT n.body FROM notes n WHERE n.issue_id = i.id AND n.kind = 'handoff' AND n.visibility = 'public' AND trim(n.body) <> '' ORDER BY n.id DESC LIMIT 1),
        NULLIF(trim(i.description), ''), i.summary) AS q,
      CASE WHEN (SELECT e.old_value FROM events e WHERE e.issue_id = i.id AND e.type = 'status_changed' AND e.new_value = 'feedback' ORDER BY e.id DESC LIMIT 1)
             IN ('new','acknowledged','confirmed','assigned')
           THEN (SELECT e.old_value FROM events e WHERE e.issue_id = i.id AND e.type = 'status_changed' AND e.new_value = 'feedback' ORDER BY e.id DESC LIMIT 1)
           ELSE 'confirmed' END AS prev
    FROM issues i
    WHERE i.status = 'feedback'
      AND NOT EXISTS (SELECT 1 FROM asks a WHERE a.issue_id = i.id AND a.state = 'open')
      AND EXISTS (SELECT 1 FROM issue_tags it JOIN tags t ON t.id = it.tag_id WHERE it.issue_id = i.id AND t.name IN ('needs-hands','needs-human'))
  ) c
  WHERE c.to_id IS NOT NULL;
  `,
  // DF-45 skill change proposals: anyone who can read a scope suggests a change to its skills (create, edit, archive, or
  // merge: edit one and archive others); only a person who may write that scope decides. project_id is the scope (NULL:
  // global). skill_id is the skill changed (merge: the one kept), base_revision its revision when proposed; changes is
  // the proposed fields (JSON), merge_from the skills a merge archives ([{id, revision}]), evidence the ticket keys.
  // applied records what approving wrote. A revision made by approving one names it (skill_revisions.proposal_id).
  // Nothing is deleted: proposals end approved, rejected, withdrawn or superseded.
  `
  CREATE TABLE skill_proposals (
    id INTEGER PRIMARY KEY,
    kind TEXT NOT NULL CHECK (kind IN ('create','edit','archive','merge')),
    project_id INTEGER REFERENCES projects(id),
    skill_id INTEGER REFERENCES skills(id),
    name TEXT NOT NULL,
    base_revision INTEGER,
    changes TEXT NOT NULL DEFAULT '{}',
    merge_from TEXT NOT NULL DEFAULT '[]',
    reason TEXT NOT NULL,
    evidence TEXT NOT NULL DEFAULT '[]',
    state TEXT NOT NULL DEFAULT 'open' CHECK (state IN ('open','approved','rejected','withdrawn','superseded')),
    proposed_by INTEGER NOT NULL REFERENCES users(id),
    proposed_at TEXT NOT NULL,
    run_id INTEGER REFERENCES runs(id),
    schedule_id INTEGER REFERENCES run_schedules(id),
    decided_by INTEGER REFERENCES users(id),
    decided_at TEXT,
    decision_note TEXT NOT NULL DEFAULT '',
    applied TEXT,
    superseded_by INTEGER REFERENCES skill_proposals(id)
  );
  CREATE INDEX skill_proposals_state ON skill_proposals (state, project_id);
  CREATE INDEX skill_proposals_proposer ON skill_proposals (proposed_by, proposed_at);
  ALTER TABLE skill_revisions ADD COLUMN proposal_id INTEGER REFERENCES skill_proposals(id);
  `,  // 28: failure reports (DF-15). A report that carries crash details (an error, the app version or an occurrence
  // key) is a failure report: issues.failures counts them, and each is kept with its version and outcome. The
  // occurrence key is unique per project, so importing the same crash twice counts it once.
  `
  ALTER TABLE issues ADD COLUMN failures INTEGER NOT NULL DEFAULT 0;
  CREATE TABLE failure_reports (
    id INTEGER PRIMARY KEY,
    project_id INTEGER NOT NULL REFERENCES projects(id),
    issue_id INTEGER NOT NULL REFERENCES issues(id),
    occurrence_key TEXT,
    app_version TEXT,
    environment TEXT,
    error_type TEXT,
    occurred_at TEXT,
    reported_by INTEGER NOT NULL REFERENCES users(id),
    reported_at TEXT NOT NULL,
    outcome TEXT NOT NULL CHECK (outcome IN ('created','repeat','regression','older_version'))
  );
  CREATE UNIQUE INDEX failure_reports_key ON failure_reports (project_id, occurrence_key) WHERE occurrence_key IS NOT NULL;
  CREATE INDEX failure_reports_issue ON failure_reports (issue_id);
  CREATE INDEX failure_reports_project ON failure_reports (project_id, reported_at);
  `,  // 29: the Brain (DF-55). Entries (pages, decisions, lessons, findings) in the Company space (project_id NULL) or a
  // project's space, each revision kept in brain_revisions. An edit by someone who can't review it, to an entry a
  // reviewer has approved, waits in brain_proposals until a reviewer decides. Full-text indexes for the entries and
  // for what had none (skills, working agreements, asks), so one search covers everything in the app.
  `
  CREATE TABLE brain_entries (
    id INTEGER PRIMARY KEY,
    project_id INTEGER REFERENCES projects(id),
    type TEXT NOT NULL CHECK (type IN ('page','decision','lesson','finding')),
    title TEXT NOT NULL,
    folder TEXT NOT NULL DEFAULT '',
    body TEXT NOT NULL DEFAULT '',
    read_when TEXT NOT NULL DEFAULT '',
    source TEXT NOT NULL DEFAULT '',
    tags TEXT NOT NULL DEFAULT '[]',
    owner_user_id INTEGER REFERENCES users(id),
    owner_function TEXT,
    revision INTEGER NOT NULL DEFAULT 1,
    reviewed INTEGER NOT NULL DEFAULT 0,
    reviewed_by INTEGER REFERENCES users(id),
    reviewed_at TEXT,
    checked_by INTEGER NOT NULL REFERENCES users(id),
    checked_at TEXT NOT NULL,
    archived_at TEXT,
    created_by INTEGER NOT NULL REFERENCES users(id),
    created_at TEXT NOT NULL,
    updated_by INTEGER NOT NULL REFERENCES users(id),
    updated_at TEXT NOT NULL
  );
  CREATE INDEX brain_entries_space ON brain_entries (COALESCE(project_id, 0), type, archived_at);
  CREATE TABLE brain_entry_issues (
    entry_id INTEGER NOT NULL REFERENCES brain_entries(id),
    issue_id INTEGER NOT NULL REFERENCES issues(id),
    PRIMARY KEY (entry_id, issue_id)
  ) WITHOUT ROWID;
  CREATE INDEX brain_entry_issues_issue ON brain_entry_issues (issue_id);
  CREATE TABLE brain_proposals (
    id INTEGER PRIMARY KEY,
    entry_id INTEGER NOT NULL REFERENCES brain_entries(id),
    base_revision INTEGER NOT NULL,
    changes TEXT NOT NULL,
    note TEXT NOT NULL DEFAULT '',
    state TEXT NOT NULL DEFAULT 'open' CHECK (state IN ('open','approved','rejected','withdrawn','superseded')),
    proposed_by INTEGER NOT NULL REFERENCES users(id),
    proposed_at TEXT NOT NULL,
    decided_by INTEGER REFERENCES users(id),
    decided_at TEXT,
    decision_note TEXT NOT NULL DEFAULT ''
  );
  CREATE INDEX brain_proposals_entry ON brain_proposals (entry_id, state);
  CREATE INDEX brain_proposals_state ON brain_proposals (state, proposed_at);
  CREATE TABLE brain_revisions (
    id INTEGER PRIMARY KEY,
    entry_id INTEGER NOT NULL REFERENCES brain_entries(id),
    revision INTEGER NOT NULL,
    title TEXT NOT NULL,
    folder TEXT NOT NULL,
    body TEXT NOT NULL,
    read_when TEXT NOT NULL,
    source TEXT NOT NULL,
    tags TEXT NOT NULL,
    issues TEXT NOT NULL,
    owner_user_id INTEGER REFERENCES users(id),
    owner_function TEXT,
    archived INTEGER NOT NULL DEFAULT 0,
    reviewed INTEGER NOT NULL DEFAULT 0,
    note TEXT NOT NULL DEFAULT '',
    edited_by INTEGER NOT NULL REFERENCES users(id),
    edited_at TEXT NOT NULL,
    proposal_id INTEGER REFERENCES brain_proposals(id)
  );
  CREATE UNIQUE INDEX brain_revisions_entry ON brain_revisions (entry_id, revision);

  CREATE VIRTUAL TABLE brain_fts USING fts5(title, read_when, body, tags, content = 'brain_entries', content_rowid = 'id', tokenize = 'unicode61 remove_diacritics 2');
  CREATE TRIGGER brain_fts_ai AFTER INSERT ON brain_entries BEGIN
    INSERT INTO brain_fts (rowid, title, read_when, body, tags) VALUES (new.id, new.title, new.read_when, new.body, new.tags);
  END;
  CREATE TRIGGER brain_fts_au AFTER UPDATE OF title, read_when, body, tags ON brain_entries BEGIN
    INSERT INTO brain_fts (brain_fts, rowid, title, read_when, body, tags) VALUES ('delete', old.id, old.title, old.read_when, old.body, old.tags);
    INSERT INTO brain_fts (rowid, title, read_when, body, tags) VALUES (new.id, new.title, new.read_when, new.body, new.tags);
  END;
  CREATE TRIGGER brain_fts_ad AFTER DELETE ON brain_entries BEGIN
    INSERT INTO brain_fts (brain_fts, rowid, title, read_when, body, tags) VALUES ('delete', old.id, old.title, old.read_when, old.body, old.tags);
  END;

  CREATE VIRTUAL TABLE skill_fts USING fts5(name, description, body, content = 'skills', content_rowid = 'id', tokenize = 'unicode61 remove_diacritics 2');
  CREATE TRIGGER skill_fts_ai AFTER INSERT ON skills BEGIN
    INSERT INTO skill_fts (rowid, name, description, body) VALUES (new.id, new.name, new.description, new.body);
  END;
  CREATE TRIGGER skill_fts_au AFTER UPDATE OF name, description, body ON skills BEGIN
    INSERT INTO skill_fts (skill_fts, rowid, name, description, body) VALUES ('delete', old.id, old.name, old.description, old.body);
    INSERT INTO skill_fts (rowid, name, description, body) VALUES (new.id, new.name, new.description, new.body);
  END;
  CREATE TRIGGER skill_fts_ad AFTER DELETE ON skills BEGIN
    INSERT INTO skill_fts (skill_fts, rowid, name, description, body) VALUES ('delete', old.id, old.name, old.description, old.body);
  END;

  CREATE VIRTUAL TABLE ask_fts USING fts5(question, answer, content = 'asks', content_rowid = 'id', tokenize = 'unicode61 remove_diacritics 2');
  CREATE TRIGGER ask_fts_ai AFTER INSERT ON asks BEGIN
    INSERT INTO ask_fts (rowid, question, answer) VALUES (new.id, new.question, new.answer);
  END;
  CREATE TRIGGER ask_fts_au AFTER UPDATE OF question, answer ON asks BEGIN
    INSERT INTO ask_fts (ask_fts, rowid, question, answer) VALUES ('delete', old.id, old.question, old.answer);
    INSERT INTO ask_fts (rowid, question, answer) VALUES (new.id, new.question, new.answer);
  END;
  CREATE TRIGGER ask_fts_ad AFTER DELETE ON asks BEGIN
    INSERT INTO ask_fts (ask_fts, rowid, question, answer) VALUES ('delete', old.id, old.question, old.answer);
  END;

  CREATE VIRTUAL TABLE agreement_fts USING fts5(instructions, definition_of_done, no_go_areas, content = 'projects', content_rowid = 'id', tokenize = 'unicode61 remove_diacritics 2');
  CREATE TRIGGER agreement_fts_ai AFTER INSERT ON projects BEGIN
    INSERT INTO agreement_fts (rowid, instructions, definition_of_done, no_go_areas) VALUES (new.id, new.instructions, new.definition_of_done, new.no_go_areas);
  END;
  CREATE TRIGGER agreement_fts_au AFTER UPDATE OF instructions, definition_of_done, no_go_areas ON projects BEGIN
    INSERT INTO agreement_fts (agreement_fts, rowid, instructions, definition_of_done, no_go_areas) VALUES ('delete', old.id, old.instructions, old.definition_of_done, old.no_go_areas);
    INSERT INTO agreement_fts (rowid, instructions, definition_of_done, no_go_areas) VALUES (new.id, new.instructions, new.definition_of_done, new.no_go_areas);
  END;
  CREATE TRIGGER agreement_fts_ad AFTER DELETE ON projects BEGIN
    INSERT INTO agreement_fts (agreement_fts, rowid, instructions, definition_of_done, no_go_areas) VALUES ('delete', old.id, old.instructions, old.definition_of_done, old.no_go_areas);
  END;

  INSERT INTO skill_fts (skill_fts) VALUES ('rebuild');
  INSERT INTO ask_fts (ask_fts) VALUES ('rebuild');
  INSERT INTO agreement_fts (agreement_fts) VALUES ('rebuild');
  `,  // 30: self-maintained knowledge (DF-56). projects.knowledge_edits says whether developers' (so agents') changes to the
  // project's skills and Brain entries apply at once (direct) or wait as before (review, the default); the Company
  // space's choice is the setting company_knowledge_edits. Skills get tags; entries get an audience (functions, as on
  // skills) and reviewed_revision, the last revision a reviewer wrote or approved, which stays when a later edit makes
  // the entry unreviewed. Revisions of both record the reason, the ticket the change came from and, for a revert, the
  // revision it brought back; an entry's revision with checked = 1 changed nothing: someone checked it and cleared what
  // was said against it. The new entry type memory needs a wider CHECK, so the Brain's tables are rebuilt: their
  // rows are copied aside, the tables made again (children dropped first, so foreign keys hold) and the rows put back.
  `
  ALTER TABLE projects ADD COLUMN knowledge_edits TEXT NOT NULL DEFAULT 'review' CHECK (knowledge_edits IN ('direct','review'));
  INSERT OR IGNORE INTO settings (key, value) VALUES ('company_knowledge_edits', 'review');
  ALTER TABLE skills ADD COLUMN tags TEXT NOT NULL DEFAULT '[]';
  ALTER TABLE skill_revisions ADD COLUMN tags TEXT NOT NULL DEFAULT '[]';
  ALTER TABLE skill_revisions ADD COLUMN note TEXT NOT NULL DEFAULT '';
  ALTER TABLE skill_revisions ADD COLUMN issue_id INTEGER REFERENCES issues(id);
  ALTER TABLE skill_revisions ADD COLUMN reverted_from INTEGER;
  CREATE INDEX skill_revisions_at ON skill_revisions (edited_at);

  CREATE TABLE brain_entries_copy AS SELECT * FROM brain_entries;
  CREATE TABLE brain_entry_issues_copy AS SELECT * FROM brain_entry_issues;
  CREATE TABLE brain_proposals_copy AS SELECT * FROM brain_proposals;
  CREATE TABLE brain_revisions_copy AS SELECT * FROM brain_revisions;
  DROP TRIGGER brain_fts_ai;
  DROP TRIGGER brain_fts_au;
  DROP TRIGGER brain_fts_ad;
  DROP TABLE brain_revisions;
  DROP TABLE brain_proposals;
  DROP TABLE brain_entry_issues;
  DROP TABLE brain_entries;
  CREATE TABLE brain_entries (
    id INTEGER PRIMARY KEY,
    project_id INTEGER REFERENCES projects(id),
    type TEXT NOT NULL CHECK (type IN ('page','decision','lesson','finding','memory')),
    title TEXT NOT NULL,
    folder TEXT NOT NULL DEFAULT '',
    body TEXT NOT NULL DEFAULT '',
    read_when TEXT NOT NULL DEFAULT '',
    source TEXT NOT NULL DEFAULT '',
    tags TEXT NOT NULL DEFAULT '[]',
    audience TEXT NOT NULL DEFAULT '[]',
    owner_user_id INTEGER REFERENCES users(id),
    owner_function TEXT,
    revision INTEGER NOT NULL DEFAULT 1,
    reviewed INTEGER NOT NULL DEFAULT 0,
    reviewed_revision INTEGER,
    reviewed_by INTEGER REFERENCES users(id),
    reviewed_at TEXT,
    checked_by INTEGER NOT NULL REFERENCES users(id),
    checked_at TEXT NOT NULL,
    archived_at TEXT,
    created_by INTEGER NOT NULL REFERENCES users(id),
    created_at TEXT NOT NULL,
    updated_by INTEGER NOT NULL REFERENCES users(id),
    updated_at TEXT NOT NULL,
    CHECK (type <> 'memory' OR (project_id IS NOT NULL AND owner_user_id IS NOT NULL))
  );
  CREATE INDEX brain_entries_space ON brain_entries (COALESCE(project_id, 0), type, archived_at);
  CREATE INDEX brain_entries_memory ON brain_entries (owner_user_id, project_id) WHERE type = 'memory';
  CREATE TABLE brain_entry_issues (
    entry_id INTEGER NOT NULL REFERENCES brain_entries(id),
    issue_id INTEGER NOT NULL REFERENCES issues(id),
    PRIMARY KEY (entry_id, issue_id)
  ) WITHOUT ROWID;
  CREATE INDEX brain_entry_issues_issue ON brain_entry_issues (issue_id);
  CREATE TABLE brain_proposals (
    id INTEGER PRIMARY KEY,
    entry_id INTEGER NOT NULL REFERENCES brain_entries(id),
    base_revision INTEGER NOT NULL,
    changes TEXT NOT NULL,
    note TEXT NOT NULL DEFAULT '',
    reverted_from INTEGER,
    issue_id INTEGER REFERENCES issues(id),
    state TEXT NOT NULL DEFAULT 'open' CHECK (state IN ('open','approved','rejected','withdrawn','superseded')),
    proposed_by INTEGER NOT NULL REFERENCES users(id),
    proposed_at TEXT NOT NULL,
    decided_by INTEGER REFERENCES users(id),
    decided_at TEXT,
    decision_note TEXT NOT NULL DEFAULT ''
  );
  CREATE INDEX brain_proposals_entry ON brain_proposals (entry_id, state);
  CREATE INDEX brain_proposals_state ON brain_proposals (state, proposed_at);
  CREATE TABLE brain_revisions (
    id INTEGER PRIMARY KEY,
    entry_id INTEGER NOT NULL REFERENCES brain_entries(id),
    revision INTEGER NOT NULL,
    title TEXT NOT NULL,
    folder TEXT NOT NULL,
    body TEXT NOT NULL,
    read_when TEXT NOT NULL,
    source TEXT NOT NULL,
    tags TEXT NOT NULL,
    audience TEXT NOT NULL DEFAULT '[]',
    issues TEXT NOT NULL,
    owner_user_id INTEGER REFERENCES users(id),
    owner_function TEXT,
    archived INTEGER NOT NULL DEFAULT 0,
    checked INTEGER NOT NULL DEFAULT 0,
    reviewed INTEGER NOT NULL DEFAULT 0,
    note TEXT NOT NULL DEFAULT '',
    issue_id INTEGER REFERENCES issues(id),
    reverted_from INTEGER,
    edited_by INTEGER NOT NULL REFERENCES users(id),
    edited_at TEXT NOT NULL,
    proposal_id INTEGER REFERENCES brain_proposals(id)
  );
  CREATE UNIQUE INDEX brain_revisions_entry ON brain_revisions (entry_id, revision);
  CREATE INDEX brain_revisions_at ON brain_revisions (edited_at);

  INSERT INTO brain_entries (id, project_id, type, title, folder, body, read_when, source, tags, owner_user_id, owner_function, revision, reviewed, reviewed_revision, reviewed_by,
      reviewed_at, checked_by, checked_at, archived_at, created_by, created_at, updated_by, updated_at)
    SELECT c.id, c.project_id, c.type, c.title, c.folder, c.body, c.read_when, c.source, c.tags, c.owner_user_id, c.owner_function, c.revision, c.reviewed,
      (SELECT max(v.revision) FROM brain_revisions_copy v WHERE v.entry_id = c.id AND v.reviewed = 1), c.reviewed_by,
      c.reviewed_at, c.checked_by, c.checked_at, c.archived_at, c.created_by, c.created_at, c.updated_by, c.updated_at FROM brain_entries_copy c;
  INSERT INTO brain_entry_issues (entry_id, issue_id) SELECT entry_id, issue_id FROM brain_entry_issues_copy;
  INSERT INTO brain_proposals (id, entry_id, base_revision, changes, note, state, proposed_by, proposed_at, decided_by, decided_at, decision_note)
    SELECT id, entry_id, base_revision, changes, note, state, proposed_by, proposed_at, decided_by, decided_at, decision_note FROM brain_proposals_copy;
  INSERT INTO brain_revisions (id, entry_id, revision, title, folder, body, read_when, source, tags, issues, owner_user_id, owner_function, archived, reviewed, note, edited_by, edited_at, proposal_id)
    SELECT id, entry_id, revision, title, folder, body, read_when, source, tags, issues, owner_user_id, owner_function, archived, reviewed, note, edited_by, edited_at, proposal_id FROM brain_revisions_copy;
  DROP TABLE brain_entries_copy;
  DROP TABLE brain_entry_issues_copy;
  DROP TABLE brain_proposals_copy;
  DROP TABLE brain_revisions_copy;

  CREATE TRIGGER brain_fts_ai AFTER INSERT ON brain_entries BEGIN
    INSERT INTO brain_fts (rowid, title, read_when, body, tags) VALUES (new.id, new.title, new.read_when, new.body, new.tags);
  END;
  CREATE TRIGGER brain_fts_au AFTER UPDATE OF title, read_when, body, tags ON brain_entries BEGIN
    INSERT INTO brain_fts (brain_fts, rowid, title, read_when, body, tags) VALUES ('delete', old.id, old.title, old.read_when, old.body, old.tags);
    INSERT INTO brain_fts (rowid, title, read_when, body, tags) VALUES (new.id, new.title, new.read_when, new.body, new.tags);
  END;
  CREATE TRIGGER brain_fts_ad AFTER DELETE ON brain_entries BEGIN
    INSERT INTO brain_fts (brain_fts, rowid, title, read_when, body, tags) VALUES ('delete', old.id, old.title, old.read_when, old.body, old.tags);
  END;
  INSERT INTO brain_fts (brain_fts) VALUES ('rebuild');
  `,  // 31: knowledge flow (DF-57). The Definition of Done rule lesson_recorded (bugs only) joins the rules of every project
  // except those already enforcing theirs, where it would start refusing resolves nobody agreed to: their managers can
  // switch it on. "No lesson, because ..." is kept per ticket. An answered decision ask names the decision entry it
  // became (so it never becomes two). Deliveries: what recall handed to whom, on a claim or in a run's brief, one row per
  // Brain entry or lesson note. Marks: an agent's word on an entry it was given, helped or wrong; counts says whether it
  // may stop the entry (src/brain.ts); editing, approving or checking the entry clears its open wrong marks. A lesson note
  // has a read_when line (matched on, so note_fts is made again with it) and can be superseded by a later one on its
  // ticket: lesson_changes logs each replacement, and each time one was taken back. asks.answer_seen_at: when the asker read the answer; asks whose notice they had read count as seen.
  `
  UPDATE projects SET done_rules = json_set(done_rules, '$.lesson_recorded', json('{}')) WHERE done_mode <> 'enforce' AND json_valid(done_rules);
  CREATE TABLE no_lessons (
    id INTEGER PRIMARY KEY,
    issue_id INTEGER NOT NULL REFERENCES issues(id),
    reason TEXT NOT NULL,
    stated_by INTEGER NOT NULL REFERENCES users(id),
    stated_at TEXT NOT NULL
  );
  CREATE INDEX no_lessons_issue ON no_lessons (issue_id);
  ALTER TABLE asks ADD COLUMN entry_id INTEGER REFERENCES brain_entries(id);
  CREATE INDEX asks_entry ON asks (entry_id) WHERE entry_id IS NOT NULL;
  ALTER TABLE asks ADD COLUMN answer_seen_at TEXT;
  UPDATE asks SET answer_seen_at = answered_at WHERE state IN ('answered', 'declined') AND NOT EXISTS (
    SELECT 1 FROM issue_threads t JOIN chat_messages m ON m.parent_id = t.message_id JOIN chat_mentions x ON x.message_id = m.id AND x.user_id = asks.asked_by
      LEFT JOIN chat_members mem ON mem.channel_id = m.channel_id AND mem.user_id = asks.asked_by
    WHERE t.issue_id = asks.issue_id AND m.author_id = asks.answered_by AND m.created_at >= asks.answered_at AND m.id > COALESCE(mem.last_read_id, 0));
  ALTER TABLE notes ADD COLUMN read_when TEXT NOT NULL DEFAULT '';
  ALTER TABLE notes ADD COLUMN superseded_by INTEGER REFERENCES notes(id);
  CREATE TABLE lesson_changes (
    id INTEGER PRIMARY KEY,
    note_id INTEGER NOT NULL REFERENCES notes(id),
    other_id INTEGER NOT NULL REFERENCES notes(id),
    action TEXT NOT NULL CHECK (action IN ('replaced','restored')),
    reason TEXT NOT NULL DEFAULT '',
    changed_by INTEGER NOT NULL REFERENCES users(id),
    changed_at TEXT NOT NULL
  );
  DROP TRIGGER note_fts_ai;
  DROP TRIGGER note_fts_au;
  DROP TRIGGER note_fts_ad;
  DROP TABLE note_fts;
  CREATE VIRTUAL TABLE note_fts USING fts5(body, read_when, content = 'notes', content_rowid = 'id', tokenize = 'unicode61 remove_diacritics 2');
  CREATE TRIGGER note_fts_ai AFTER INSERT ON notes BEGIN
    INSERT INTO note_fts (rowid, body, read_when) VALUES (new.id, new.body, new.read_when);
  END;
  CREATE TRIGGER note_fts_au AFTER UPDATE OF body, read_when ON notes BEGIN
    INSERT INTO note_fts (note_fts, rowid, body, read_when) VALUES ('delete', old.id, old.body, old.read_when);
    INSERT INTO note_fts (rowid, body, read_when) VALUES (new.id, new.body, new.read_when);
  END;
  CREATE TRIGGER note_fts_ad AFTER DELETE ON notes BEGIN
    INSERT INTO note_fts (note_fts, rowid, body, read_when) VALUES ('delete', old.id, old.body, old.read_when);
  END;
  INSERT INTO note_fts (note_fts) VALUES ('rebuild');
  CREATE TABLE knowledge_deliveries (
    id INTEGER PRIMARY KEY,
    entry_id INTEGER REFERENCES brain_entries(id),
    note_id INTEGER REFERENCES notes(id),
    revision INTEGER,
    issue_id INTEGER NOT NULL REFERENCES issues(id),
    user_id INTEGER NOT NULL REFERENCES users(id),
    run_id INTEGER REFERENCES runs(id),
    via TEXT NOT NULL CHECK (via IN ('claim','run','index')),
    delivered_at TEXT NOT NULL,
    CHECK ((entry_id IS NULL) <> (note_id IS NULL))
  );
  CREATE INDEX knowledge_deliveries_entry ON knowledge_deliveries (entry_id);
  CREATE INDEX knowledge_deliveries_issue ON knowledge_deliveries (issue_id, user_id);
  CREATE TABLE brain_marks (
    id INTEGER PRIMARY KEY,
    entry_id INTEGER NOT NULL REFERENCES brain_entries(id),
    revision INTEGER NOT NULL,
    issue_id INTEGER REFERENCES issues(id),
    user_id INTEGER NOT NULL REFERENCES users(id),
    run_id INTEGER REFERENCES runs(id),
    mark TEXT NOT NULL CHECK (mark IN ('helped','wrong')),
    reason TEXT NOT NULL DEFAULT '',
    counts INTEGER NOT NULL DEFAULT 0,
    marked_at TEXT NOT NULL,
    cleared_at TEXT
  );
  CREATE INDEX brain_marks_entry ON brain_marks (entry_id, mark);
  `,
];

export function openDb(path: string): DB {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
  migrate(db);
  return db;
}

/** Bring the schema up to date (or up to migration `to`, for tests that start from an older database). */
export function migrate(db: DB, to = MIGRATIONS.length) {
  const row = db.prepare('PRAGMA user_version').get() as { user_version: number };
  for (let v = row.user_version; v < to; v++) {
    tx(db, () => {
      db.exec(MIGRATIONS[v]!);
      db.exec(`PRAGMA user_version = ${v + 1}`);
    });
  }
}

let depth = 0;
let onCommit: (() => void)[] = [];
/** Run fn in one transaction; nested calls join the outer one. Callbacks queued with afterCommit run once it commits. */
export function tx<T>(db: DB, fn: () => T): T {
  if (depth > 0) return fn();
  db.exec('BEGIN IMMEDIATE');
  depth++;
  let out: T;
  try {
    out = fn();
    db.exec('COMMIT');
  } catch (e) {
    onCommit = [];
    db.exec('ROLLBACK');
    throw e;
  } finally {
    depth--;
  }
  const run = onCommit;
  onCommit = [];
  for (const f of run) f();
  return out;
}

/**
 * Run fn once the current transaction commits, or now when there is none; dropped if it rolls back. For side effects
 * other readers must not see before the data is there, such as live chat events.
 */
export function afterCommit(fn: () => void) {
  if (depth > 0) onCommit.push(fn);
  else fn();
}
