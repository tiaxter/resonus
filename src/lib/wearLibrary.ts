/**
 * The library as the Wear OS companion browses it in "Telefono" mode. The
 * watch asks here instead of the server, which it may have no way to reach
 * when it is out with the phone; the phone answers with whatever it has, the
 * server's library or, offline, the downloads.
 *
 * The question is a Subsonic endpoint with its parameters and the answer has
 * the shape the server's would have, so the watch reads both the same way.
 * Only the fields it draws go over: Bluetooth is slow.
 */
import { coverArtUrl as serverCoverArtUrl } from '@/api/backend';
import * as data from '@/api/data';
import type { Album, AlbumListType, Artist, Playlist, Song } from '@/api/subsonic';
import { cachedPath } from '@/components/Cover';
import { useAuthStore } from '@/store/auth';

export type WearParams = Record<string, string | undefined>;

const album = (a: Album) => ({
  id: a.id,
  name: a.name,
  artist: a.artist,
  coverArt: a.coverArt,
  songCount: a.songCount,
});

const artist = (a: Artist) => ({
  id: a.id,
  name: a.name,
  coverArt: a.coverArt,
  albumCount: a.albumCount,
});

const playlist = (p: Playlist) => ({
  id: p.id,
  name: p.name,
  coverArt: p.coverArt,
  songCount: p.songCount,
});

const song = (s: Song) => ({
  id: s.id,
  title: s.title,
  artist: s.artist,
  albumId: s.albumId,
  artistId: s.artistId,
  coverArt: s.coverArt,
  unavailable: s.unavailable || undefined,
});

async function body(endpoint: string, params: WearParams): Promise<object> {
  const id = params.id ?? '';
  switch (endpoint) {
    case 'getAlbumList2': {
      const list = await data.getAlbumList(
        params.type as AlbumListType,
        Number(params.size ?? 20),
        Number(params.offset ?? 0),
      );
      return { albumList2: { album: list.map(album) } };
    }
    case 'getAlbum': {
      const found = await data.getAlbum(id);
      return { album: { ...album(found.album), song: found.songs.map(song) } };
    }
    case 'getArtists':
      return { artists: { index: [{ artist: (await data.getArtists()).map(artist) }] } };
    case 'getArtist': {
      const found = await data.getArtist(id);
      return { artist: { ...artist(found.artist), album: found.albums.map(album) } };
    }
    case 'getPlaylists':
      return { playlists: { playlist: (await data.getPlaylists()).map(playlist) } };
    case 'getPlaylist': {
      const found = await data.getPlaylist(id);
      return { playlist: { ...playlist(found.playlist), entry: found.songs.map(song) } };
    }
    case 'getStarred2':
      return { starred2: { song: (await data.getStarred()).songs.map(song) } };
    case 'search3': {
      const found = await data.search(params.query ?? '');
      return {
        searchResult3: {
          artist: found.artists.slice(0, Number(params.artistCount ?? 20)).map(artist),
          album: found.albums.slice(0, Number(params.albumCount ?? 20)).map(album),
          song: found.songs.slice(0, Number(params.songCount ?? 20)).map(song),
        },
      };
    }
    default:
      throw new Error(`not for the watch: ${endpoint}`);
  }
}

/** The answer to one question, as JSON. What goes wrong is an answer too. */
export async function answerWear(endpoint: string, params: WearParams): Promise<string> {
  let response: object;
  try {
    response = { status: 'ok', ...(await body(endpoint, params)) };
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    response = { status: 'failed', error: { code: 0, message } };
  }
  return JSON.stringify({ 'subsonic-response': response });
}

/**
 * Where this phone can read a cover from: its own file, the image cache, or
 * the server. Null when it has nowhere to get it.
 */
export async function wearCoverUri(id: string): Promise<string | null> {
  const uri = data.coverArtUrl(id, data.COVER.card);
  if (uri && !uri.startsWith(data.CACHED_COVER)) return uri;
  const { auth } = useAuthStore.getState();
  const address =
    uri?.slice(data.CACHED_COVER.length) ??
    (auth ? serverCoverArtUrl(auth, id, data.COVER.card) : undefined);
  return (address && (await cachedPath(address))) || null;
}
