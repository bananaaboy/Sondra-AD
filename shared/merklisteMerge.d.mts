import type { Airing } from './calendarRules.mjs'
import type { SqliteAppStateEntry, SqliteForeignTable } from './sqlite.mjs'

export type { Airing }

export type SavedLinkStatus = 'watching' | 'ongoing' | 'hiatus' | 'upcoming' | 'later' | 'paused' | 'done' | 'dropped'
export type AniworldLanguagePref = 'auto' | 'ger_sub' | 'ger_dub' | 'eng_sub'
export type AudioOutputFormat = 'original' | 'mp3' | 'wav' | 'm4a' | 'flac' | 'opus'
export type VideoFilePref = 'untouched' | 'best' | '1080p' | '720p' | '480p' | '360p'
export type AudioFilePref = 'untouched' | 'high' | 'medium' | 'low' | 'lossless'

export interface MerkSeason {
  number: number
  episodes: number | null
  watched: number[]
  title?: string
  cover?: string
}

export interface WatchHistoryEntry {
  id: string
  season: number
  episode: number
  at: number
}

export interface OnlineAvailableInfo {
  maxSeason: number
  maxEpisode: number
  checkedAt: number
  hasNew?: boolean
}

export interface ArchiveMark {
  state: 'in' | 'out'
  at: number
}

export interface SavedLinkItem {
  id: string
  url: string
  title: string
  language: AniworldLanguagePref
  season: number
  episode: number | null
  mode: 'video' | 'audio'
  audioFormat: AudioOutputFormat
  videoPref: VideoFilePref
  audioPref: AudioFilePref
  autoTranscribe: boolean
  updatedAt: number
  status?: SavedLinkStatus
  /** Status einer neueren Sondra-App, den dieser Stand nicht kennt. */
  unknownStatus?: string
  lastOpenedAt?: number
  seasons?: MerkSeason[]
  cover?: string
  notes?: string
  rating?: number
  tags?: string[]
  history?: WatchHistoryEntry[]
  onlineAvailable?: OnlineAvailableInfo
  airing?: Airing
  archive?: ArchiveMark
  /** Angaben einer neueren Sondra-App, die dieser Stand nicht kennt – werden nur durchgereicht. */
  extra?: Record<string, unknown>
}

export const STATUSES: SavedLinkStatus[]
export const LOCAL_PICTURE: string
export const LOCKED_NAME: string

export type SharedAppState = Record<string, SqliteAppStateEntry>

export interface EpisodeHint {
  series: string
  season: number
  episode: number
}

export function seasonFolderName(season: number): string
export function seriesFolderName(title: string): string
export function localSeriesFolderName(title: string): string
export function folderMatchKey(name: string): string
export function seasonNumberFromFolderName(name: string): number | null
export function seasonPath(title: string, season: number): string[]
export function archiveSeasonPath(title: string, season: number): string[]
export function hintProperties(hint: EpisodeHint): Record<string, string>
export function hintOf(properties: Record<string, string> | undefined): EpisodeHint | null
export function aniworldSeriesPath(rawUrl: string): { origin: string; base: string; slug: string; legacy: boolean } | null
export function normalizeAiring(raw: unknown): Airing | undefined
export function normalizeArchiveMark(raw: unknown): ArchiveMark | undefined
export function canonicalSeriesKey(rawUrl: string): string
export function urlsMatchSeries(a: string, b: string): boolean
export function upgradeStoredSeriesUrl(storedUrl: string, liveCanonicalUrl: string): string
export function isLocked(item: Partial<SavedLinkItem> | null | undefined): boolean
export function maskLocked(text: string, items: Partial<SavedLinkItem>[]): string
export function isArchivedInSondra(item: Partial<SavedLinkItem> | null | undefined): boolean
export function parseLinkEpisodeInfo(rawUrl: string): { season: number; episode: number }
export function deriveLinkTitle(rawUrl: string): string
export function buildAniworldEpisodeUrl(rawUrl: string, season: number, episode: number): string | null
export function normalizeMerkItem(raw: Partial<SavedLinkItem>): SavedLinkItem
export function mergeShared(
  current: SavedLinkItem[],
  currentRemoved: Record<string, number>,
  remote: { items: SavedLinkItem[]; removed: Record<string, number> },
  options?: { fillOlder?: boolean },
): { items: SavedLinkItem[]; removed: Record<string, number>; added: number; updated: number }
export function mergeAppState(local?: SharedAppState, remote?: SharedAppState): SharedAppState
export function sharedKey(list: SavedLinkItem[], removed: Record<string, number>): string
export function sharedSqliteBytes(
  list: SavedLinkItem[],
  removed: Record<string, number>,
  appState?: SharedAppState,
  otherTables?: SqliteForeignTable[],
): Uint8Array
export function readSharedMerkliste(input: string | Uint8Array): {
  items: SavedLinkItem[]
  removed: Record<string, number>
  appState: SharedAppState
  otherTables: SqliteForeignTable[]
  key: string
} | null
export function mergeOnlineSeasons(
  item: Partial<SavedLinkItem>,
  online: { number: number; episodes: number | null }[] | undefined,
): { seasons: MerkSeason[]; changed: boolean }
export function isEpisodeWatched(item: SavedLinkItem, seasonNum: number, episodeNum: number): boolean
export function lastActivityAt(item: SavedLinkItem): number
