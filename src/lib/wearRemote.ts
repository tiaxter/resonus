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

import * as data from '@/api/data';
import { queryClient } from '@/lib/query';
import { artworkUrlFor, usePlayerStore } from '@/store/player';

type WearCommand =
  | { action: 'hello' | 'bye' | 'toggle' | 'next' | 'previous' | 'stop' }
  | { action: 'playAlbum'; albumId: string; songId?: string };

const native = requireOptionalNativeModule<{
  sendNow?: (nodeId: string, json: string) => void;
  addListener: (
    event: 'command',
    listener: (e: { nodeId: string; json: string }) => void,
  ) => { remove: () => void };
}>('WearSync');

/** Longer than a few of the watch's hellos, so losing one is not a goodbye. */
const LOOKING_MS = 60_000;
/** How far the watch's own clock can be off the playhead before it is told. */
const SEEK_JUMP_MS = 3000;

/** The watch that is looking, and until when it is taken to be. */
let watch: { nodeId: string; until: number } | null = null;
let lastKey = '';
let sent = { positionMs: 0, at: 0, playing: false };

function push(force: boolean): void {
  if (!native?.sendNow || !watch) return;
  if (Date.now() > watch.until) {
    watch = null;
    return;
  }
  const st = usePlayerStore.getState();
  const song = st.queue[st.index];
  // A station says what is on, like the notification does.
  const live = song?.url ? st.streamInfo : null;
  const artwork = song ? artworkUrlFor(song) : undefined;
  const track = {
    active: !!song,
    title: live?.title ?? song?.title ?? '',
    artist: live?.artist ?? song?.artist ?? '',
    // A cover on the phone's own disk is no address for the watch.
    artworkUrl: artwork?.startsWith('http') ? artwork : undefined,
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
    native.sendNow(watch.nodeId, JSON.stringify({ ...track, positionMs }));
    lastKey = key;
    sent = { positionMs, at: Date.now(), playing: track.playing && !track.buffering };
  } catch {
    // The watch went out of reach: its next hello gets the state again.
  }
}

async function playAlbum(albumId: string, songId?: string): Promise<void> {
  // The album screen's own query, so an album already open is not asked twice.
  const { album, songs } = await queryClient.fetchQuery({
    queryKey: ['album', albumId],
    queryFn: () => data.getAlbum(albumId),
  });
  if (songs.length === 0) return;
  const index = Math.max(0, songs.findIndex((s) => s.id === songId));
  await usePlayerStore.getState().playQueue(songs, index, album.name, `/album/${albumId}`);
}

function run(command: WearCommand): void {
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
    case 'playAlbum':
      // What failed shows on the watch as nothing having changed.
      playAlbum(command.albumId, command.songId).catch(() => {});
      break;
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
    watch = { nodeId, until: Date.now() + LOOKING_MS };
    run(command);
    // Always an answer, changed or not: it is how the watch knows we are here.
    push(true);
  });
  usePlayerStore.subscribe(() => push(false));
}
