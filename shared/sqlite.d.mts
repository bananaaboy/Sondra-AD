export type SqlValue = null | number | string | Uint8Array

export interface SqlTableDefinition {
  name: string
  createSql: string
  columns: string[]
}

export interface SqliteAppStateEntry {
  value: unknown
  updatedAt: number
}

/** Tabellen, die Sondra AD nicht gehören (z. B. „Lesen“) – sie werden unverändert durchgereicht. */
export interface SqliteForeignTable {
  name: string
  createSql: string
  rows: SqlValue[][]
}

export interface SqliteMerklisteSnapshot<TItem = Record<string, unknown>> {
  items: TItem[]
  removed: Record<string, number>
  appState?: Record<string, SqliteAppStateEntry>
  otherTables?: SqliteForeignTable[]
}

export const SONDRA_TABLES: Record<string, SqlTableDefinition>
export function isSqliteBytes(input: Uint8Array | string): boolean
export function coerceToSqliteBytes(input: Uint8Array | string): Uint8Array | null
export function sqliteBytesToBase64(bytes: Uint8Array): string
export function base64ToSqliteBytes(b64: string): Uint8Array
export function buildSqliteDatabase(input: { tables: { definition: SqlTableDefinition; rows: SqlValue[][] }[] }): Uint8Array
export function readSqliteDatabase(dbBytes: Uint8Array): { tables: Map<string, { createSql: string; rows: SqlValue[][] }> }
export function serializeSondraSqlite(snapshot: SqliteMerklisteSnapshot<Record<string, unknown>>): Uint8Array
export function deserializeSondraSqlite(input: Uint8Array | string): SqliteMerklisteSnapshot<Record<string, unknown>>
