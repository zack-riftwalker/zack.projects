/** The mirror's settings, kept in Monshi's app_state (loaded with every request's settings batch: no extra reads). */
import type { MonshiApp } from '../../apps';
import type { UsernameMap } from './transform';

export const K_TG = 'mirror_tg';
export const K_EITAA = 'mirror_eitaa';
export const K_ENABLED = 'mirror_enabled';
export const K_MAP = 'mirror_map';
export const K_FLOOD = 'mirror_flood_until';

export interface TgChannel { id: number; title?: string; username?: string }
export interface EitaaChannel { id: string; access_hash: string; title?: string; username?: string }

export interface MirrorConfig {
  tg: TgChannel | null;
  eitaa: EitaaChannel | null;
  /** the owner's switch (on unless /mirror_off) */
  on: boolean;
  /** on and both channels set */
  active: boolean;
  map: UsernameMap;
}

const parse = <T>(raw: string | null): T | null => {
  if (!raw) return null;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
};

export async function loadMirrorConfig(app: MonshiApp): Promise<MirrorConfig> {
  const tg = parse<TgChannel>(await app.ctx.getState(K_TG));
  const eitaa = parse<EitaaChannel>(await app.ctx.getState(K_EITAA));
  const on = (await app.ctx.getState(K_ENABLED)) !== '0';
  const map = parse<UsernameMap>(await app.ctx.getState(K_MAP)) ?? {};
  return { tg, eitaa, on, active: on && !!tg && !!eitaa, map };
}

export const eitaaPeer = (c: EitaaChannel) => ({ _: 'inputPeerChannel', channel_id: c.id, access_hash: c.access_hash });
export const eitaaInputChannel = (c: EitaaChannel) => ({ _: 'inputChannel', channel_id: c.id, access_hash: c.access_hash });
