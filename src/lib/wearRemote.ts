/**
 * The Wear OS companion as a remote control (native module `WearSync`): it
 * presses, the player's store does, and the watch is told what is playing.
 *
 * The watch says `hello` every few seconds while its player is on screen, and
 * `bye` when it goes. Only in between is anything sent, so a phone with no
 * watch, or with one that is not looking, does no work for it. A `bye` can get
 * lost with the connection: the hellos running out says the same.
 *
 * The paths and the JSON are the contract with the watch app (`SyncProtocol.kt`
 * and `PhonePlayer.kt` there): change both together.
 */
import { requireOptionalNativeModule } from 'expo-modules-core';

import { coverArtUrl as serverCoverArtUrl } from '@/api/backend';
import * as data from '@/api/data';
import type { Song } from '@/api/subsonic';
import { tg } from '@/i18n';
import { queryClient } from '@/lib/query';
import { answerWear, wearCoverUri, type WearParams } from '@/lib/wearLibrary';
import { favoriteState, onFavoritesChange, toggleFavorite } from '@/lib/remoteFavorite';
import { useAuthStore } from '@/store/auth';
import { isJukeboxActive } from '@/store/jukebox';
import { artworkUrlFor, SOURCE_FAVORITES, usePlayerStore } from '@/store/player';
import { isUpnpConnected } from '@/store/upnp';

/** Where in the list to start, and whether to deal it first (its Shuffle button). */
interface Start {
  songId?: string;
  index?: number;
  shuffled?: boolean;
}

type WearCommand =
  /** `cover`: the key of the one the watch holds. */
  | { action: 'hello'; cover?: string }
  | { action: 'bye' | 'toggle' | 'next' | 'previous' | 'stop' }
  | { action: 'favorite' | 'shuffle' | 'repeat' | 'radio' | 'queue' }
  | ({ action: 'playAlbum'; albumId: string } & Start)
  | ({ action: 'playPlaylist'; playlistId: string } & Start)
  | ({ action: 'playStarred' } & Start)
  | { action: 'playSong'; songId: string; albumId: string }
  | { action: 'jump'; index: number; songId: string }
  | { action: 'volume'; level: number }
  /** Minutes from now, 0 to call it off. */
  | { action: 'sleep'; minutes: number }
  | { action: 'sleepAtSongEnd' }
  /** A look into the library, see `wearLibrary`. */
  | { action: 'ask'; ask: number; endpoint: string; params?: WearParams };

/** What goes along with the state, once, when it was asked for. */
interface Extra {
  queue?: { index: number; id: string; title: string; artist: string }[];
  /** The command that could not be done, for the watch to say so. */
  failed?: string;
}

const native = requireOptionalNativeModule<{
  sendNow?: (nodeId: string, json: string) => void;
  /** Shrinks the picture at `uri` (a file or an address) and sends it. */
  sendCover?: (nodeId: string, key: string, uri: string) => Promise<void>;
  /** The answers to `ask`, by its number. A null cover says there is none. */
  sendAnswer?: (nodeId: string, ask: number, json: string) => Promise<void>;
  sendCoverAnswer?: (nodeId: string, ask: number, uri: string | null, px: number) => Promise<void>;
  /** The phone's media volume, 0 to 1. */
  getVolume?: () => number;
  setVolume?: (level: number) => void;
  addListener: (
    event: 'command',
    listener: (e: { nodeId: string; json: string }) => void,
  ) => { remove: () => void };
}>('WearSync');

/** Longer than a few of the watch's hellos, so losing one is not a goodbye. */
const LOOKING_MS = 60_000;
/** How far the watch's own clock can be off the playhead before it is told. */
const SEEK_JUMP_MS = 3000;
/** How much of what comes next the watch gets: a message has a size limit. */
const QUEUE_ITEMS = 50;

/** The watch that is looking, and until when it is taken to be. */
let watch: { nodeId: string; until: number } | null = null;
let lastKey = '';
/** The cover the watch was last sent, so each goes over once. */
let sentCover = '';
let sent = { positionMs: 0, at: 0, playing: false };

/** Music playing somewhere else has a volume of its own, not the phone's. */
const castsAway = () => isUpnpConnected() || isJukeboxActive();

/** The cover's id: what the watch keeps the picture under. */
const coverKey = (song: Song) => song.coverArt ?? (song.url ? undefined : song.albumId);

/**
 * Where the watch can fetch the cover by itself, if the picture does not get
 * there. A downloaded song's is a file on this phone, which is no address for
 * anybody else: it gets the server's instead.
 */
function watchArtwork(song: Song): string | undefined {
  const own = artworkUrlFor(song);
  if (own?.startsWith('http')) return own;
  const { auth } = useAuthStore.getState();
  const id = coverKey(song);
  if (!auth || !id) return undefined;
  const url = serverCoverArtUrl(auth, id, data.COVER.card);
  return url?.startsWith('http') ? url : undefined;
}

/**
 * The picture itself, from the phone: the watch shows it with no server in
 * reach. Not finding it is no failure, there is still the address.
 */
async function sendCover(nodeId: string, song: Song | undefined): Promise<void> {
  const key = song && coverKey(song);
  if (!key || key === sentCover || !native?.sendCover) return;
  sentCover = key;
  try {
    const own = await wearCoverUri(key);
    // Offline, the album's may be here when the song's own is not.
    const uri = own ?? (song.albumId ? await wearCoverUri(song.albumId) : null);
    if (uri) await native.sendCover(nodeId, key, uri);
  } catch {
    // Tried again with the next word to the watch, unless the song is another.
    if (sentCover === key) sentCover = '';
  }
}

/** Covers in the watch's lists are small; anything else asked for is not. */
const LIST_COVER_PX = 160;

async function answer(nodeId: string, ask: number, endpoint: string, params: WearParams): Promise<void> {
  if (endpoint !== 'getCoverArt') {
    await native?.sendAnswer?.(nodeId, ask, await answerWear(endpoint, params));
    return;
  }
  const uri = params.id ? await wearCoverUri(params.id) : null;
  await native?.sendCoverAnswer?.(nodeId, ask, uri, Number(params.size) || LIST_COVER_PX);
}

function push(force: boolean, extra?: Extra): void {
  if (!native?.sendNow || !watch) return;
  if (Date.now() > watch.until) {
    watch = null;
    return;
  }
  const st = usePlayerStore.getState();
  const song = st.queue[st.index];
  // A station says what is on, like the notification does.
  const live = song?.url ? st.streamInfo : null;
  const track = {
    active: !!song,
    songId: song?.url ? undefined : song?.id,
    albumId: song?.url ? undefined : song?.albumId,
    artistId: song?.url ? undefined : song?.artistId,
    favorite: favoriteState(song) ?? undefined,
    shuffle: st.shuffle,
    repeat: st.repeat,
    volume: castsAway() ? st.volume : native.getVolume?.(),
    sleepEndsAt: st.sleepEndsAt ?? undefined,
    sleepAtSongEnd: st.sleepAtSongEnd || st.sleepSongsLeft > 0,
    title: live?.title ?? song?.title ?? '',
    artist: live?.artist ?? song?.artist ?? '',
    artworkUrl: song ? watchArtwork(song) : undefined,
    coverKey: song ? coverKey(song) : undefined,
    playing: st.isPlaying,
    buffering: st.isBuffering,
    durationMs: Math.round((st.durationSec || song?.duration || 0) * 1000),
  };
  const positionMs = Math.round(st.positionSec * 1000);
  const key = JSON.stringify(track);
  // The watch walks the position on by itself: only a seek is news.
  const walked = sent.positionMs + (sent.playing ? Date.now() - sent.at : 0);
  if (!force && key === lastKey && Math.abs(positionMs - walked) < SEEK_JUMP_MS) return;
  try {
    native.sendNow(watch.nodeId, JSON.stringify({ ...track, ...extra, positionMs }));
    lastKey = key;
    void sendCover(watch.nodeId, song);
    sent = { positionMs, at: Date.now(), playing: track.playing && !track.buffering };
  } catch {
    // The watch went out of reach: its next hello gets the state again.
  }
}

/** The queue from the current song on, which is what the watch lists. */
function upcoming(): NonNullable<Extra['queue']> {
  const { queue, index } = usePlayerStore.getState();
  const from = Math.max(0, index);
  return queue.slice(from, from + QUEUE_ITEMS).map((song, i) => ({
    index: from + i,
    id: song.id,
    title: song.title,
    artist: song.artist ?? '',
  }));
}

async function play(songs: Song[], start: Start, source?: string, href?: string): Promise<void> {
  if (songs.length === 0) throw new Error('nothing to play');
  // A playlist can hold a song twice: the position says which, if it still is.
  const { index = -1, songId, shuffled } = start;
  const at =
    songs[index] && songs[index].id === songId
      ? index
      : Math.max(0, songs.findIndex((s) => s.id === songId));
  await usePlayerStore.getState().playQueue(songs, at, source, href, { shuffled });
}

// The queries below are the ones of the screens in the app, so a list already
// open there is not asked for twice.

const fetchAlbum = (id: string) =>
  queryClient.fetchQuery({ queryKey: ['album', id], queryFn: () => data.getAlbum(id) });

async function playAlbum(albumId: string, start: Start): Promise<void> {
  const { album, songs } = await fetchAlbum(albumId);
  await play(songs, start, album.name, `/album/${albumId}`);
}

async function playPlaylist(id: string, start: Start): Promise<void> {
  const { playlist, songs } = await queryClient.fetchQuery({
    queryKey: ['playlist', id],
    queryFn: () => data.getPlaylist(id),
  });
  await play(songs, start, playlist.name, `/playlist/${id}`);
}

const fetchStarred = () =>
  queryClient.fetchQuery({ queryKey: ['starred'], queryFn: () => data.getStarred() });

async function playStarred(start: Start): Promise<void> {
  await play((await fetchStarred()).songs, start, SOURCE_FAVORITES, '/favorites');
}

/** On its own: what follows is up to the autoplay setting, as in the app. */
async function playSong(id: string, albumId: string): Promise<void> {
  await play((await fetchAlbum(albumId)).songs.filter((s) => s.id === id), {});
}

async function startRadio(): Promise<void> {
  const { queue, index, startRadio: start } = usePlayerStore.getState();
  const song = queue[index];
  if (!song || song.url) return;
  // Null is a seed that did not load, which the player has already reported.
  if ((await start(song, tg('Mix of “{name}”', { name: song.title }))) === false) {
    throw new Error('nothing similar');
  }
}

function run(command: WearCommand): void | Promise<void> {
  const player = usePlayerStore.getState();
  switch (command.action) {
    case 'toggle':
      player.toggle();
      break;
    case 'next':
      player.next();
      break;
    case 'previous':
      player.previous();
      break;
    case 'stop':
      void player.stopAndClear();
      break;
    case 'favorite':
      return toggleFavorite(player.queue[player.index]);
    case 'shuffle':
      player.toggleShuffle();
      break;
    case 'repeat':
      player.cycleRepeat();
      break;
    case 'jump':
      // The queue may have moved on since the watch drew it.
      if (player.queue[command.index]?.id === command.songId) player.jumpTo(command.index);
      break;
    case 'volume':
      if (castsAway()) player.setVolume(command.level);
      else native?.setVolume?.(command.level);
      break;
    case 'sleep':
      if (command.minutes > 0) player.setSleepTimer(command.minutes);
      else player.cancelSleepTimer();
      break;
    case 'sleepAtSongEnd':
      player.setSleepAtSongEnd();
      break;
    case 'radio':
      return startRadio();
    case 'playAlbum':
      return playAlbum(command.albumId, command);
    case 'playPlaylist':
      return playPlaylist(command.playlistId, command);
    case 'playStarred':
      return playStarred(command);
    case 'playSong':
      return playSong(command.songId, command.albumId);
  }
}

let started = false;

/** Once, at startup. On iOS, or on a build without the module, does nothing. */
export function initWearRemote(): void {
  if (!native?.sendNow || started) return;
  started = true;

  native.addListener('command', ({ nodeId, json }) => {
    let command: WearCommand;
    try {
      command = JSON.parse(json) as WearCommand;
    } catch {
      return;
    }
    if (command.action === 'bye') {
      if (watch?.nodeId === nodeId) watch = null;
      return;
    }
    if (command.action === 'ask') {
      // A watch out of reach gets no answer, and asks again when it is back.
      answer(nodeId, command.ask, command.endpoint, command.params ?? {}).catch(() => {});
      return;
    }
    // A watch that has just started looking draws the heart: have it known.
    // What it holds is its word, not ours: a picture can get lost on the way.
    if (command.action === 'hello' && command.cover !== sentCover) sentCover = '';
    if (!watch && !queryClient.getQueryData(['starred'])) fetchStarred().catch(() => {});
    watch = { nodeId, until: Date.now() + LOOKING_MS };
    run(command)?.catch(() => push(true, { failed: command.action }));
    // Always an answer, changed or not: it is how the watch knows we are here.
    push(true, command.action === 'queue' ? { queue: upcoming() } : undefined);
  });
  usePlayerStore.subscribe(() => push(false));
  onFavoritesChange(() => push(false));
}
