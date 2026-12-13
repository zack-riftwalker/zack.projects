import { describe, expect, it } from 'vitest';
import { makeTestEnv, OWNER, type TestEnv } from '../helpers/env';
import { callbackUpdate, textUpdate } from '../helpers/updates';
import { one, q } from '../helpers/seed';
import { decodeCall, eUser, fakeEitaa, state } from '../helpers/fakeEitaa';
import { createApps } from '../../src/apps';
import { processMirror, ALBUM_WAIT_MS, FINISH_UNITS } from '../../src/monshi/mirror/worker';
import {
  applyUsernameMap, extractPost, inputFile, mapUrl, mirrorEntities, partCount, partSize, postLink, sentIds, uploadedMedia, cleanUsername,
} from '../../src/monshi/mirror/transform';
import { EitaaPoller } from '../../src/monshi/eitaa/poller';
import { parsePostRef, parsePreviewPage } from '../../src/monshi/mirror/backfill';
import { UPLOAD_ENDPOINTS } from '../../src/monshi/eitaa/client';

const NOTIFY = 6001;
const CH = { id: -1001234567890, type: 'channel', title: 'کانال من', username: 'mychan' };
const OTHER = { id: -1009999999999, type: 'channel', title: 'دیگری' };
const EITAA_CH = { id: '4242', access_hash: '77' };
let uid = 90_000;
let mid = 10;

const post = (msg: any, chat: any = CH) => ({ update_id: uid++, channel_post: { message_id: msg.message_id ?? mid++, date: 1700000000, chat, ...msg } });
const edited = (msg: any) => ({ update_id: uid++, edited_channel_post: { date: 1700000000, edit_date: 1700000100 + uid, chat: CH, ...msg } });

type E = ReturnType<typeof fakeEitaa>;

/** Telegram file downloads (by path) + the Eitaa fake. */
function network(e: E, sizes: Record<string, number> = {}, pages: Record<string, string> = {}) {
  const downloads: string[] = [];
  const f = (async (input: any, init?: any) => {
    const url = String(input);
    if (url.startsWith('https://t.me/s/')) {
      const html = pages[url.slice('https://t.me/s/'.length)];
      return html === undefined ? new Response('no', { status: 404 }) : new Response(html);
    }
    if (url.includes('api.telegram.org/file/')) {
      downloads.push(url);
      const path = url.split('/').slice(6).join('/');
      const id = path.replace(/^documents\//, '').replace(/\.pdf$/, '');
      return new Response(new Uint8Array(sizes[id] ?? 1000).fill(7));
    }
    return e.fetch(input, init);
  }) as typeof fetch;
  return { fetch: f, downloads };
}

/** The send's answer: an updateMessageID per random_id of the call being answered. */
const sentReply = (e: E, base = 500) => () => {
  const c = decodeCall(e.calls.at(-1)!);
  const rids: string[] = c.multi_media ? c.multi_media.map((m: any) => m.random_id) : Array.isArray(c.random_id) ? c.random_id : [c.random_id];
  return { _: 'updates', updates: rids.map((r, i) => ({ _: 'updateMessageID', id: base + i, random_id: r })), users: [], chats: [], date: 1, seq: 0 };
};
const OK = { _: 'boolTrue' };
const LATER = () => Math.floor(Date.now() / 1000) + 10_000;
/** messages.getHistory of the Eitaa channel */
const history = (messages: any[]) => ({ _: 'messages.channelMessages', flags: 0, pts: 1, count: messages.length, messages, chats: [], users: [] });
const chMsg = (id: number, o: Record<string, any> = {}) => ({
  _: 'message', flags: (o.media ? 1 << 9 : 0) | (o.grouped_id ? 1 << 17 : 0), id, peer_id: { _: 'peerChannel', channel_id: EITAA_CH.id }, date: LATER(), message: '', ...o,
});
const PHOTO_MEDIA = { _: 'messageMediaPhoto', flags: 0 };
const AFFECTED = { _: 'messages.affectedMessages', pts: 1, pts_count: 1 };
/** media: staged in Saved Messages (ids from selfBase), forwarded to the channel (ids from chanBase), copy deleted */
function staged(e: E, chanBase: number, selfBase = 7000, album = false) {
  e.respond(album ? 'messages.sendMultiMedia' : 'messages.sendMedia', sentReply(e, selfBase));
  e.respond('messages.forwardMessages', sentReply(e, chanBase));
  e.respond('messages.deleteMessages', AFFECTED);
}

async function setup(opts: { sizes?: Record<string, number>; configured?: boolean; pages?: Record<string, string>; channel?: any } = {}) {
  const e = fakeEitaa();
  const net = network(e, opts.sizes, opts.pages);
  const t = makeTestEnv({ store: false, notify: String(NOTIFY), fetch: net.fetch });
  e.respond('auth.sendCode', { _: 'auth.sentCode', flags: 0, type: { _: 'auth.sentCodeTypeApp', length: 5 }, phone_code_hash: 'h1' });
  e.respond('auth.signIn', { _: 'auth.authorization', flags: 0, token: 'TOKEN', user: eUser(69152770, 'پشتیبانی') });
  await t.send('monshi', textUpdate(OWNER, '/eitaa_login 09137780948'));
  e.respond('updates.getState', state(100));
  await t.send('monshi', textUpdate(OWNER, '/eitaa_code 12345'));
  if (opts.configured !== false) {
    setState(t, 'mirror_tg', JSON.stringify(opts.channel ?? { id: CH.id, title: CH.title, username: CH.username }));
    setState(t, 'mirror_eitaa', JSON.stringify(EITAA_CH));
  }
  t.tg.reset();
  e.calls.length = 0;
  return { t, e, net };
}

function setState(t: TestEnv, key: string, value: string) {
  t.monshiDb.sqlite.prepare('INSERT OR REPLACE INTO app_state (key, value, updated_at) VALUES (?, ?, ?)').run(key, value, '2026-01-01');
}

/** One worker invocation at a given (fake) time; returns its budget. */
async function work(t: TestEnv, at = Date.now(), opts: { reserve?: number; sliceMs?: number } = {}) {
  const apps = createApps(t.env, { ...t.deps, now: () => new Date(at) });
  await processMirror(apps.monshi!, opts);
  return apps.budget;
}

const rows = (t: TestEnv) => q(t.monshiDb, 'SELECT * FROM mirror_posts ORDER BY id');
const ownerTexts = (t: TestEnv) => t.tg.texts(OWNER.id);

// ─── pure parts ─────────────────────────────────────────────────────────────

describe('mirror: username mapping keeps UTF-16 entity offsets right', () => {
  const text = '🔥 سلام @tg_support عزیز\nلینک: https://t.me/tg_support و ایمیل a@tg_support.com';
  const sub = (s: string, e: { offset: number; length: number }) => s.slice(e.offset, e.offset + e.length);
  const mentionAt = text.indexOf('@tg_support');
  const ents: any[] = [
    { type: 'bold', offset: 0, length: text.length },
    { type: 'mention', offset: mentionAt, length: 11 },
    { type: 'italic', offset: text.indexOf('عزیز'), length: 4 },
    { type: 'url', offset: text.indexOf('https://'), length: 'https://t.me/tg_support'.length },
    { type: 'text_mention', offset: 0, length: 2, user: { id: 1 } },
    { type: 'text_link', offset: text.indexOf('لینک'), length: 4, url: 'https://t.me/tg_support' },
  ];

  it('replaces @username and t.me links, moves every entity, drops text_mention, maps text_link urls', () => {
    const r = applyUsernameMap(text, ents, { tg_support: 'eitaa_support_team' });
    expect(r.text).toBe('🔥 سلام @eitaa_support_team عزیز\nلینک: https://eitaa.com/eitaa_support_team و ایمیل a@tg_support.com');
    const by = (type: string) => r.entities.find((x) => x.type === type)!;
    expect(by('bold')).toMatchObject({ offset: 0, length: r.text.length });
    expect(sub(r.text, by('mention'))).toBe('@eitaa_support_team');
    expect(sub(r.text, by('italic'))).toBe('عزیز');
    expect(sub(r.text, by('url'))).toBe('https://eitaa.com/eitaa_support_team');
    expect(sub(r.text, by('text_link'))).toBe('لینک');
    expect((by('text_link') as any).url).toBe('https://eitaa.com/eitaa_support_team');
    expect(r.entities.some((x) => x.type === 'text_mention')).toBe(false);
  });

  it('is case-insensitive, leaves unmapped names, e-mails and post links alone; no map = no change', () => {
    expect(applyUsernameMap('@TG_Support @other', [], { tg_support: 'e1' }).text).toBe('@e1 @other');
    expect(applyUsernameMap(text, ents.slice(0, 4), {}).text).toBe(text);
    expect(mapUrl('https://t.me/tg_support/123', { tg_support: 'e' })).toBe('https://t.me/tg_support/123');
    expect(mapUrl('t.me/tg_support', { tg_support: 'e' })).toBe('https://eitaa.com/e');
  });

  it('a shorter replacement shrinks the entity over it and shifts later ones back', () => {
    const r = applyUsernameMap('آ @a_long_name ب', [{ type: 'bold', offset: 2, length: 12 }, { type: 'italic', offset: 15, length: 1 }], { a_long_name: 'xyz' });
    expect(r.text).toBe('آ @xyz ب');
    expect(r.entities).toEqual([{ type: 'bold', offset: 2, length: 4 }, { type: 'italic', offset: 7, length: 1 }]);
  });

  it('cleans usernames given as @x, x or a link', () => {
    expect(cleanUsername('@Abc_1')).toBe('Abc_1');
    expect(cleanUsername('https://eitaa.com/abc')).toBe('abc');
    expect(cleanUsername('a b')).toBeNull();
  });
});

describe('mirror: building Eitaa objects', () => {
  it('Bot API entities → TL (spoiler/custom emoji dropped, expandable quote → quote)', () => {
    const out = mirrorEntities([
      { type: 'bold', offset: 0, length: 2 }, { type: 'spoiler', offset: 0, length: 1 }, { type: 'text_link', offset: 1, length: 1, url: 'https://x.ir' },
      { type: 'expandable_blockquote' as any, offset: 0, length: 3 }, { type: 'email', offset: 0, length: 3 }, { type: 'pre', offset: 0, length: 3, language: 'js' },
    ] as any);
    expect(out.map((x) => x._)).toEqual(['messageEntityBold', 'messageEntityTextUrl', 'messageEntityBlockquote', 'messageEntityEmail', 'messageEntityPre']);
  });

  it('normalizes each kind of post', () => {
    expect(extractPost({ message_id: 1, chat: CH, text: 'hi', entities: [{ type: 'bold', offset: 0, length: 2 }] })).toMatchObject({ type: 'text', text: 'hi', entities: [{ type: 'bold' }] });
    const photo = extractPost({ message_id: 2, chat: CH, caption: 'c', photo: [{ file_id: 's', file_unique_id: 's' }, { file_id: 'L', file_unique_id: 'l', file_size: 9 }] });
    expect(photo).toMatchObject({ type: 'photo', text: 'c', file: { file_id: 'L', file_size: 9 } });
    expect(extractPost({ message_id: 3, chat: CH, animation: { file_id: 'a', file_unique_id: 'a' }, document: { file_id: 'a', file_unique_id: 'a' } }).type).toBe('animation');
    expect(extractPost({ message_id: 4, chat: CH, video_note: { file_id: 'v', file_unique_id: 'v', length: 240, duration: 3 } }).file).toMatchObject({ width: 240, height: 240 });
    expect(extractPost({ message_id: 5, chat: CH, poll: {} })).toMatchObject({ type: 'unsupported', what: 'poll' });
    expect(extractPost({ message_id: 6, chat: CH, media_group_id: 'g1', caption: 'x', photo: [{ file_id: 'p', file_unique_id: 'p' }] }).media_group_id).toBe('g1');
  });

  it('media attributes per type', () => {
    const f = { _: 'inputFile' };
    const v = uploadedMedia(extractPost({ message_id: 1, chat: CH, video: { file_id: 'v', file_unique_id: 'v', duration: 5, width: 640, height: 360, mime_type: 'video/mp4' } }), f);
    expect(v).toMatchObject({ _: 'inputMediaUploadedDocument', mime_type: 'video/mp4', attributes: [{ _: 'documentAttributeVideo', flags: 2, duration: 5, w: 640, h: 360 }, { _: 'documentAttributeFilename' }] });
    const voice = uploadedMedia(extractPost({ message_id: 1, chat: CH, voice: { file_id: 'v', file_unique_id: 'v', duration: 4 } }), f);
    expect(voice).toMatchObject({ mime_type: 'audio/ogg', attributes: [{ _: 'documentAttributeAudio', flags: 1 << 10, duration: 4 }] });
    const doc = uploadedMedia(extractPost({ message_id: 1, chat: CH, document: { file_id: 'd', file_unique_id: 'd', file_name: 'a.pdf', mime_type: 'application/pdf' } }), f);
    expect(doc).toMatchObject({ flags: 16, mime_type: 'application/pdf', attributes: [{ _: 'documentAttributeFilename', file_name: 'a.pdf' }] });
    expect(uploadedMedia(extractPost({ message_id: 1, chat: CH, photo: [{ file_id: 'p', file_unique_id: 'p' }] }), f)).toEqual({ _: 'inputMediaUploadedPhoto', flags: 0, file: f });
    // .html/.htm (any case): text/html with no filename attribute, the only way Eitaa takes and shows as HTML
    for (const n of ['a.html', 'B.HTM', 'c.Html']) {
      const html = uploadedMedia(extractPost({ message_id: 1, chat: CH, document: { file_id: 'd', file_unique_id: 'd', file_name: n, mime_type: 'application/octet-stream' } }), f);
      expect(html).toEqual({ _: 'inputMediaUploadedDocument', flags: 16, file: f, mime_type: 'text/html', attributes: [] });
    }
    expect(uploadedMedia(extractPost({ message_id: 1, chat: CH, document: { file_id: 'd', file_unique_id: 'd', file_name: 'a.html.txt' } }), f)).toMatchObject({ attributes: [{ file_name: 'a.html.txt' }] });
  });

  it('splits into parts like Eitaa\'s web client (32 KB < 100 KB, 256 KB, 512 KB > 64 MB); from 10 MB inputFileBig', () => {
    expect(partSize(50_000)).toBe(32 * 1024);
    expect(partSize(221_563)).toBe(256 * 1024);
    expect(partSize(65 * 1024 * 1024)).toBe(512 * 1024);
    expect(partCount(1)).toBe(1);
    expect(partCount(50_000)).toBe(2);
    expect(partCount(221_563)).toBe(1);
    expect(partCount(256 * 1024 + 1)).toBe(2);
    expect(partCount(20 * 1024 * 1024)).toBe(80);
    expect(inputFile('9', 5 * 1024 * 1024, 'a')).toMatchObject({ _: 'inputFile', parts: 20, md5_checksum: '' });
    expect(inputFile('9', 10 * 1024 * 1024, 'a')).toMatchObject({ _: 'inputFileBig', parts: 40 });
    expect(inputFile('9', 11 * 1024 * 1024, 'a')).toMatchObject({ _: 'inputFileBig', parts: 44 });
  });

  it('reads the new ids from Updates by random_id; post links', () => {
    expect(sentIds({ _: 'updates', updates: [{ _: 'updateMessageID', id: 8, random_id: '2' }, { _: 'updateMessageID', id: 7, random_id: '1' }] }, ['1', '2'])).toEqual([7, 8]);
    expect(sentIds({ _: 'updateShortSentMessage', id: 3 }, ['1'])).toEqual([3]);
    expect(sentIds({ _: 'updates', updates: [{ _: 'updateNewChannelMessage', message: { id: 9 } }] }, ['1'])).toEqual([9]);
    expect(sentIds({ _: 'updates', updates: [] }, ['1'])).toEqual([null]);
    expect(postLink(extractPost({ message_id: 5, chat: CH, text: 'x' }))).toBe('https://t.me/mychan/5');
    expect(postLink(extractPost({ message_id: 5, chat: { id: -1001234 }, text: 'x' }))).toBe('https://t.me/c/1234/5');
  });
});

// ─── queueing ───────────────────────────────────────────────────────────────

describe('mirror: queueing channel posts', () => {
  it('queues a post of the configured channel once, even when Telegram retries the webhook', async () => {
    const { t } = await setup();
    const u = post({ text: 'سلام' });
    await t.send('monshi', u);
    await t.send('monshi', u);
    expect(rows(t)).toHaveLength(1);
    expect(rows(t)[0]).toMatchObject({ kind: 'post', status: 'pending', tg_chat_id: CH.id });
    expect(t.tg.calls.filter((c) => c.method.startsWith('send'))).toHaveLength(0); // the webhook only queues
  });

  it('ignores other chats, and everything while off or not configured', async () => {
    const { t } = await setup();
    await t.send('monshi', post({ text: 'x' }, OTHER));
    setState(t, 'mirror_enabled', '0');
    await t.send('monshi', post({ text: 'y' }));
    expect(rows(t)).toHaveLength(0);
    const { t: t2 } = await setup({ configured: false });
    await t2.send('monshi', post({ text: 'z' }));
    expect(rows(t2)).toHaveLength(0);
  });

  it('the owner making the bot a channel admin sets the source channel; someone else does not', async () => {
    const { t } = await setup({ configured: false });
    const member = (from: number, status: string) => ({
      update_id: uid++, my_chat_member: { chat: CH, from: { id: from, is_bot: false, first_name: 'x' }, date: 1, old_chat_member: { status: 'left', user: { id: 1, is_bot: true, first_name: 'b' } }, new_chat_member: { status, user: { id: 1, is_bot: true, first_name: 'b' } } },
    });
    await t.send('monshi', member(777, 'administrator'));
    expect(q(t.monshiDb, "SELECT 1 FROM app_state WHERE key = 'mirror_tg'")).toHaveLength(0);
    await t.send('monshi', member(OWNER.id, 'administrator'));
    expect(JSON.parse(one(t.monshiDb, "SELECT value FROM app_state WHERE key = 'mirror_tg'").value)).toMatchObject({ id: CH.id, username: 'mychan' });
    expect(ownerTexts(t).at(-1)).toContain('/mirror_eitaa');
    await t.send('monshi', member(OWNER.id, 'left'));
    expect(ownerTexts(t).at(-1)).toContain('دیگر ادمین');
  });

  it('/mirror_setup + a forwarded channel post sets the source', async () => {
    const { t } = await setup({ configured: false });
    await t.send('monshi', textUpdate(OWNER, '/mirror_setup'));
    expect(ownerTexts(t).some((x) => x.includes('/mirror_eitaa'))).toBe(true);
    const fwd = textUpdate(OWNER, 'یک پست');
    fwd.message.forward_origin = { type: 'channel', chat: CH, message_id: 3, date: 1 };
    await t.send('monshi', fwd);
    expect(JSON.parse(one(t.monshiDb, "SELECT value FROM app_state WHERE key = 'mirror_tg'").value).id).toBe(CH.id);
  });

  it('/mirror_eitaa resolves the channel and stores its id + access hash', async () => {
    const { t, e } = await setup({ configured: false });
    e.respond('contacts.resolveUsername', {
      _: 'contacts.resolvedPeer', peer: { _: 'peerChannel', channel_id: '4242' }, users: [],
      chats: [{ _: 'channel', flags: (1 << 13) | (1 << 6) | 1 | 32, creator: true, id: '4242', access_hash: '77', title: 'کانال ایتا', username: 'ech', photo: { _: 'chatPhotoEmpty' }, date: 1 }],
    });
    await t.send('monshi', textUpdate(OWNER, '/mirror_eitaa @ech'));
    expect(decodeCall(e.calls[0])).toMatchObject({ username: 'ech' });
    expect(JSON.parse(one(t.monshiDb, "SELECT value FROM app_state WHERE key = 'mirror_eitaa'").value)).toMatchObject({ id: '4242', access_hash: '77', username: 'ech' });
    expect(ownerTexts(t).at(-1)).toContain('✅ کانال ایتا ثبت شد');
  });

  it('/mirror_map adds, lists and /mirror_unmap removes', async () => {
    const { t } = await setup();
    await t.send('monshi', textUpdate(OWNER, '/mirror_map @TG_Sup @eitaa_sup'));
    await t.send('monshi', textUpdate(OWNER, '/mirror_map'));
    expect(ownerTexts(t).at(-1)).toContain('@tg_sup → @eitaa_sup');
    await t.send('monshi', textUpdate(OWNER, '/mirror_unmap @tg_sup'));
    expect(JSON.parse(one(t.monshiDb, "SELECT value FROM app_state WHERE key = 'mirror_map'").value)).toEqual({});
  });
});

// ─── publishing ─────────────────────────────────────────────────────────────

describe('mirror: publishing on Eitaa', () => {
  it('a text post goes to the Eitaa channel with formatting and mapped usernames; the owner gets a silent notice with a delete button', async () => {
    const { t, e } = await setup();
    setState(t, 'mirror_map', JSON.stringify({ tg_sup: 'e_sup' }));
    await t.send('monshi', post({ text: 'سلام 🌟 @tg_sup', entities: [{ type: 'bold', offset: 0, length: 4 }, { type: 'mention', offset: 8, length: 7 }] }));
    e.respond('messages.sendMessage', sentReply(e, 900));
    await work(t);
    expect(e.methods()).toEqual(['messages.sendMessage']);
    const c = decodeCall(e.calls[0]);
    expect(c.peer).toMatchObject({ _: 'inputPeerChannel', channel_id: '4242', access_hash: '77' });
    expect(c.message).toBe('سلام 🌟 @e_sup');
    expect(c.entities.map((x: any) => [x._, x.offset, x.length])).toEqual([['messageEntityBold', 0, 4], ['messageEntityMention', 8, 6]]);
    expect(rows(t)[0]).toMatchObject({ status: 'sent', eitaa_msg_ids: '[900]' });
    const notice = t.tg.of('sendMessage', OWNER.id).at(-1)!;
    expect(notice.payload.text).toContain('✅ پست در ایتا منتشر شد');
    expect(notice.payload.disable_notification).toBe(true);
    expect(JSON.stringify(notice.payload.reply_markup)).toContain('mirdel:' + rows(t)[0].id);
    // nothing left: the next tick does no Eitaa call
    await work(t);
    expect(e.calls).toHaveLength(1);
  });

  it('a photo is downloaded from Telegram, uploaded in parts and sent as inputMediaUploadedPhoto with its caption', async () => {
    const { t, e, net } = await setup({ sizes: { P1: 700_000 } });
    await t.send('monshi', post({ caption: 'عکس', photo: [{ file_id: 's', file_unique_id: 's' }, { file_id: 'P1', file_unique_id: 'p1', file_size: 700_000 }] }));
    e.respond('upload.saveFilePart', OK, OK, OK);
    staged(e, 31, 7001);
    await work(t);
    expect(t.tg.of('getFile')[0].payload.file_id).toBe('P1');
    expect(net.downloads).toHaveLength(1);
    expect(e.methods()).toEqual(['upload.saveFilePart', 'upload.saveFilePart', 'upload.saveFilePart', 'messages.sendMedia', 'messages.forwardMessages', 'messages.deleteMessages']);
    const parts = e.calls.slice(0, 3).map(decodeCall);
    expect(parts.map((p) => p.file_part)).toEqual([0, 1, 2]);
    expect(parts.map((p) => p.bytes.length)).toEqual([262144, 262144, 700_000 - 2 * 262144]);
    expect(new Set(parts.map((p) => p.file_id)).size).toBe(1);
    expect(parts[0]).toMatchObject({ flags: 3, peer: { _: 'peerUser', user_id: '69152770' }, totalFileSize: '700000' });
    // the parts go to ONE of Eitaa's upload hosts (the API host answers them but the send then fails: MEDIA_EMPTY)
    const hosts = new Set(e.calls.slice(0, 3).map((c) => c.url));
    expect(hosts.size).toBe(1);
    expect(UPLOAD_ENDPOINTS).toContain([...hosts][0]);
    // …and the send goes to that same host: Eitaa keeps the parts on the gateway instance that received them
    expect(e.calls[3].url).toBe([...hosts][0]);
    // staged in our own Saved Messages (the way Eitaa accepts an upload) …
    const send = decodeCall(e.calls[3]);
    expect(send.peer).toEqual({ _: 'inputPeerSelf' });
    expect(send.media).toMatchObject({ _: 'inputMediaUploadedPhoto', file: { _: 'inputFile', parts: 3, id: parts[0].file_id, md5_checksum: '' } });
    expect(send.message).toBe('عکس');
    // … forwarded to the channel without the author, then the copy is deleted
    const fwd = decodeCall(e.calls[4]);
    expect(fwd).toMatchObject({ flags: 1 << 11, from_peer: { _: 'inputPeerSelf' }, id: [7001], to_peer: { _: 'inputPeerChannel', channel_id: '4242' } });
    expect(fwd.random_id).toEqual([JSON.parse(rows(t)[0].progress).random_id]);
    expect(decodeCall(e.calls[5])).toMatchObject({ flags: 1, id: [7001] });
    expect(rows(t)[0]).toMatchObject({ status: 'sent', eitaa_msg_ids: '[31]' });
  });

  it('a file over 10 MB uses saveBigFilePart and resumes across invocations within the 50-call budget', async () => {
    const size = 11 * 1024 * 1024; // 44 parts of 256 KB
    const { t, e, net } = await setup({ sizes: { BIG: size } });
    await t.send('monshi', post({ caption: 'فایل', document: { file_id: 'BIG', file_unique_id: 'big', file_size: size, file_name: 'a.zip', mime_type: 'application/zip' } }));
    e.respond('upload.saveBigFilePart', ...Array.from({ length: 44 }, () => OK));
    staged(e, 44);
    const b1 = await work(t, Date.now(), { reserve: 30 }); // leaves ~20 calls: not enough for 44 parts
    expect(b1.used).toBeLessThanOrEqual(50 - 30);
    const done1 = e.methods().filter((m) => m === 'upload.saveBigFilePart').length;
    expect(done1).toBeGreaterThan(0);
    expect(done1).toBeLessThan(44);
    expect(rows(t)[0].status).toBe('pending');
    expect(JSON.parse(rows(t)[0].progress).upload.done).toBe(done1);
    let runs = 1;
    for (let i = 1; i < 4 && rows(t)[0].status !== 'sent'; i++) {
      const b = await work(t, Date.now() + 1000 * i);
      expect(b.used).toBeLessThanOrEqual(50);
      runs += 1;
    }
    expect(runs).toBeGreaterThanOrEqual(2);
    const parts = e.calls.filter((c) => c.method === 'upload.saveBigFilePart').map(decodeCall);
    expect(parts.map((p) => p.file_part)).toEqual(Array.from({ length: 44 }, (_x, i) => i));
    expect(new Set(parts.map((p) => p.file_id)).size).toBe(1);
    expect(new Set(e.calls.filter((c) => c.method === 'upload.saveBigFilePart').map((c) => c.url)).size).toBe(1);
    expect(parts.every((p) => p.file_total_parts === 44)).toBe(true);
    expect(parts.every((p) => p.flags === 3 && p.peer?.user_id === '69152770' && String(p.totalFileSize) === String(size))).toBe(true);
    expect(t.tg.of('getFile')).toHaveLength(1); // the file path is kept between invocations
    expect(net.downloads).toHaveLength(runs); // re-downloaded per invocation (never held between them)
    const send = decodeCall(e.calls.find((c) => c.method === 'messages.sendMedia')!);
    expect(send.media).toMatchObject({ _: 'inputMediaUploadedDocument', flags: 16, mime_type: 'application/zip', file: { _: 'inputFileBig', parts: 44 } });
    expect(rows(t)[0].status).toBe('sent');
  });

  it('a file over 20 MB: only the caption is posted and the owner is told to post the file by hand', async () => {
    const { t, e } = await setup();
    await t.send('monshi', post({ message_id: 77, caption: 'ویدیو جدید', video: { file_id: 'V', file_unique_id: 'v', file_size: 25 * 1024 * 1024 } }));
    e.respond('messages.sendMessage', sentReply(e, 70));
    await work(t);
    expect(t.tg.of('getFile')).toHaveLength(0);
    expect(e.methods()).toEqual(['messages.sendMessage']);
    expect(decodeCall(e.calls[0]).message).toBe('ویدیو جدید');
    const last = ownerTexts(t).at(-1)!;
    expect(last).toContain('۲۰ مگابایت');
    expect(last).toContain('https://t.me/mychan/77');
    expect(rows(t)[0]).toMatchObject({ status: 'sent', eitaa_msg_ids: '[70]' });

    // no caption: nothing to post, the owner is told
    await t.send('monshi', post({ video: { file_id: 'V2', file_unique_id: 'v2', file_size: 30 * 1024 * 1024 } }));
    await work(t);
    expect(e.calls).toHaveLength(1);
    expect(rows(t)[1].status).toBe('skipped');
    expect(ownerTexts(t).at(-1)).toContain('دستی');
  });

  it('getFile «file is too big» (size unknown in the update) takes the same path', async () => {
    const { t, e } = await setup();
    t.tg.fail('getFile', () => true, 400, 'Bad Request: file is too big');
    await t.send('monshi', post({ caption: 'c', document: { file_id: 'D', file_unique_id: 'd' } }));
    e.respond('messages.sendMessage', sentReply(e, 1));
    await work(t);
    expect(e.methods()).toEqual(['messages.sendMessage']);
    expect(ownerTexts(t).at(-1)).toContain('۲۰ مگابایت');
  });

  it('an album waits for its siblings, then goes out as one sendMultiMedia; each item keeps its own Eitaa id', async () => {
    const { t, e } = await setup();
    await t.send('monshi', post({ message_id: 201, media_group_id: 'G', caption: 'آلبوم', photo: [{ file_id: 'A', file_unique_id: 'a' }] }));
    await t.send('monshi', post({ message_id: 202, media_group_id: 'G', photo: [{ file_id: 'B', file_unique_id: 'b' }] }));
    await work(t);
    expect(e.calls).toHaveLength(0); // still collecting
    const media = (id: string) => ({ _: 'messageMediaPhoto', flags: 1, photo: { _: 'photo', flags: 0, id, access_hash: '9' + id, file_reference: [1, 2, 3], date: 1, sizes: [], dc_id: 1 } });
    e.respond('upload.saveFilePart', OK, OK);
    e.respond('messages.uploadMedia', media('61'), media('62'));
    staged(e, 300, 7000, true);
    await work(t, Date.now() + ALBUM_WAIT_MS + 1000);
    expect(e.methods()).toEqual(['upload.saveFilePart', 'messages.uploadMedia', 'upload.saveFilePart', 'messages.uploadMedia', 'messages.sendMultiMedia', 'messages.forwardMessages', 'messages.deleteMessages']);
    expect(decodeCall(e.calls[1]).peer).toEqual({ _: 'inputPeerSelf' });
    expect(decodeCall(e.calls[4]).peer).toEqual({ _: 'inputPeerSelf' });
    expect(decodeCall(e.calls[5])).toMatchObject({ flags: 1 << 11, id: [7000, 7001] }); // one forward: stays an album
    expect(decodeCall(e.calls[6]).id).toEqual([7000, 7001]);
    const multi = decodeCall(e.calls[4]).multi_media;
    expect(multi.map((m: any) => m.media.id.id)).toEqual(['61', '62']);
    expect(multi.map((m: any) => m.message)).toEqual(['آلبوم', '']);
    const [r1, r2] = rows(t);
    expect([r1.eitaa_msg_ids, r2.eitaa_msg_ids]).toEqual(['[300]', '[301]']);
    expect(JSON.parse(r2.progress).member_of).toBe(r1.id);
    const notices = ownerTexts(t).filter((x) => x.includes('منتشر شد'));
    expect(notices).toHaveLength(1);
    expect(notices[0]).toContain('آلبوم 2تایی');
  });

  it('an unsupported post (poll) is not sent; the owner is told', async () => {
    const { t, e } = await setup();
    await t.send('monshi', post({ poll: { id: '1', question: 'q', options: [] } }));
    await work(t);
    expect(e.calls).toHaveLength(0);
    expect(rows(t)[0].status).toBe('skipped');
    expect(ownerTexts(t).at(-1)).toContain('پشتیبانی نمی‌شود');
  });
});

describe('mirror: no double posts, retries, flood', () => {
  it('a send whose answer was lost is retried with the same random_id; RANDOM_ID_DUPLICATE counts as sent', async () => {
    const { t, e } = await setup();
    await t.send('monshi', post({ text: 'یک بار' }));
    // no answer queued → network error after the row was marked «sending»
    await work(t);
    expect(rows(t)[0]).toMatchObject({ status: 'sending', attempts: 1 });
    e.respond('messages.sendMessage', { _: 'rpc_error', error_code: 400, error_message: 'RANDOM_ID_DUPLICATE' });
    e.respond('messages.getHistory', history([chMsg(55, { message: 'یک بار' })])); // the duplicate has no id: the channel says it is there
    await work(t, Date.now() + 60_000);
    const sends = e.calls.filter((c) => c.method === 'messages.sendMessage').map(decodeCall);
    expect(sends).toHaveLength(2);
    expect(sends[0].random_id).toBe(sends[1].random_id);
    expect(rows(t)[0]).toMatchObject({ status: 'sent', eitaa_msg_ids: '[55]' });
  });

  it('a claimed row is not worked on by a second worker at the same time', async () => {
    const { t, e } = await setup();
    await t.send('monshi', post({ text: 'x' }));
    const now = Date.now();
    t.monshiDb.sqlite.prepare('UPDATE mirror_posts SET lease_until = ?').run(now + 60_000);
    await work(t, now);
    expect(e.calls).toHaveLength(0);
  });

  it('FLOOD_WAIT pauses the mirror for that long', async () => {
    const { t, e } = await setup();
    await t.send('monshi', post({ text: 'x' }));
    e.respond('messages.sendMessage', { _: 'rpc_error', error_code: 420, error_message: 'FLOOD_WAIT_120' });
    const now = Date.now();
    await work(t, now);
    expect(rows(t)[0]).toMatchObject({ attempts: 0 });
    expect(Number(one(t.monshiDb, "SELECT value FROM app_state WHERE key = 'mirror_flood_until'").value)).toBeGreaterThanOrEqual(now + 120_000);
    await work(t, now + 60_000);
    expect(e.calls).toHaveLength(1);
    e.respond('messages.sendMessage', sentReply(e));
    await work(t, now + 121_000);
    expect(rows(t)[0].status).toBe('sent');
  });

  it('no admin rights on the Eitaa channel → fails at once and the owner is told why (in Persian)', async () => {
    const { t, e } = await setup();
    await t.send('monshi', post({ text: 'x' }));
    e.respond('messages.sendMessage', { _: 'rpc_error', error_code: 403, error_message: 'CHAT_WRITE_FORBIDDEN' });
    await work(t);
    expect(rows(t)[0]).toMatchObject({ status: 'failed', error: 'CHAT_WRITE_FORBIDDEN' });
    expect(ownerTexts(t).at(-1)).toContain('ادمین کانال ایتا نیست');
  });

  it('transient errors back off and give up after the last attempt', async () => {
    const { t, e } = await setup();
    await t.send('monshi', post({ text: 'x' }));
    let at = Date.now();
    for (let i = 0; i < 6; i++) {
      e.respond('messages.sendMessage', { _: 'rpc_error', error_code: 500, error_message: 'INTERNAL' });
      await work(t, at);
      at += 15 * 60_000;
    }
    expect(rows(t)[0]).toMatchObject({ status: 'failed', attempts: 6 });
    expect(ownerTexts(t).at(-1)).toContain('ناموفق');
  });
});

describe('mirror: edits and deletes', () => {
  async function sent() {
    const s = await setup();
    await s.t.send('monshi', post({ message_id: 501, text: 'نسخه ۱' }));
    s.e.respond('messages.sendMessage', sentReply(s.e, 800));
    await work(s.t);
    s.e.calls.length = 0;
    s.t.tg.reset();
    return s;
  }

  it('an edit of a published post edits the mapped Eitaa message', async () => {
    const { t, e } = await sent();
    const u = edited({ message_id: 501, text: 'نسخه ۲', entities: [{ type: 'italic', offset: 0, length: 4 }] });
    await t.send('monshi', u);
    await t.send('monshi', u); // retried webhook
    e.respond('messages.editMessage', { _: 'updates', updates: [], users: [], chats: [], date: 1, seq: 0 });
    await work(t);
    expect(e.methods()).toEqual(['messages.editMessage']);
    expect(decodeCall(e.calls[0])).toMatchObject({ id: 800, message: 'نسخه ۲', peer: { _: 'inputPeerChannel' } });
    expect(rows(t).filter((r) => r.kind === 'edit')).toHaveLength(1);
    expect(JSON.parse(rows(t)[0].payload).text).toBe('نسخه ۲');
  });

  it('a changed media only updates the caption and tells the owner', async () => {
    const { t, e } = await setup();
    await t.send('monshi', post({ message_id: 601, caption: 'a', document: { file_id: 'D', file_unique_id: 'd1' } }));
    e.respond('upload.saveFilePart', OK);
    staged(e, 10);
    await work(t);
    e.calls.length = 0;
    await t.send('monshi', edited({ message_id: 601, caption: 'b', document: { file_id: 'D2', file_unique_id: 'd2' } }));
    e.respond('messages.editMessage', { _: 'updates', updates: [], users: [], chats: [], date: 1, seq: 0 });
    await work(t);
    expect(e.methods()).toEqual(['messages.editMessage']);
    expect(decodeCall(e.calls[0])).toMatchObject({ id: 10, message: 'b', peer: { _: 'inputPeerChannel' } });
    expect(ownerTexts(t).at(-1)).toContain('رسانه را دستی');
  });

  it('an edit before the post went out is merged: the post goes out once, with the new text', async () => {
    const { t, e } = await setup();
    await t.send('monshi', post({ message_id: 701, text: 'قدیم' }));
    const now = Date.now();
    t.monshiDb.sqlite.prepare('UPDATE mirror_posts SET next_at = ?').run(now + 30_000); // e.g. backing off after an error
    await t.send('monshi', edited({ message_id: 701, text: 'جدید' }));
    await work(t, now);
    expect(e.calls).toHaveLength(0);
    e.respond('messages.sendMessage', sentReply(e));
    await work(t, now + 31_000);
    expect(e.methods()).toEqual(['messages.sendMessage']);
    expect(decodeCall(e.calls[0]).message).toBe('جدید');
    expect(rows(t).map((r) => r.status)).toEqual(['sent', 'sent']);
  });

  it('the owner deletes a mirrored post from Eitaa (with a confirmation); a notify account cannot', async () => {
    const { t, e } = await sent();
    const id = rows(t)[0].id;
    await t.send('monshi', callbackUpdate({ id: NOTIFY }, 'mirdelok:' + id));
    expect(e.calls).toHaveLength(0);
    await t.send('monshi', callbackUpdate(OWNER, 'mirdel:' + id));
    expect(ownerTexts(t).at(-1)).toContain('حذف شود؟');
    expect(e.calls).toHaveLength(0);
    e.respond('channels.deleteMessages', { _: 'messages.affectedMessages', pts: 1, pts_count: 1 });
    await t.send('monshi', callbackUpdate(OWNER, 'mirdelok:' + id));
    expect(e.methods()).toEqual(['channels.deleteMessages']);
    expect(decodeCall(e.calls[0])).toMatchObject({ channel: { _: 'inputChannel', channel_id: '4242' }, id: [800] });
    expect(rows(t)[0].status).toBe('deleted');
    await t.send('monshi', callbackUpdate(OWNER, 'mirdelok:' + id));
    expect(e.calls).toHaveLength(1); // not again
  });

  it('/mirror shows the status and the last posts with delete buttons', async () => {
    const { t } = await sent();
    await t.send('monshi', textUpdate(OWNER, '/mirror'));
    const r = t.tg.of('sendMessage', OWNER.id).at(-1)!;
    expect(r.payload.text).toContain('✅ روشن');
    expect(r.payload.text).toContain('نسخه ۱');
    expect(JSON.stringify(r.payload.reply_markup)).toContain('mirdel:' + rows(t)[0].id);
  });
});

describe('mirror: runs in the fast poller', () => {
  it('each alarm tick publishes due posts after the poll', async () => {
    const { t, e } = await setup();
    await t.send('monshi', post({ text: 'از پولر' }));
    const data = new Map<string, any>();
    let alarm: number | null = null;
    const st: any = { storage: { get: async (k: string) => data.get(k), put: async (k: string, v: any) => void data.set(k, v), getAlarm: async () => alarm, setAlarm: async (a: number) => void (alarm = a) } };
    e.respond('updates.getDifference', { _: 'updates.differenceEmpty', date: 1, seq: 0 });
    e.respond('messages.sendMessage', sentReply(e));
    await new EitaaPoller(st, t.env, t.deps).alarm();
    expect(e.methods()).toEqual(['updates.getDifference', 'messages.sendMessage']);
    expect(rows(t)[0].status).toBe('sent');
  });

  it('keeps room for finishing a send', () => {
    expect(FINISH_UNITS).toBeGreaterThanOrEqual(4);
  });
});

// ─── existing posts (/mirror_post, /mirror_last) ─────────────────────────────

const PAGE = `<html><div class="tgme_widget_message_wrap"><div class="tgme_widget_message" data-post="mychan/40">old</div></div>
<div class="tgme_widget_message" data-post="otherchan/99">foreign</div>
<div class="tgme_widget_message" data-post="mychan/41"><div class="tgme_widget_message_grouped_wrap">
<a class="tgme_widget_message_photo_wrap" href="https://t.me/mychan/41?single"></a><a href="https://t.me/mychan/42?single"></a><a href="https://t.me/mychan/43?single"></a>
</div><div class="tgme_widget_message_text">آلبوم</div></div>
<div class="tgme_widget_message" data-post="mychan/45">آخرین</div></html>`;

describe('mirror: existing posts', () => {
  it('parses post links of the configured channel only', () => {
    const ch = { id: CH.id, username: 'mychan' };
    expect(parsePostRef('123', ch)).toBe(123);
    expect(parsePostRef('https://t.me/mychan/45', ch)).toBe(45);
    expect(parsePostRef('t.me/MyChan/45?single', ch)).toBe(45);
    expect(parsePostRef('https://t.me/s/mychan/46', ch)).toBe(46);
    expect(parsePostRef('https://t.me/c/1234567890/7', ch)).toBe(7);
    expect(parsePostRef('https://t.me/c/999/7', ch)).toBeNull();
    expect(parsePostRef('https://t.me/otherchan/45', ch)).toBeNull();
    expect(parsePostRef('hello', ch)).toBeNull();
  });

  it('reads the public preview page: posts oldest first, an album = all its ids, other channels ignored', () => {
    expect(parsePreviewPage(PAGE, 'mychan')).toEqual([[40], [41, 42, 43], [45]]);
    expect(parsePreviewPage('<html></html>', 'mychan')).toEqual([]);
  });

  it('/mirror_post: reads the post by a silent forward, deletes the copy, queues it under its own id — never twice', async () => {
    const { t, e } = await setup();
    t.tg.setChannelPost(CH.id, 45, { text: 'پست قدیمی', entities: [{ type: 'bold', offset: 0, length: 3 }], forward_origin: { type: 'channel', chat: CH, message_id: 45, date: 1 } });
    await t.send('monshi', textUpdate(OWNER, '/mirror_post https://t.me/mychan/45'));
    const fwd = t.tg.of('forwardMessage')[0].payload;
    expect(fwd).toMatchObject({ chat_id: OWNER.id, from_chat_id: CH.id, message_id: 45, disable_notification: true });
    const copy = t.tg.calls.find((c) => c.method === 'forwardMessage')!.result.message_id;
    expect(t.tg.of('deleteMessages')[0].payload).toMatchObject({ chat_id: OWNER.id, message_ids: [copy] });
    expect(rows(t)).toHaveLength(1);
    expect(rows(t)[0]).toMatchObject({ kind: 'post', tg_chat_id: CH.id, tg_message_id: 45, status: 'pending' });
    expect(JSON.parse(rows(t)[0].payload)).toMatchObject({ type: 'text', text: 'پست قدیمی', message_id: 45, chat: { id: CH.id } });
    expect(ownerTexts(t).at(-1)).toContain('در صف');

    await t.send('monshi', textUpdate(OWNER, '/mirror_post 45'));
    expect(t.tg.of('forwardMessage')).toHaveLength(1);
    expect(ownerTexts(t).at(-1)).toContain('قبلاً');
    // the same post arriving live is the same job
    await t.send('monshi', post({ message_id: 45, text: 'پست قدیمی' }));
    expect(rows(t)).toHaveLength(1);

    e.respond('messages.sendMessage', sentReply(e));
    await work(t);
    expect(decodeCall(e.calls[0]).message).toBe('پست قدیمی');
  });

  it('/mirror_post: a link of another channel or a missing post is refused', async () => {
    const { t } = await setup();
    await t.send('monshi', textUpdate(OWNER, '/mirror_post https://t.me/otherchan/5'));
    expect(ownerTexts(t).at(-1)).toContain('همین کانال');
    await t.send('monshi', textUpdate(OWNER, '/mirror_post 999'));
    expect(ownerTexts(t).at(-1)).toContain('خوانده نشد');
    expect(rows(t)).toHaveLength(0);
  });

  it('/mirror_last 2: the last two posts from the public page (album kept together), queued and published in order', async () => {
    const { t, e } = await setup({ pages: { mychan: PAGE } });
    t.tg.setChannelPost(CH.id, 41, { caption: 'آلبوم', photo: [{ file_id: 'A', file_unique_id: 'a' }] });
    t.tg.setChannelPost(CH.id, 42, { photo: [{ file_id: 'B', file_unique_id: 'b' }] });
    t.tg.setChannelPost(CH.id, 43, { photo: [{ file_id: 'C', file_unique_id: 'c' }] });
    t.tg.setChannelPost(CH.id, 45, { text: 'آخرین' });
    await t.send('monshi', textUpdate(OWNER, '/mirror_last 2'));
    expect(t.tg.of('forwardMessage').map((c) => c.payload.message_id).sort()).toEqual([41, 42, 43, 45]);
    expect(t.tg.of('deleteMessages')).toHaveLength(1);
    expect(t.tg.of('deleteMessages')[0].payload.message_ids).toHaveLength(4);
    const r = rows(t);
    expect(r.map((x) => x.tg_message_id)).toEqual([41, 42, 43, 45]); // oldest first
    expect(new Set(r.slice(0, 3).map((x) => x.media_group_id)).size).toBe(1);
    expect(r[0].media_group_id).toBeTruthy();
    expect(r[3].media_group_id).toBeNull();
    expect(ownerTexts(t).at(-1)).toContain('4 پیام از 2 پست');

    const media = (id: string) => ({ _: 'messageMediaPhoto', flags: 1, photo: { _: 'photo', flags: 0, id, access_hash: '9', file_reference: [1], date: 1, sizes: [], dc_id: 1 } });
    e.respond('upload.saveFilePart', OK, OK, OK);
    e.respond('messages.uploadMedia', media('1'), media('2'), media('3'));
    staged(e, 100, 7000, true);
    e.respond('messages.sendMessage', sentReply(e, 200));
    await work(t, Date.now() + ALBUM_WAIT_MS + 1000);
    const sends = e.methods().filter((m) => m.startsWith('messages.send') || m === 'messages.forwardMessages');
    expect(sends).toEqual(['messages.sendMultiMedia', 'messages.forwardMessages', 'messages.sendMessage']); // album (older) first
    expect(rows(t).every((x) => x.status === 'sent')).toBe(true);

    // run again: nothing new
    await t.send('monshi', textUpdate(OWNER, '/mirror_last 2'));
    expect(rows(t)).toHaveLength(4);
    expect(ownerTexts(t).at(-1)).toContain('قبلاً');
  });

  it('/mirror_last on a private channel falls back to the newest stored post id', async () => {
    const priv = { id: -1005555, title: 'خصوصی' };
    const { t } = await setup({ channel: priv });
    await t.send('monshi', textUpdate(OWNER, '/mirror_last 1'));
    expect(ownerTexts(t).at(-1)).toContain('/mirror_post');
    t.monshiDb.sqlite.prepare("INSERT INTO mirror_posts (kind, tg_chat_id, tg_message_id, payload, status, created_at, updated_at) VALUES ('post', ?, 9, '{}', 'sent', 1, 1)").run(priv.id);
    t.tg.setChannelPost(priv.id, 8, { text: 'هشت' });
    await t.send('monshi', textUpdate(OWNER, '/mirror_last 2')); // 9 is already mirrored (counts as one), 8 is read
    expect(t.tg.of('forwardMessage').map((c) => c.payload.message_id)).toEqual([8]);
    expect(rows(t).find((x) => x.tg_message_id === 8)).toBeTruthy();
    expect(t.tg.of('forwardMessage').length).toBeLessThanOrEqual(20);
  });

  it('/mirror_last refuses a count outside 1–5', async () => {
    const { t } = await setup({ pages: { mychan: PAGE } });
    await t.send('monshi', textUpdate(OWNER, '/mirror_last 9'));
    expect(ownerTexts(t).at(-1)).toContain('بین');
    expect(t.tg.of('forwardMessage')).toHaveLength(0);
  });
});

describe('mirror: review fixes', () => {
  const media = (id: string) => ({ _: 'messageMediaPhoto', flags: 1, photo: { _: 'photo', flags: 0, id, access_hash: '9' + id, file_reference: [1, 2, 3], date: 1, sizes: [], dc_id: 1 } });

  /** Album 201+202 uploaded and staged in Saved Messages; the forward's answer is lost (no answer queued) → the leader is left «sending». */
  async function albumSending() {
    const s = await setup();
    await s.t.send('monshi', post({ message_id: 201, media_group_id: 'G', caption: 'آلبوم', photo: [{ file_id: 'A', file_unique_id: 'a' }] }));
    await s.t.send('monshi', post({ message_id: 202, media_group_id: 'G', photo: [{ file_id: 'B', file_unique_id: 'b' }] }));
    s.e.respond('upload.saveFilePart', OK, OK);
    s.e.respond('messages.uploadMedia', media('61'), media('62'));
    s.e.respond('messages.sendMultiMedia', sentReply(s.e, 7000));
    const at = Date.now() + ALBUM_WAIT_MS + 1000;
    await work(s.t, at);
    expect(rows(s.t).map((r) => r.status)).toEqual(['sending', 'pending']);
    const multi = decodeCall(s.e.calls.find((c) => c.method === 'messages.sendMultiMedia')!).multi_media;
    expect(multi.map((m: any) => m.media.id.id)).toEqual(['61', '62']);
    const first = decodeCall(s.e.calls.at(-1)!);
    expect(s.e.calls.at(-1)!.method).toBe('messages.forwardMessages');
    s.e.calls.length = 0;
    return { ...s, at, rids: first.random_id };
  }

  it('a failed album fails as a whole: its other items are not published later on their own', async () => {
    const { t, e, at } = await albumSending();
    e.respond('messages.forwardMessages', { _: 'rpc_error', error_code: 403, error_message: 'CHAT_WRITE_FORBIDDEN' });
    await work(t, at + 60_000);
    e.calls.length = 0;
    await work(t, at + 30 * 60_000);
    await work(t, at + 60 * 60_000);
    expect(e.calls).toHaveLength(0);
    expect(rows(t).map((r) => r.status)).toEqual(['failed', 'failed']);
    expect(ownerTexts(t).filter((x) => x.includes('ناموفق'))).toHaveLength(1);
  });

  it('an album item that arrives while the album is being sent is not marked sent without being posted', async () => {
    const { t, e, at } = await albumSending();
    await t.send('monshi', post({ message_id: 203, media_group_id: 'G', photo: [{ file_id: 'C', file_unique_id: 'c' }] }));
    e.respond('messages.forwardMessages', sentReply(e, 300));
    e.respond('messages.deleteMessages', AFFECTED);
    await work(t, Date.now() + ALBUM_WAIT_MS + 60_000);
    expect(e.methods()).toEqual(['messages.forwardMessages', 'messages.deleteMessages']);
    expect(rows(t).map((r) => r.status)).toEqual(['sent', 'sent', 'pending']);
    e.respond('upload.saveFilePart', OK);
    staged(e, 400);
    await work(t, Date.now() + ALBUM_WAIT_MS + 120_000);
    expect(rows(t).map((r) => r.status)).toEqual(['sent', 'sent', 'sent']);
    expect(rows(t)[2].eitaa_msg_ids).toBe('[400]');
    void at;
  });

  it('an earlier album item arriving late does not restart a half-sent album with new random ids', async () => {
    const { t, e, rids } = await albumSending();
    await t.send('monshi', post({ message_id: 200, media_group_id: 'G', photo: [{ file_id: 'Z', file_unique_id: 'z' }] }));
    e.respond('messages.forwardMessages', { _: 'rpc_error', error_code: 400, error_message: 'RANDOM_ID_DUPLICATE' });
    e.respond('messages.getHistory', history([chMsg(310, { media: PHOTO_MEDIA, grouped_id: '9' }), chMsg(311, { media: PHOTO_MEDIA, grouped_id: '9' })]));
    e.respond('messages.deleteMessages', AFFECTED);
    await work(t, Date.now() + ALBUM_WAIT_MS + 60_000);
    expect(e.methods()).toEqual(['messages.forwardMessages', 'messages.getHistory', 'messages.deleteMessages']);
    expect(decodeCall(e.calls[0]).random_id).toEqual(rids);
    expect(decodeCall(e.calls[0]).id).toEqual([7000, 7001]); // the same staged copies
    const st = Object.fromEntries(rows(t).map((r) => [r.tg_message_id, r.status]));
    expect(st).toEqual({ 200: 'pending', 201: 'sent', 202: 'sent' });
  });

  it('an edit of an album item while the album is being sent waits; the album still goes out with its media', async () => {
    const { t, e } = await albumSending();
    await t.send('monshi', edited({ message_id: 202, media_group_id: 'G', caption: 'نو', photo: [{ file_id: 'B2', file_unique_id: 'b2' }] }));
    await work(t, Date.now()); // the album is backing off (its next try is 15 s away); the edit is due now
    e.respond('messages.forwardMessages', sentReply(e, 300));
    e.respond('messages.deleteMessages', AFFECTED);
    await work(t, Date.now() + 60_000);
    expect(decodeCall(e.calls.find((c) => c.method === 'messages.forwardMessages')!).id).toEqual([7000, 7001]);
    expect(rows(t).slice(0, 2).map((r) => r.status)).toEqual(['sent', 'sent']);
  });

  it('after /mirror_eitaa switches channels, old posts are neither edited nor deleted in the new channel', async () => {
    const { t, e } = await setup();
    await t.send('monshi', post({ message_id: 901, text: 'قدیمی' }));
    e.respond('messages.sendMessage', sentReply(e, 800));
    await work(t);
    const id = rows(t)[0].id;
    setState(t, 'mirror_eitaa', JSON.stringify({ id: '5353', access_hash: '88' }));
    e.calls.length = 0;
    await t.send('monshi', edited({ message_id: 901, text: 'ویرایش' }));
    await work(t);
    expect(e.calls).toHaveLength(0);
    expect(rows(t)[1]).toMatchObject({ kind: 'edit', status: 'skipped' });
    await t.send('monshi', callbackUpdate(OWNER, 'mirdelok:' + id));
    expect(e.calls).toHaveLength(0);
    expect(rows(t)[0].status).toBe('sent');
  });
});

describe('mirror: /mirror_setup refreshes the webhook', () => {
  const URL_ = 'https://bots.example.workers.dev/tg/monshi';
  const OLD = ['message', 'callback_query', 'business_connection', 'business_message'];

  it('old allowed_updates → setWebhook on the SAME url with the secret token and the full list', async () => {
    const { t } = await setup();
    t.tg.setWebhookInfo({ url: URL_, has_custom_certificate: false, pending_update_count: 0, allowed_updates: OLD, max_connections: 3 });
    await t.send('monshi', textUpdate(OWNER, '/mirror_setup'));
    const sets = t.tg.of('setWebhook');
    expect(sets).toHaveLength(1);
    expect(sets[0].payload).toMatchObject({
      url: URL_, secret_token: t.env.WEBHOOK_SECRET, max_connections: 3,
      allowed_updates: ['message', 'callback_query', 'business_connection', 'business_message', 'channel_post', 'edited_channel_post', 'my_chat_member'],
    });
    expect(ownerTexts(t).at(-1)).toBe('✅ دریافت پست‌های کانال فعال شد');
  });

  it('already up to date → no setWebhook', async () => {
    const { t } = await setup();
    t.tg.setWebhookInfo({ url: URL_, has_custom_certificate: false, pending_update_count: 0, allowed_updates: [...OLD, 'channel_post', 'edited_channel_post', 'my_chat_member'] });
    await t.send('monshi', textUpdate(OWNER, '/mirror_setup'));
    expect(t.tg.of('setWebhook')).toHaveLength(0);
    expect(ownerTexts(t).some((x) => x.includes('فعال شد'))).toBe(false);
  });

  it('no webhook url → no setWebhook, the owner is told to run /setup; a notify account can\'t trigger it', async () => {
    const { t } = await setup();
    await t.send('monshi', textUpdate({ id: NOTIFY }, '/mirror_setup'));
    expect(t.tg.of('getWebhookInfo')).toHaveLength(0);
    await t.send('monshi', textUpdate(OWNER, '/mirror_setup'));
    expect(t.tg.of('setWebhook')).toHaveLength(0);
    expect(ownerTexts(t).at(-1)).toContain('/setup');
  });

  it('a failing setWebhook only warns the owner', async () => {
    const { t } = await setup();
    t.tg.setWebhookInfo({ url: URL_, has_custom_certificate: false, pending_update_count: 0, allowed_updates: OLD });
    t.tg.fail('setWebhook', () => true, 400, 'Bad Request: nope');
    await t.send('monshi', textUpdate(OWNER, '/mirror_setup'));
    expect(ownerTexts(t).at(-1)).toContain('ناموفق');
  });
});

describe('mirror: failed posts can be sent again', () => {
  const insert = (t: TestEnv, id: number, status: string, o: { group?: string; progress?: any; error?: string; payload?: any } = {}) =>
    t.monshiDb.sqlite.prepare(
      'INSERT INTO mirror_posts (kind, tg_chat_id, tg_message_id, media_group_id, payload, status, progress, attempts, error, created_at, updated_at) VALUES (\'post\', ?, ?, ?, ?, ?, ?, 6, ?, 1, 1)',
    ).run(CH.id, id, o.group ?? null, JSON.stringify(o.payload ?? extractPost({ message_id: id, chat: CH, caption: 'عکس ' + id, photo: [{ file_id: 'F' + id, file_unique_id: 'f' + id }], ...(o.group ? { media_group_id: o.group } : {}) })),
      status, o.progress === undefined ? null : JSON.stringify(o.progress), o.error ?? null);

  it('/mirror_post re-queues a failed post from scratch, keeping its random_id; it then goes out once', async () => {
    const { t, e } = await setup();
    insert(t, 708, 'failed', { error: 'MEDIA_EMPTY12', progress: { upload: { file_id: '55', done: 1, size: 1000 }, file: { _: 'inputFile', id: '55', parts: 1 }, random_id: '1234567' } });
    await t.send('monshi', textUpdate(OWNER, '/mirror_post 708'));
    expect(ownerTexts(t).at(-1)).toContain('دوباره در صف');
    expect(t.tg.of('forwardMessage')).toHaveLength(0);
    expect(rows(t)[0]).toMatchObject({ status: 'pending', attempts: 0, error: null, progress: JSON.stringify({ random_id: '1234567' }) });
    e.respond('upload.saveFilePart', OK);
    staged(e, 278);
    await work(t);
    expect(e.methods()).toEqual(['upload.saveFilePart', 'messages.sendMedia', 'messages.forwardMessages', 'messages.deleteMessages']);
    expect(UPLOAD_ENDPOINTS).toContain(e.calls[0].url);
    expect(decodeCall(e.calls[0]).file_id).not.toBe('55'); // a fresh upload
    expect(decodeCall(e.calls[2]).random_id).toEqual(['1234567']); // the channel message keeps its random_id
    expect(rows(t)[0]).toMatchObject({ status: 'sent', eitaa_msg_ids: '[278]' });
    // sent: never again
    await t.send('monshi', textUpdate(OWNER, '/mirror_post 708'));
    expect(ownerTexts(t).at(-1)).toContain('قبلاً');
    expect(rows(t)[0].status).toBe('sent');
  });

  it('/mirror_last re-queues failed posts (a failed album as a whole, from scratch) and leaves sent ones alone, without reading them again', async () => {
    const { t } = await setup({ pages: { mychan: PAGE } });
    for (const id of [41, 42, 43]) insert(t, id, 'failed', { group: 'G41', error: 'MEDIA_EMPTY12', progress: id === 41 ? { album: { items: [], random_ids: ['9'], members: [] } } : {} });
    insert(t, 45, 'sent');
    await t.send('monshi', textUpdate(OWNER, '/mirror_last 2'));
    expect(t.tg.of('forwardMessage')).toHaveLength(0);
    const r = rows(t);
    expect(r.filter((x) => x.tg_message_id < 45).map((x) => [x.status, x.attempts, x.progress])).toEqual([['pending', 0, null], ['pending', 0, null], ['pending', 0, null]]);
    expect(r.find((x) => x.tg_message_id === 45).status).toBe('sent');
    expect(ownerTexts(t).at(-1)).toContain('3 پیام ناموفق دوباره');
  });

  it('an album whose send may have got through (timeout) is not re-queued', async () => {
    const { t } = await setup();
    for (const id of [51, 52]) insert(t, id, 'failed', { group: 'G51', error: 'TimeoutError: The operation timed out.', progress: id === 51 ? { album: { items: [51, 52], random_ids: ['1', '2'], members: [51, 52] } } : {} });
    await t.send('monshi', textUpdate(OWNER, '/mirror_post 51'));
    expect(ownerTexts(t).at(-1)).toContain('شاید');
    expect(rows(t).map((x) => x.status)).toEqual(['failed', 'failed']);
  });
});

describe('mirror: uploads and the gateway instance', () => {
  it('parts lost («part key» / MEDIA_EMPTY): uploads again at once under a new file id and sends again in the same tick (same random_id)', async () => {
    const { t, e, net } = await setup();
    await t.send('monshi', post({ caption: 'c', photo: [{ file_id: 'P', file_unique_id: 'p' }] }));
    e.respond('upload.saveFilePart', OK, OK);
    e.respond('messages.sendMedia', { _: 'rpc_error', error_code: 500, error_message: 'INTERNAL_SERVER_ERROR10 part key: 0 filename: x.jpg_1.2.3.4' }, sentReply(e, 7000));
    e.respond('messages.forwardMessages', sentReply(e, 9));
    e.respond('messages.deleteMessages', AFFECTED);
    await work(t);
    expect(t.tg.of('getFile')).toHaveLength(1);
    expect(net.downloads).toHaveLength(1); // the bytes are reused within the tick
    expect(e.methods()).toEqual(['upload.saveFilePart', 'messages.sendMedia', 'upload.saveFilePart', 'messages.sendMedia', 'messages.forwardMessages', 'messages.deleteMessages']);
    const [p1, s1, p2, s2] = e.calls.map(decodeCall);
    expect(p2.file_id).not.toBe(p1.file_id);
    expect(s2.media.file.id).toBe(p2.file_id);
    expect(s2.random_id).toBe(s1.random_id);
    expect(e.calls[3].url).toBe(e.calls[2].url);
    expect(UPLOAD_ENDPOINTS).toContain(e.calls[3].url);
    expect(rows(t)[0]).toMatchObject({ status: 'sent', attempts: 0, eitaa_msg_ids: '[9]' });
  });

  it('after a failed send in an earlier tick the next attempt uploads again under a new file id', async () => {
    const { t, e } = await setup();
    await t.send('monshi', post({ caption: 'c', photo: [{ file_id: 'P', file_unique_id: 'p' }] }));
    e.respond('upload.saveFilePart', OK, OK, OK);
    const lost = { _: 'rpc_error', error_code: 400, error_message: 'MEDIA_EMPTY' };
    e.respond('messages.sendMedia', lost, lost, lost, sentReply(e, 7000));
    e.respond('messages.forwardMessages', sentReply(e, 9));
    e.respond('messages.deleteMessages', AFFECTED);
    await work(t);
    // 3 uploads in the tick, all lost → the row backs off with no upload kept
    expect(e.methods().filter((m) => m === 'upload.saveFilePart')).toHaveLength(3);
    expect(rows(t)[0]).toMatchObject({ status: 'sending', attempts: 1 });
    expect(JSON.parse(rows(t)[0].progress).file).toBeUndefined();
    e.respond('upload.saveFilePart', OK);
    await work(t, Date.now() + 60_000);
    const parts = e.calls.filter((c) => c.method === 'upload.saveFilePart').map(decodeCall);
    expect(new Set(parts.map((p) => p.file_id)).size).toBe(4);
    expect(e.calls.filter((c) => c.method === 'messages.forwardMessages')).toHaveLength(1);
    expect(rows(t)[0]).toMatchObject({ status: 'sent', eitaa_msg_ids: '[9]' });
  });

  it('an album item\'s uploadMedia goes to the upload host holding its parts', async () => {
    const { t, e } = await setup();
    await t.send('monshi', post({ message_id: 901, media_group_id: 'GG', caption: 'x', photo: [{ file_id: 'A', file_unique_id: 'a' }] }));
    await t.send('monshi', post({ message_id: 902, media_group_id: 'GG', photo: [{ file_id: 'B', file_unique_id: 'b' }] }));
    const media = (id: string) => ({ _: 'messageMediaPhoto', flags: 1, photo: { _: 'photo', flags: 0, id, access_hash: '9', file_reference: [1], date: 1, sizes: [], dc_id: 1 } });
    e.respond('upload.saveFilePart', OK, OK);
    e.respond('messages.uploadMedia', media('1'), media('2'));
    e.respond('messages.sendMultiMedia', sentReply(e, 1));
    await work(t, Date.now() + ALBUM_WAIT_MS + 1000);
    const c = e.calls;
    expect(c.map((x) => x.method).slice(0, 4)).toEqual(['upload.saveFilePart', 'messages.uploadMedia', 'upload.saveFilePart', 'messages.uploadMedia']);
    expect(c[1].url).toBe(c[0].url);
    expect(c[3].url).toBe(c[2].url);
  });
});

describe('/mirror_debug', () => {
  it('stops at the first way that works, deletes the test message and reports each answer', async () => {
    const { t, e } = await setup();
    e.respond('upload.saveFilePart', OK, OK);
    e.respond('messages.sendMedia', { _: 'rpc_error', error_code: 400, error_message: 'MEDIA_EMPTY' }, sentReply(e, 77));
    e.respond('messages.deleteMessages', { _: 'messages.affectedMessages', pts: 1, pts_count: 1 });
    await t.send('monshi', textUpdate(OWNER, '/mirror_debug hosts'));
    expect(e.methods()).toEqual(['upload.saveFilePart', 'messages.sendMedia', 'upload.saveFilePart', 'messages.sendMedia', 'messages.deleteMessages']);
    const [a1, a2, b1] = e.calls.map(decodeCall);
    expect(a1).toMatchObject({ flags: 3, peer: { _: 'peerUser' }, file_part: 0 });
    expect(a2.peer).toMatchObject({ _: 'inputPeerSelf' });
    expect(b1.flags).toBe(0);
    expect(e.calls[1].url).toBe(e.calls[0].url); // «same upload host»
    expect(UPLOAD_ENDPOINTS).toContain(e.calls[0].url);
    expect(decodeCall(e.calls[4]).id).toEqual([77]);
    const report = ownerTexts(t).at(-1)!;
    expect(report).toContain('❌ A:');
    expect(report).toContain('MEDIA_EMPTY');
    expect(report).toContain('✅ B:');
    expect(report).toContain('پاک شد');
    expect(report).not.toContain('C:');
  });

  it('when nothing works every way is reported, within the call budget', async () => {
    const { t, e } = await setup();
    const fail = { _: 'rpc_error', error_code: 500, error_message: 'INTERNAL_SERVER_ERROR10 part key: 0' };
    e.respond('upload.saveFilePart', ...Array.from({ length: 6 }, () => OK));
    e.respond('messages.sendMedia', ...Array.from({ length: 6 }, () => fail));
    e.respond('messages.uploadMedia', fail);
    await t.send('monshi', textUpdate(OWNER, '/mirror_debug hosts'));
    const report = ownerTexts(t).at(-1)!;
    for (const v of ['A:', 'B:', 'C:', 'D:', 'E:', 'F:']) expect(report).toContain('❌ ' + v);
    expect(report).toContain('uploadMedia ✗');
    expect(report).toContain('هیچ روشی');
    expect(e.calls.filter((c) => c.url === 'https://hasan.eitaa.ir/eitaa/').map((c) => c.method)).toEqual(['upload.saveFilePart', 'messages.sendMedia', 'messages.sendMedia']);
  });
});

describe('/mirror_debug sizes (default)', () => {
  it('runs every size variant, with the real sizes and part splits, and deletes the test messages', async () => {
    const { t, e } = await setup();
    e.respond('upload.saveFilePart', ...Array.from({ length: 20 }, () => OK));
    const lost = { _: 'rpc_error', error_code: 500, error_message: 'INTERNAL_SERVER_ERROR10 part key: 0' };
    e.respond('messages.sendMedia', sentReply(e, 1), () => lost, () => sentReply(e, 3)(), () => lost, () => lost, () => sentReply(e, 6)());
    e.respond('messages.deleteMessages', { _: 'messages.affectedMessages', pts: 1, pts_count: 1 });
    await t.send('monshi', textUpdate(OWNER, '/mirror_debug'));
    const parts = e.calls.filter((c) => c.method === 'upload.saveFilePart').map(decodeCall);
    // A1 1 part of 633 B; A2 1 part of ~220 KB; A3 7 parts of 32 KB; A4 1 part (flags 0); A5 2 uploads
    expect(parts.map((p) => p.bytes.length > 100_000 ? 'big' : p.bytes.length === 32768 ? '32k' : p.bytes.length < 1000 ? 'tiny' : 'rest'))
      .toEqual(['tiny', 'big', '32k', '32k', '32k', '32k', '32k', '32k', 'rest', 'big', 'big', 'big']);
    expect(parts[8].file_part).toBe(6);
    expect(parts[9].flags).toBe(0);
    const big = Buffer.from(parts[1].bytes);
    expect(big[0]).toBe(0xff); expect(big[1]).toBe(0xd8); expect(big.at(-2)).toBe(0xff); expect(big.at(-1)).toBe(0xd9);
    expect(Math.abs(big.length - 220_000)).toBeLessThan(10);
    const report = ownerTexts(t).at(-1)!;
    expect(report).toContain('✅ A1');
    expect(report).toContain('❌ A2');
    expect(report).toContain('✅ A3');
    expect(report).toContain('❌ A4');
    expect(report).toContain('✅ A5');
    expect(report).toContain('try 1:');
    expect(decodeCall(e.calls.at(-1)!).id).toEqual([1, 3, 6]);
  });
});

describe('mirror: media staged in Saved Messages, then forwarded', () => {
  const photo = (id: number) => post({ message_id: id, caption: 'عکس', photo: [{ file_id: 'P' + id, file_unique_id: 'p' + id }] });

  it('drop_author refused → forwarded without it, the owner told once; later posts skip the refused try', async () => {
    const { t, e } = await setup();
    await t.send('monshi', photo(1));
    e.respond('upload.saveFilePart', OK);
    e.respond('messages.sendMedia', sentReply(e, 7000));
    e.respond('messages.forwardMessages', { _: 'rpc_error', error_code: 400, error_message: 'FLAG_NOT_SUPPORTED' }, sentReply(e, 50));
    e.respond('messages.deleteMessages', AFFECTED);
    await work(t);
    const fwds = e.calls.filter((c) => c.method === 'messages.forwardMessages').map(decodeCall);
    expect(fwds.map((f) => f.flags)).toEqual([1 << 11, 0]);
    expect(fwds[0].random_id).toEqual(fwds[1].random_id);
    expect(rows(t)[0]).toMatchObject({ status: 'sent', eitaa_msg_ids: '[50]' });
    expect(ownerTexts(t).filter((x) => x.includes('بدون نام فرستنده'))).toHaveLength(1);
    e.calls.length = 0;
    await t.send('monshi', photo(2));
    e.respond('upload.saveFilePart', OK);
    staged(e, 51);
    await work(t);
    expect(e.calls.filter((c) => c.method === 'messages.forwardMessages').map((c) => decodeCall(c).flags)).toEqual([0]);
    expect(ownerTexts(t).filter((x) => x.includes('بدون نام فرستنده'))).toHaveLength(1);
  });

  it('a network error on the forward is not taken for a flag problem; the next tick forwards the same copy with the same random_id', async () => {
    const { t, e } = await setup();
    await t.send('monshi', photo(1));
    e.respond('upload.saveFilePart', OK);
    e.respond('messages.sendMedia', sentReply(e, 7000));
    await work(t); // forward: no answer → network error
    expect(e.calls.filter((c) => c.method === 'messages.forwardMessages')).toHaveLength(1);
    expect(JSON.parse(rows(t)[0].progress).self_ids).toEqual([7000]);
    const rid = decodeCall(e.calls.at(-1)!).random_id;
    e.calls.length = 0;
    e.respond('messages.forwardMessages', sentReply(e, 60));
    e.respond('messages.deleteMessages', AFFECTED);
    await work(t, Date.now() + 60_000);
    expect(e.methods()).toEqual(['messages.forwardMessages', 'messages.deleteMessages']); // no new upload or staging
    expect(decodeCall(e.calls[0])).toMatchObject({ flags: 1 << 11, id: [7000], random_id: rid });
    expect(rows(t)[0]).toMatchObject({ status: 'sent', eitaa_msg_ids: '[60]' });
  });

  it('the staged copy is gone (MESSAGE_ID_INVALID) → staged again, forwarded with the same random_id', async () => {
    const { t, e } = await setup();
    await t.send('monshi', photo(1));
    e.respond('upload.saveFilePart', OK, OK);
    e.respond('messages.sendMedia', sentReply(e, 7000), sentReply(e, 7100));
    e.respond('messages.forwardMessages', { _: 'rpc_error', error_code: 400, error_message: 'MESSAGE_ID_INVALID' }, sentReply(e, 70));
    e.respond('messages.deleteMessages', AFFECTED);
    await work(t);
    expect(rows(t)[0]).toMatchObject({ status: 'sending', attempts: 1 });
    expect(JSON.parse(rows(t)[0].progress).self_ids).toBeUndefined();
    await work(t, Date.now() + 60_000);
    const fwds = e.calls.filter((c) => c.method === 'messages.forwardMessages').map(decodeCall);
    expect(fwds.map((f) => f.id)).toEqual([[7000], [7100]]);
    expect(fwds[0].random_id).toEqual(fwds[1].random_id);
    expect(rows(t)[0]).toMatchObject({ status: 'sent', eitaa_msg_ids: '[70]' });
  });

  it('a Saved Messages copy that can\'t be deleted only warns', async () => {
    const { t, e } = await setup();
    await t.send('monshi', photo(1));
    e.respond('upload.saveFilePart', OK);
    e.respond('messages.sendMedia', sentReply(e, 7000));
    e.respond('messages.forwardMessages', sentReply(e, 80));
    e.respond('messages.deleteMessages', { _: 'rpc_error', error_code: 400, error_message: 'MESSAGE_DELETE_FORBIDDEN' });
    await work(t);
    expect(rows(t)[0]).toMatchObject({ status: 'sent', eitaa_msg_ids: '[80]' });
    expect(ownerTexts(t).at(-1)).toContain('✅ پست در ایتا منتشر شد');
  });

  it('a text post still goes straight to the channel', async () => {
    const { t, e } = await setup();
    await t.send('monshi', post({ text: 'فقط متن' }));
    e.respond('messages.sendMessage', sentReply(e, 90));
    await work(t);
    expect(e.methods()).toEqual(['messages.sendMessage']);
    expect(decodeCall(e.calls[0]).peer).toMatchObject({ _: 'inputPeerChannel' });
  });
});

// ─── documents to Saved Messages (/eitaa on a document) and /mirror_debug html ─

import { crc32, docMedia, docVariants, zipOne } from '../../src/monshi/mirror/docs';
import { DOC_TESTS, HTML2_TESTS, HTML3_TESTS, storedDocInfo } from '../../src/monshi/mirror/debug';
import { createHash } from 'node:crypto';

let docMid = 50_000;
/** The owner sends a document with the caption /eitaa (a caption command). */
function docWithCaption(fileId: string, fileName: string, mime: string, size = 1000) {
  return {
    update_id: uid++,
    message: {
      message_id: docMid++, date: 1700000000, chat: { id: OWNER.id, type: 'private', first_name: 'Owner' }, from: { id: OWNER.id, is_bot: false, first_name: 'Owner' },
      document: { file_id: fileId, file_unique_id: 'u' + fileId, file_name: fileName, mime_type: mime, file_size: size },
      caption: '/eitaa', caption_entities: [{ type: 'bot_command', offset: 0, length: 6 }],
    },
  };
}

describe('documents: variants and zip', () => {
  it('lists the ways: .html → stated MIME, then .html.txt (Eitaa refuses the name .html); others → MIME ways; never a zip', () => {
    expect(docVariants('page.html', 'text/html').map((v) => [v.mime, v.name, v.upName, !!v.noAttr, !!v.zip])).toEqual([
      ['text/html', 'page.html', 'file.txt', true, false],
      ['text/plain', 'page.html.txt', undefined, false, false],
    ]);
    expect(docVariants('Page.HTM').map((v) => [v.mime, v.name])).toEqual([['text/html', 'Page.HTM'], ['text/plain', 'Page.HTM.txt']]);
    expect(docMedia(docVariants('a.html')[0], {}).attributes).toEqual([]);
    expect(docMedia(docVariants('a.html')[1], {}).attributes).toEqual([{ _: 'documentAttributeFilename', file_name: 'a.html.txt' }]);
    // .txt: «text/plain» is already the stated type, so it isn't tried twice
    expect(docVariants('a.txt').map((v) => [v.mime, v.force, !!v.zip])).toEqual([
      ['text/plain', true, false], ['application/octet-stream', true, false], ['text/plain', false, false],
    ]);
    for (const f of ['x.zip', 'a.pdf', 'b.html', 'noext']) expect(docVariants(f).some((v) => v.zip)).toBe(false);
  });

  it('crc32 and a one-file stored zip', () => {
    expect(crc32(new TextEncoder().encode('123456789'))).toBe(0xcbf43926);
    const data = new TextEncoder().encode('<html>سلام</html>');
    const z = zipOne('صفحه.html', data);
    const v = new DataView(z.buffer);
    expect(v.getUint32(0, true)).toBe(0x04034b50);
    expect(v.getUint32(z.length - 22, true)).toBe(0x06054b50);
    expect(v.getUint32(14, true)).toBe(crc32(data));
    const nameLen = v.getUint16(26, true);
    expect(new TextDecoder().decode(z.subarray(30, 30 + nameLen))).toBe('صفحه.html');
    expect(new TextDecoder().decode(z.subarray(30 + nameLen, 30 + nameLen + data.length))).toBe('<html>سلام</html>');
  });
});

describe('documents to the Eitaa Saved Messages', () => {
  it('a document with the caption /eitaa is queued and sent to Saved Messages as a file with its name — no channel setup needed', async () => {
    const { t, e } = await setup({ configured: false });
    await t.send('monshi', docWithCaption('H1', 'صفحه.html', 'text/html'));
    expect(ownerTexts(t).at(-1)).toContain('در صف ارسال به Saved Messages');
    expect(rows(t)[0]).toMatchObject({ kind: 'saved', status: 'pending', tg_chat_id: OWNER.id });
    e.respond('upload.saveFilePart', OK);
    e.respond('messages.sendMedia', sentReply(e, 333));
    await work(t);
    expect(e.methods()).toEqual(['upload.saveFilePart', 'messages.sendMedia']);
    const part = decodeCall(e.calls[0]);
    expect(part.peer).toMatchObject({ _: 'peerUser', user_id: '69152770' });
    expect(e.calls[1].url).toBe(e.calls[0].url);
    const send = decodeCall(e.calls[1]);
    expect(send.peer).toEqual({ _: 'inputPeerSelf' });
    // .html: the only way Eitaa takes (html2 H4): text/html uploaded as file.txt, no filename attribute; name in the caption
    expect(send.media).toMatchObject({ _: 'inputMediaUploadedDocument', flags: 16, mime_type: 'text/html', attributes: [] });
    expect(send.media.file.name).toBe('file.txt');
    expect(send.message).toBe('📄 صفحه.html');
    expect(rows(t)[0]).toMatchObject({ status: 'sent', eitaa_msg_ids: '[333]' });
    expect(ownerTexts(t).at(-1)).toContain('✅ فایل «صفحه.html» در Saved Messages ایتا ذخیره شد');
    // the queue flag is cleared once nothing is left
    await work(t, Date.now() + 1000);
    expect(one(t.monshiDb, "SELECT value FROM app_state WHERE key = 'mirror_saved_pending'").value).toBe('0');
  });

  it('a refused type falls through to the next way (fresh upload each), remembers what worked for that extension', async () => {
    const { t, e } = await setup({ configured: false });
    await t.send('monshi', docWithCaption('H2', 'a.pdf', 'application/pdf'));
    e.respond('upload.saveFilePart', OK, OK);
    e.respond('messages.sendMedia', { _: 'rpc_error', error_code: 400, error_message: 'MEDIA_INVALID' }, sentReply(e, 5));
    await work(t);
    const sends = e.calls.filter((c) => c.method === 'messages.sendMedia').map(decodeCall);
    expect(sends.map((x) => x.media.mime_type)).toEqual(['application/pdf', 'application/octet-stream']);
    const parts = e.calls.filter((c) => c.method === 'upload.saveFilePart').map(decodeCall);
    expect(parts[0].file_id).not.toBe(parts[1].file_id);
    expect(t.tg.of('getFile')).toHaveLength(1);
    const last = ownerTexts(t).at(-1)!;
    expect(last).toContain('روش موفق: application/octet-stream');
    expect(last).toContain('application/pdf: MEDIA_INVALID');
    // the next .pdf starts with the way that worked
    e.calls.length = 0;
    await t.send('monshi', docWithCaption('H3', 'b.pdf', 'application/pdf'));
    e.respond('upload.saveFilePart', OK);
    e.respond('messages.sendMedia', sentReply(e, 6));
    await work(t, Date.now() + 1000);
    expect(decodeCall(e.calls.find((c) => c.method === 'messages.sendMedia')!).media.mime_type).toBe('application/octet-stream');
  });

  it('no zipped way any more (Eitaa refuses .zip); when every way is refused the owner gets the list', async () => {
    const { t, e } = await setup({ configured: false });
    await t.send('monshi', docWithCaption('H4', 'c.html', 'text/html'));
    const n = docVariants('c.html', 'text/html').length;
    e.respond('upload.saveFilePart', ...Array.from({ length: n }, () => OK));
    e.respond('messages.sendMedia', ...Array.from({ length: n }, () => ({ _: 'rpc_error', error_code: 400, error_message: 'FILE_TYPE_REFUSED' })));
    await work(t);
    const parts = e.calls.filter((c) => c.method === 'upload.saveFilePart').map(decodeCall);
    expect(parts).toHaveLength(n);
    expect(parts.every((x) => Buffer.from(x.bytes).readUInt32LE(0) !== 0x04034b50)).toBe(true);
    expect(rows(t)[0].status).toBe('failed');
    const last = ownerTexts(t).at(-1)!;
    expect(last).toContain('به هیچ روشی قبول نکرد');
    expect(last.split('• ')).toHaveLength(n + 1);
  });

  it('/eitaa as a reply to a document works too; plain /eitaa still shows the connection', async () => {
    const { t } = await setup({ configured: false });
    const u = textUpdate(OWNER, '/eitaa');
    u.message.reply_to_message = { message_id: 777, date: 1, chat: { id: OWNER.id, type: 'private' }, document: { file_id: 'R1', file_unique_id: 'r1', file_name: 'r.pdf', mime_type: 'application/pdf', file_size: 10 } };
    await t.send('monshi', u);
    expect(rows(t)[0]).toMatchObject({ kind: 'saved', tg_message_id: 777 });
    await t.send('monshi', u);
    expect(ownerTexts(t).at(-1)).toContain('قبلاً');
    await t.send('monshi', textUpdate(OWNER, '/eitaa'));
    expect(ownerTexts(t).at(-1)).toContain('ایتا وصل است');
  });

  it('a document over 20 MB is refused right away', async () => {
    const { t } = await setup({ configured: false });
    await t.send('monshi', docWithCaption('B', 'big.zip', 'application/zip', 25 * 1024 * 1024));
    expect(ownerTexts(t).at(-1)).toContain('۲۰ مگابایت');
    expect(rows(t)).toHaveLength(0);
  });

  it('/mirror_debug doc (alias html) runs the control matrix: md5 vs "", plain vs extended part, other types, HTML ways', async () => {
    const { t, e } = await setup({ configured: false });
    const n = DOC_TESTS.length;
    e.respond('upload.saveFilePart', ...Array.from({ length: n }, () => OK));
    const empty = { _: 'rpc_error', error_code: 400, error_message: 'MEDIA_EMPTY16 - ' };
    // D1 (md5 "") refused, every way with a real md5 accepted
    e.respond('messages.sendMedia', empty, ...Array.from({ length: n - 1 }, (_x, i) => sentReply(e, 100 + i)));
    e.respond('messages.deleteMessages', AFFECTED);
    await t.send('monshi', textUpdate(OWNER, '/mirror_debug html'));
    const calls = e.calls.map((c) => [c.method, decodeCall(c)] as const);
    const parts = calls.filter(([m]) => m === 'upload.saveFilePart').map(([, c]) => c);
    const sends = calls.filter(([m]) => m === 'messages.sendMedia').map(([, c]) => c);
    expect(sends).toHaveLength(n);
    expect(sends.every((x) => x.peer._ === 'inputPeerSelf')).toBe(true);
    // D1 md5 "", D2 real md5 of the same bytes; D3 plain 3-field part and no force_file
    expect(sends[0].media.file.md5_checksum).toBe('');
    expect(sends[1].media.file.md5_checksum).toMatch(/^[0-9a-f]{32}$/);
    expect(sends[1].media.file.md5_checksum).toBe(createHash('md5').update(Buffer.from(parts[1].bytes)).digest('hex'));
    expect(parts[2].flags).toBe(0);
    expect(sends[2].media.flags).toBe(0);
    expect(sends[3].media).toMatchObject({ mime_type: 'application/pdf' });
    expect(Buffer.from(parts[3].bytes).subarray(0, 5).toString()).toBe('%PDF-');
    expect(sends[4].media).toMatchObject({ mime_type: 'image/jpeg' });
    expect(parts[6].bytes.length).toBeGreaterThan(20_000);
    expect(sends.map((x) => x.media.attributes[0].file_name)).toContain('test.html.txt');
    expect(Buffer.from(parts[n - 1].bytes).readUInt32LE(0)).toBe(0x04034b50);
    expect(decodeCall(e.calls.at(-1)!).id).toEqual(Array.from({ length: n - 1 }, (_x, i) => 100 + i));
    const report = ownerTexts(t).at(-1)!;
    expect(report).toContain('❌ D1');
    expect(report).toContain('MEDIA_EMPTY16');
    expect(report).toContain('✅ D2');
    expect(report).toContain('✅ D11');
  });

  it('/mirror_debug html2: which name Eitaa checks; real HTML each time, accepted ones are kept for the owner to inspect', async () => {
    const { t, e } = await setup({ configured: false });
    const n = HTML2_TESTS.length;
    e.respond('upload.saveFilePart', ...Array.from({ length: n }, () => OK));
    const empty = { _: 'rpc_error', error_code: 400, error_message: 'MEDIA_EMPTY16 - ' };
    // H1 accepted, the rest refused
    e.respond('messages.sendMedia', sentReply(e, 200), ...Array.from({ length: n - 1 }, () => empty));
    await t.send('monshi', textUpdate(OWNER, '/mirror_debug html2'));
    const calls = e.calls.map((c) => [c.method, decodeCall(c)] as const);
    const parts = calls.filter(([m]) => m === 'upload.saveFilePart').map(([, c]) => c);
    const sends = calls.filter(([m]) => m === 'messages.sendMedia').map(([, c]) => c);
    expect(sends).toHaveLength(n);
    expect(parts.every((x) => Buffer.from(x.bytes).toString().startsWith('<!doctype html>'))).toBe(true);
    // H1: inputFile.name differs from the filename attribute; H2 the reverse; H3 no attribute at all
    expect(sends[0].media.file.name).toBe('file.txt');
    expect(sends[0].media.attributes[0].file_name).toBe('test.html');
    expect(sends[1].media.file.name).toBe('test.html');
    expect(sends[1].media.attributes[0].file_name).toBe('test.txt');
    expect(sends[2].media.file.name).toBe('test.html');
    expect(sends[2].media.attributes).toEqual([]);
    const names = sends.map((x) => x.media.attributes[0]?.file_name);
    for (const f of ['test.HTML', 'test.Html', 'test.html.', 'test.html ', 'test.html\u200f', 'test.html\u200e', 'test.htm', 'test.xhtml', 'test.shtml', 'test.mhtml']) expect(names).toContain(f);
    expect(sends.at(-1)!.media).toMatchObject({ mime_type: 'text/plain', attributes: [{ file_name: 'test.html' }] });
    // nothing deleted: the owner looks at how the accepted file shows up
    expect(e.calls.some((c) => c.method === 'messages.deleteMessages')).toBe(false);
    const report = ownerTexts(t).at(-1)!;
    expect(report).toContain('✅ H1');
    expect(report).toContain('❌ H2');
    expect(report).toContain('Saved Messages ایتا مانده‌اند');
  });

  it('/mirror_debug html3: only inputFile.name varies (no filename attribute, text/html); reports what Eitaa stored; keeps them', async () => {
    const { t, e } = await setup({ configured: false });
    const n = HTML3_TESTS.length;
    e.respond('upload.saveFilePart', ...Array.from({ length: n }, () => OK));
    const stored = (mime: string) => () => {
      const r: any = sentReply(e, 300)();
      const document = { _: 'document', flags: 0, id: '9', access_hash: '9', file_reference: new Uint8Array(0), date: 1, mime_type: mime, size: 140, dc_id: 1, attributes: [] };
      const message = { _: 'message', flags: 2 | (1 << 9), id: 300, peer_id: { _: 'peerUser', user_id: '69152770' }, date: 1, message: '', media: { _: 'messageMediaDocument', flags: 1, document } };
      r.updates.push({ _: 'updateNewMessage', message, pts: 1, pts_count: 1 });
      return r;
    };
    e.respond('messages.sendMedia', stored('text/plain'), stored('text/html'), ...Array.from({ length: n - 2 }, () => ({ _: 'rpc_error', error_code: 400, error_message: 'MEDIA_EMPTY16' })));
    await t.send('monshi', textUpdate(OWNER, '/mirror_debug html3'));
    const sends = e.calls.filter((c) => c.method === 'messages.sendMedia').map(decodeCall);
    expect(sends.map((x) => x.media.file.name)).toEqual(['file.txt', 'file', 'index', 'file.bin', 'file.dat', 'file.xml']);
    expect(sends.every((x) => x.media.mime_type === 'text/html' && x.media.attributes.length === 0)).toBe(true);
    expect(sends.some((x) => /html/i.test(x.media.file.name))).toBe(false);
    expect(e.calls.some((c) => c.method === 'messages.deleteMessages')).toBe(false);
    const report = ownerTexts(t).at(-1)!;
    expect(report).toContain('✅ X0');
    expect(report).toContain('stored mime=text/plain, name=(none)');
    expect(report).toContain('stored mime=text/html');
    expect(report).toContain('❌ X2');
    expect(report).toContain('به‌صورت صفحه (نه کد)');
    expect(storedDocInfo({ _: 'updateShortSentMessage', id: 1 })).toBe('stored document not in the answer');
    expect(storedDocInfo({ _: 'updates', updates: [{ message: { media: { document: { _: 'document', mime_type: 'a/b', attributes: [{ _: 'documentAttributeFilename', file_name: 'x' }] } } } }] })).toContain('name="x"');
  });

  it('/eitaa with an .html: the queue reply and the done notice tell how to open it if it shows as code', async () => {
    const { t, e } = await setup({ configured: false });
    await t.send('monshi', docWithCaption('HH', 'page.html', 'text/html'));
    expect(ownerTexts(t).at(-1)).toContain('ذخیره در دانلودها');
    e.respond('upload.saveFilePart', OK);
    e.respond('messages.sendMedia', sentReply(e, 44));
    await work(t);
    expect(ownerTexts(t).at(-1)).toContain('اسمش را به .html تغییر دهید');
    const { t: t2 } = await setup({ configured: false });
    await t2.send('monshi', docWithCaption('PP', 'x.pdf', 'application/pdf'));
    expect(ownerTexts(t2).at(-1)).not.toContain('ذخیره در دانلودها');
  });

  it('a document upload (saved or mirrored) carries the real md5; a photo keeps ""', async () => {
    const { t, e } = await setup({ configured: false });
    await t.send('monshi', docWithCaption('M1', 'x.pdf', 'application/pdf'));
    e.respond('upload.saveFilePart', OK);
    e.respond('messages.sendMedia', sentReply(e, 1));
    await work(t);
    const sent = decodeCall(e.calls.find((c) => c.method === 'messages.sendMedia')!);
    expect(sent.media.file.md5_checksum).toBe(createHash('md5').update(Buffer.from(new Uint8Array(1000).fill(7))).digest('hex'));
    const { t: t2, e: e2 } = await setup();
    await t2.send('monshi', post({ caption: 'c', photo: [{ file_id: 'P', file_unique_id: 'p' }] }));
    e2.respond('upload.saveFilePart', OK);
    staged(e2, 5);
    await work(t2);
    expect(decodeCall(e2.calls.find((c) => c.method === 'messages.sendMedia')!).media.file.md5_checksum).toBe('');
    const { t: t3, e: e3 } = await setup();
    await t3.send('monshi', post({ caption: 'c', document: { file_id: 'F', file_unique_id: 'f', file_name: 'a.zip' } }));
    e3.respond('upload.saveFilePart', OK);
    staged(e3, 6);
    await work(t3);
    expect(decodeCall(e3.calls.find((c) => c.method === 'messages.sendMedia')!).media.file.md5_checksum).toMatch(/^[0-9a-f]{32}$/);
  });

  it('a channel post with an .html document is mirrored the html2 way (file.txt, no filename attribute), caption unchanged', async () => {
    const { t, e } = await setup();
    await t.send('monshi', post({ caption: 'کپشن پست', document: { file_id: 'HT', file_unique_id: 'ht', file_name: 'page.html', mime_type: 'text/html' } }));
    e.respond('upload.saveFilePart', OK);
    staged(e, 7);
    await work(t);
    const send = decodeCall(e.calls.find((c) => c.method === 'messages.sendMedia')!);
    expect(send.media).toMatchObject({ mime_type: 'text/html', attributes: [] });
    expect(send.media.file.name).toBe('file.txt');
    expect(send.message).toBe('کپشن پست');
  });

  it('/eitaa as a reply keeps the file\'s own caption (with its formatting); the .html name line goes after it', async () => {
    const { t, e } = await setup({ configured: false });
    const u = textUpdate(OWNER, '/eitaa');
    u.message.reply_to_message = {
      message_id: 778, date: 1, chat: { id: OWNER.id, type: 'private' }, caption: 'گزارش مهم', caption_entities: [{ type: 'bold', offset: 0, length: 5 }],
      document: { file_id: 'R2', file_unique_id: 'r2', file_name: 'r.html', mime_type: 'text/html', file_size: 10 },
    };
    await t.send('monshi', u);
    e.respond('upload.saveFilePart', OK);
    e.respond('messages.sendMedia', sentReply(e, 12));
    await work(t);
    const send = decodeCall(e.calls.find((c) => c.method === 'messages.sendMedia')!);
    expect(send.message).toBe('گزارش مهم\n\n📄 r.html');
    expect(send.entities).toEqual([expect.objectContaining({ _: 'messageEntityBold', offset: 0, length: 5 })]);
    // a /eitaa caption itself is not copied; a non-html file gets no name line (Eitaa shows its name)
    const { t: t2, e: e2 } = await setup({ configured: false });
    await t2.send('monshi', docWithCaption('P', 'x.pdf', 'application/pdf'));
    e2.respond('upload.saveFilePart', OK);
    e2.respond('messages.sendMedia', sentReply(e2, 13));
    await work(t2);
    expect(decodeCall(e2.calls.find((c) => c.method === 'messages.sendMedia')!).message).toBe('');
  });

  it('a renamed or zipped fallback is explained to the owner', async () => {
    const { t, e } = await setup({ configured: false });
    await t.send('monshi', docWithCaption('R', 'p.html', 'text/html'));
    const n = docVariants('p.html', 'text/html').findIndex((v) => v.name === 'p.html.txt');
    e.respond('upload.saveFilePart', ...Array.from({ length: n + 1 }, () => OK));
    const empty = { _: 'rpc_error', error_code: 400, error_message: 'MEDIA_EMPTY16' };
    e.respond('messages.sendMedia', ...Array.from({ length: n }, () => empty), sentReply(e, 9));
    await work(t);
    const last = ownerTexts(t).at(-1)!;
    expect(last).toContain('✅ فایل «p.html.txt»');
    expect(last).toContain('با نام «p.html.txt» فرستاده شد');
    expect(rows(t)[0].status).toBe('sent');
  });
});


describe('mirror: a post is only «sent» once the channel shows it', () => {
  const PHOTO = { photo: [{ file_id: 'P', file_unique_id: 'p' }], caption: 'کپشن عکس' };
  const stageOnly = (e: E) => {
    e.respond('upload.saveFilePart', OK);
    e.respond('messages.sendMedia', sentReply(e, 7000));
  };
  const nullForward = (e: E) => e.respond('messages.forwardMessages', { _: 'updates', updates: [], users: [], chats: [], date: 1, seq: 0 });
  /** a whole chain that posts nothing: drop_author forward + plain forward (no message created, history empty), direct media refused */
  const failedChain = (e: E, verifyFirst = false) => {
    if (verifyFirst) e.respond('messages.getHistory', history([]));
    nullForward(e);
    e.respond('messages.getHistory', history([]));
    nullForward(e);
    e.respond('messages.getHistory', history([]));
    e.respond('messages.getMessages', { _: 'rpc_error', error_code: 400, error_message: 'LOCATION_INVALID' });
  };

  it('a forward answered without ids: the channel history is read and its id is recorded; then the staged copy is deleted', async () => {
    const { t, e } = await setup();
    await t.send('monshi', post(PHOTO));
    stageOnly(e);
    nullForward(e);
    e.respond('messages.getHistory', history([chMsg(88, { message: 'کپشن عکس', media: PHOTO_MEDIA })]));
    e.respond('messages.deleteMessages', AFFECTED);
    await work(t);
    expect(rows(t)[0]).toMatchObject({ status: 'sent', eitaa_msg_ids: '[88]' });
    expect(e.methods()).toEqual(['upload.saveFilePart', 'messages.sendMedia', 'messages.forwardMessages', 'messages.getHistory', 'messages.deleteMessages']);
  });

  it('not in the channel: nothing is marked sent, the staged copy is kept, the retry looks again and forwards with a new random_id (never twice)', async () => {
    const { t, e } = await setup();
    await t.send('monshi', post(PHOTO));
    stageOnly(e);
    failedChain(e);
    const t0 = Date.now();
    await work(t, t0);
    expect(rows(t)[0]).toMatchObject({ status: 'sending', attempts: 1, error: 'not confirmed in the channel' });
    expect(e.methods()).not.toContain('messages.deleteMessages');
    expect(e.methods().filter((m) => m === 'messages.forwardMessages')).toHaveLength(2); // drop_author, then plain: the whole chain in one attempt
    const first = decodeCall(e.calls.find((c) => c.method === 'messages.forwardMessages')!);
    await work(t, t0 + 30_000); // backing off: nothing happens
    expect(e.calls.filter((c) => c.method === 'messages.forwardMessages')).toHaveLength(2);
    // retry 1: still absent → forwards the same staged copy again with a new random_id; the answer carries the id now
    e.respond('messages.getHistory', history([]));
    e.respond('messages.forwardMessages', sentReply(e, 91));
    e.respond('messages.deleteMessages', AFFECTED);
    await work(t, t0 + 61_000);
    const fw = e.calls.filter((c) => c.method === 'messages.forwardMessages').map(decodeCall);
    expect(fw).toHaveLength(3);
    expect(fw[2].id).toEqual([7000]);
    expect(fw[2].random_id).not.toEqual(first.random_id);
    expect(rows(t)[0]).toMatchObject({ status: 'sent', eitaa_msg_ids: '[91]' });
    expect(e.methods().filter((m) => m === 'messages.deleteMessages')).toHaveLength(1);
  });

  it('the first try did land late: the retry finds it in the channel and does NOT forward again', async () => {
    const { t, e } = await setup();
    await t.send('monshi', post(PHOTO));
    stageOnly(e);
    failedChain(e);
    const t0 = Date.now();
    await work(t, t0);
    e.respond('messages.getHistory', history([chMsg(120, { message: 'کپشن عکس', media: PHOTO_MEDIA })]));
    e.respond('messages.deleteMessages', AFFECTED);
    await work(t, t0 + 61_000);
    expect(e.calls.filter((c) => c.method === 'messages.forwardMessages')).toHaveLength(2); // none in the retry
    expect(rows(t)[0]).toMatchObject({ status: 'sent', eitaa_msg_ids: '[120]' });
  });

  it('a text post whose send gave no id is verified the same way', async () => {
    const { t, e } = await setup();
    await t.send('monshi', post({ text: 'سلام دنیا' }));
    e.respond('messages.sendMessage', { _: 'updates', updates: [], users: [], chats: [], date: 1, seq: 0 });
    e.respond('messages.getHistory', history([chMsg(33, { message: 'سلام دنیا' })]));
    await work(t);
    expect(rows(t)[0]).toMatchObject({ status: 'sent', eitaa_msg_ids: '[33]' });
  });

  it('gives up after the last try: failed, the owner is told with the snippet and /mirror_post; the staged copy is never deleted', async () => {
    const { t, e } = await setup();
    await t.send('monshi', post({ ...PHOTO, message_id: 715 }));
    stageOnly(e);
    failedChain(e);
    let at = Date.now();
    await work(t, at);
    for (let i = 0; i < 4; i++) {
      at += 6 * 60_000;
      failedChain(e, true);
      await work(t, at);
    }
    expect(rows(t)[0]).toMatchObject({ status: 'failed', attempts: 5 });
    expect(ownerTexts(t).at(-1)).toContain('/mirror_post 715');
    expect(ownerTexts(t).at(-1)).toContain('کپشن عکس');
    expect(e.methods()).not.toContain('messages.deleteMessages');
  });

  it('/mirror_post re-opens a post that was marked sent with no Eitaa id; it is looked up first, then posted once', async () => {
    const { t, e } = await setup();
    await t.send('monshi', post({ ...PHOTO, message_id: 715 }));
    const id = rows(t)[0].id;
    t.monshiDb.sqlite.prepare("UPDATE mirror_posts SET status = 'sent', eitaa_msg_ids = '[null]', progress = ? WHERE id = ?").run(JSON.stringify({ self_ids: [12571], random_id: '5', eitaa: EITAA_CH.id }), id);
    await t.send('monshi', textUpdate(OWNER, '/mirror_post 715'));
    expect(rows(t)[0]).toMatchObject({ status: 'sending', eitaa_msg_ids: null });
    // not in the channel → uploaded again from Telegram (the old staged copy is not trusted), forwarded, id recorded
    e.respond('messages.getHistory', history([]));
    e.respond('upload.saveFilePart', OK);
    staged(e, 777);
    await work(t);
    expect(e.methods()[0]).toBe('messages.getHistory');
    expect(rows(t)[0]).toMatchObject({ status: 'sent', eitaa_msg_ids: '[777]' });
    // a post that does have its id is left alone
    await t.send('monshi', textUpdate(OWNER, '/mirror_post 715'));
    expect(ownerTexts(t).at(-1)).toContain('قبلاً در ایتا منتشر شده');
  });

  it('recovery uses a NEW random_id and a fresh fwd_at; a forward that again answers without an id is never saved as sent', async () => {
    const { t, e } = await setup();
    await t.send('monshi', post({ ...PHOTO, message_id: 715 }));
    const id = rows(t)[0].id;
    t.monshiDb.sqlite.prepare("UPDATE mirror_posts SET status = 'sent', eitaa_msg_ids = '[null]', progress = ? WHERE id = ?").run(JSON.stringify({ self_ids: [12571], random_id: 'OLD', eitaa: EITAA_CH.id }), id);
    await t.send('monshi', textUpdate(OWNER, '/mirror_post 715'));
    expect(JSON.parse(rows(t)[0].progress).random_id).not.toBe('OLD');
    e.respond('messages.getHistory', history([]));
    e.respond('upload.saveFilePart', OK);
    e.respond('messages.sendMedia', sentReply(e, 7100));
    nullForward(e);
    const t0 = Date.now();
    await work(t, t0);
    const r = rows(t)[0];
    expect(r.status).toBe('sending'); // never 'sent' with null ids
    expect(r.eitaa_msg_ids).toBeNull();
    const prog = JSON.parse(r.progress);
    expect(prog).toMatchObject({ unconf: true, self_ids: [7100] });
    expect(prog.fwd_at).toBeGreaterThan(Math.floor(t0 / 1000) - 100); // fresh, not the stale one from the first attempt
    const fw = decodeCall(e.calls.find((c) => c.method === 'messages.forwardMessages')!);
    expect(fw.random_id).toEqual([prog.random_id]);
    expect(fw.random_id).not.toContain('OLD');
  });

  it('forward ignored by Eitaa → plain forward, then direct sendMedia of the staged media; the way that worked is tried first next time', async () => {
    const { t, e } = await setup();
    await t.send('monshi', post(PHOTO));
    stageOnly(e);
    nullForward(e);
    e.respond('messages.getHistory', history([]));
    nullForward(e);
    e.respond('messages.getHistory', history([]));
    const photo = { _: 'photo', flags: 0, id: '11', access_hash: '22', file_reference: new Uint8Array([1, 2, 3]), date: 1, sizes: [], dc_id: 2 };
    e.respond('messages.getMessages', { _: 'messages.messages', messages: [{ _: 'message', flags: 1 << 9, id: 7000, peer_id: { _: 'peerUser', user_id: '69152770' }, date: 1, message: 'کپشن عکس', media: { _: 'messageMediaPhoto', flags: 1, photo } }], chats: [], users: [] });
    e.respond('messages.sendMedia', sentReply(e, 640));
    e.respond('messages.deleteMessages', AFFECTED);
    await work(t);
    expect(rows(t)[0]).toMatchObject({ status: 'sent', eitaa_msg_ids: '[640]' });
    expect(e.methods()).toEqual(['upload.saveFilePart', 'messages.sendMedia', 'messages.forwardMessages', 'messages.getHistory', 'messages.forwardMessages', 'messages.getHistory',
      'messages.getMessages', 'messages.sendMedia', 'messages.deleteMessages']);
    const direct = decodeCall(e.calls.at(-2)!);
    expect(direct.peer).toMatchObject({ _: 'inputPeerChannel' });
    expect(direct.media).toMatchObject({ _: 'inputMediaPhoto', id: { id: '11', access_hash: '22' } });
    expect(direct.message).toBe('کپشن عکس');
    // the next photo starts with the way that worked
    e.calls.length = 0;
    await t.send('monshi', post({ ...PHOTO, caption: 'دوم' }));
    e.respond('upload.saveFilePart', OK);
    e.respond('messages.sendMedia', sentReply(e, 7010));
    e.respond('messages.getMessages', { _: 'messages.messages', messages: [{ _: 'message', flags: 1 << 9, id: 7010, peer_id: { _: 'peerUser', user_id: '69152770' }, date: 1, message: 'دوم', media: { _: 'messageMediaPhoto', flags: 1, photo } }], chats: [], users: [] });
    e.respond('messages.sendMedia', sentReply(e, 641));
    e.respond('messages.deleteMessages', AFFECTED);
    await work(t);
    expect(e.methods()).toEqual(['upload.saveFilePart', 'messages.sendMedia', 'messages.getMessages', 'messages.sendMedia', 'messages.deleteMessages']);
    expect(rows(t)[1]).toMatchObject({ status: 'sent', eitaa_msg_ids: '[641]' });
  });

  it('/mirror_debug fwd: stages a test photo, tries A/B/C against the channel, reports each and deletes what landed', async () => {
    const { t, e } = await setup();
    e.respond('upload.saveFilePart', OK);
    e.respond('messages.sendMedia', sentReply(e, 7000));
    nullForward(e);
    e.respond('messages.getHistory', history([]));
    e.respond('messages.forwardMessages', sentReply(e, 450));
    e.respond('channels.deleteMessages', AFFECTED);
    const photo = { _: 'photo', flags: 0, id: '11', access_hash: '22', file_reference: new Uint8Array([1]), date: 1, sizes: [], dc_id: 2 };
    e.respond('messages.getMessages', { _: 'messages.messages', messages: [{ _: 'message', flags: 1 << 9, id: 7000, peer_id: { _: 'peerUser', user_id: '69152770' }, date: 1, message: '', media: { _: 'messageMediaPhoto', flags: 1, photo } }], chats: [], users: [] });
    e.respond('messages.sendMedia', { _: 'updates', updates: [], users: [], chats: [], date: 1, seq: 0 });
    e.respond('messages.getHistory', history([]));
    e.respond('messages.deleteMessages', AFFECTED);
    await t.send('monshi', textUpdate(OWNER, '/mirror_debug fwd'));
    const out = ownerTexts(t).at(-1)!;
    expect(out).toContain('❌ A: forwardMessages + drop_author');
    expect(out).toContain('NOTHING in the channel');
    expect(out).toContain('✅ B: forwardMessages (with author)');
    expect(out).toContain('POSTED');
    expect(out).toContain('❌ C: sendMedia');
    expect(e.methods()).toContain('channels.deleteMessages');
    expect(e.methods().at(-1)).toBe('messages.deleteMessages');
  });
});
