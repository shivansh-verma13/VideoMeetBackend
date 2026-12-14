import { DatabaseSync } from "node:sqlite";
import { randomUUID } from "node:crypto";
import { closeSync, openSync } from "node:fs";

export function openAuthStore(path = ":memory:") {
  if (path !== ":memory:") {
    try { closeSync(openSync(path, "ax", 0o600)); }
    catch (error) { if (error.code !== "EEXIST") throw error; }
  }
  const db = new DatabaseSync(path);
  db.exec(`
    PRAGMA busy_timeout=5000;
    PRAGMA journal_mode=WAL;
    PRAGMA foreign_keys=ON;
    CREATE TABLE IF NOT EXISTS accounts (key TEXT PRIMARY KEY, username TEXT NOT NULL,
      id TEXT NOT NULL UNIQUE, salt BLOB NOT NULL, expected BLOB NOT NULL);
    CREATE TABLE IF NOT EXISTS sessions (key TEXT PRIMARY KEY, id TEXT NOT NULL,
      username TEXT NOT NULL, expires INTEGER NOT NULL);
    CREATE INDEX IF NOT EXISTS session_expires ON sessions(expires);
    CREATE TABLE IF NOT EXISTS attempts (key TEXT PRIMARY KEY, until INTEGER NOT NULL, count INTEGER NOT NULL);
    CREATE INDEX IF NOT EXISTS attempt_expires ON attempts(until);
  `);
  const account = db.prepare("SELECT id, username, salt, expected FROM accounts WHERE key = ?");
  const add = db.prepare("INSERT INTO accounts VALUES (?,?,?,?,?) ON CONFLICT(key) DO NOTHING");
  const useBudget = db.prepare(`
    INSERT INTO attempts SELECT ?, ?, 1
    WHERE EXISTS(SELECT 1 FROM attempts WHERE key=?) OR (SELECT COUNT(*) FROM attempts) < 10000
    ON CONFLICT(key) DO UPDATE SET count=count+1 WHERE count < ? RETURNING count`);
  const readSession = db.prepare("SELECT id,username FROM sessions WHERE key=? AND expires>?");
  const revoke = db.prepare("DELETE FROM sessions WHERE key=?");
  const purgeSessions = db.prepare("DELETE FROM sessions WHERE expires<=?");
  const purgeAttempts = db.prepare("DELETE FROM attempts WHERE until<=?");
  const saveSession = db.prepare("INSERT INTO sessions SELECT ?,?,?,? WHERE (SELECT COUNT(*) FROM sessions) < 1000");
  return {
    account(key) {
      const value = account.get(key);
      return value ? { user: { id:value.id, username:value.username }, salt:value.salt, expected:value.expected } : null;
    },
    signup(key, username, salt, expected) {
      const id = randomUUID();
      return add.run(key,username,id,salt,expected).changes ? { id, username } : null;
    },
    attempt(key, now, window, limit) {
      purgeAttempts.run(now);
      return Boolean(useBudget.get(key, now + window, key, limit));
    },
    session(key, now) {
      const user = readSession.get(key,now);
      return user ? { id:user.id, username:user.username } : null;
    },
    addSession(key, user, expires, now) {
      purgeSessions.run(now);
      return Boolean(saveSession.run(key,user.id,user.username,expires).changes);
    },
    revoke(key) { revoke.run(key); },
    close() { db.close(); },
  };
}
