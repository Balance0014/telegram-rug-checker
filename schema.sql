-- telegram-rug-checker · D1 schema. Safe to run again: every statement is IF NOT EXISTS.
-- npx wrangler d1 execute rug-checker --remote --file schema.sql

-- One row per (chat, token) being watched.
CREATE TABLE IF NOT EXISTS watchlist (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  chat_id    TEXT NOT NULL,
  addr       TEXT NOT NULL,            -- token address; EVM lowercased, Solana as-is
  chain      TEXT,                     -- DexScreener chain id, used to batch lookups by chain
  symbol     TEXT,
  base_liq   REAL DEFAULT 0,           -- liquidity when the watch started
  base_price REAL DEFAULT 0,           -- price when the watch started
  peak_liq   REAL DEFAULT 0,           -- highest liquidity seen since
  miss       INTEGER DEFAULT 0,        -- lookups in a row that found no pair
  added_at   INTEGER,
  UNIQUE(chat_id, addr)
);
CREATE INDEX IF NOT EXISTS idx_watch_addr ON watchlist(addr);
CREATE INDEX IF NOT EXISTS idx_watch_chat ON watchlist(chat_id);
-- The watch job looks up expired watches every run; without this it would read the whole table again.
CREATE INDEX IF NOT EXISTS idx_watch_added ON watchlist(added_at);

-- Tokens whose liquidity the watch job saw disappear. Later checks of the same token say so.
CREATE TABLE IF NOT EXISTS rugged (
  addr       TEXT PRIMARY KEY,
  sym        TEXT,
  first_seen INTEGER
);

-- Run lock for the watch job, so a run is skipped while the last one is still going.
-- It expires on its own after 110 seconds, so a run that crashed doesn't block the next ones.
CREATE TABLE IF NOT EXISTS locks (
  name  TEXT PRIMARY KEY,
  until INTEGER NOT NULL
);

-- Where the watch job's rotating window starts, once more than 240 tokens are watched.
CREATE TABLE IF NOT EXISTS cursor (
  name TEXT PRIMARY KEY,
  pos  INTEGER NOT NULL
);
