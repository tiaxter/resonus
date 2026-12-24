/**
 * The Wear OS companion (native module `WearSync`): the watch app takes its
 * look and its server from here, so it never has to be set up on the wrist.
 *
 * Two things are handed over, each whenever it changes:
 *
 *  - the theme, as the dark appearance paints it: the accent (the wallpaper's
 *    when `systemAccent` is on), the corner ladder and the text size. The
 *    watch is always on true black, so the background tint and the light
 *    accent stay here. The language goes with it, so the watch speaks the
 *    one picked here and not its own.
 *  - the active server profile, with the token and salt the app already
 *    keeps. The password only goes along for the profiles that cannot work
 *    without it (cleartext auth). A Jellyfin one has its session token, user
 *    and device instead: the watch signs in as this phone does.
 *
 * On iOS, or on a build without the module, all of it does nothing.
 */
import { requireOptionalNativeModule } from 'expo-modules-core';

import { getSystemAccent } from '@/lib/materialYou';
import { useAuthStore } from '@/store/auth';
import { TEXT_SCALE, useSettings } from '@/store/settings';

interface WearTheme {
  accent: string;
  borderStyle: string;
  textScale: number;
  /** A tag of `LANGUAGES`, such as `pt-BR`. */
  language: string;
}

interface WearServer {
  serverUrl: string;
  /** The ones the watch may switch between by itself, the active one included. */
  urls: string[];
  username: string;
  token: string;
  salt: string;
  apiKey?: string;
  password?: string;
  name?: string;
  /** jellyfin | navidrome | opensubsonic | ampache */
  serverType?: string;
  jfToken?: string;
  jfUserId?: string;
  jfDeviceId?: string;
}

const native = requireOptionalNativeModule<{
  pushTheme: (theme: WearTheme) => void;
  pushServer: (server: WearServer) => void;
  clearServer: () => void;
}>('WearSync');

function currentTheme(): WearTheme {
  const s = useSettings.getState();
  const system = s.systemAccent ? getSystemAccent() : null;
  return {
    accent: system?.dark ?? s.accentColor,
    borderStyle: s.borderStyle,
    textScale: TEXT_SCALE[s.textSize] ?? 1,
    language: s.language,
  };
}

function currentServer(): WearServer | null {
  // Offline mode keeps the account, and so must the watch: taken away, it would
  // go back to its setup screen just when it is out and about with the phone,
  // unable even to control it. Only the local profile has no server at all.
  const { auth } = useAuthStore.getState();
  if (!auth) return null;
  return {
    serverUrl: auth.serverUrl,
    // With automatic switching off, the address is the user's choice there too.
    urls: (auth.autoUrl && auth.urls) || [auth.serverUrl],
    username: auth.username,
    token: auth.token,
    salt: auth.salt,
    apiKey: auth.apiKey || undefined,
    password: auth.password,
    serverType: auth.serverType,
    jfToken: auth.jfToken,
    jfUserId: auth.jfUserId,
    jfDeviceId: auth.jfDeviceId,
  };
}

/** A stable string for "did anything the watch cares about change". */
const keyOf = (value: unknown) => JSON.stringify(value);

let started = false;

/** Once, at startup: pushes both now and again on every change. */
export function initWearSync(): void {
  if (!native || started) return;
  started = true;

  let lastTheme = '';
  const syncTheme = () => {
    // Until they are read these are the factory values, and the watch would
    // change language, and back, for nothing.
    if (!useSettings.getState().hydrated) return;
    const theme = currentTheme();
    const key = keyOf(theme);
    if (key === lastTheme) return;
    lastTheme = key;
    try {
      native.pushTheme(theme);
    } catch {
      // No Play services, no watch: nothing to tell.
    }
  };

  let lastServer = '';
  const syncServer = () => {
    const server = currentServer();
    const key = keyOf(server);
    if (key === lastServer) return;
    lastServer = key;
    try {
      if (server) native.pushServer(server);
      else native.clearServer();
    } catch {
      // As above.
    }
  };

  syncTheme();
  syncServer();
  useSettings.subscribe(syncTheme);
  useAuthStore.subscribe(syncServer);
}
