// GET /api/votd?day=<1-366>
// Today's Verse of the Day from YouVersion (the same curated verse Bible.com shows),
// with its text in the chosen translation. Needs a free YouVersion Platform app key in
// Netlify as YOUVERSION_APP_KEY. Optional YOUVERSION_BIBLE_ID picks the translation
// (111 = NIV, the one Bible.com shows; 59 = ESV); if that Bible isn't enabled for the key, the
// next ones in the list are tried.
const API = 'https://api.youversion.com/v1';
const FALLBACK_BIBLES = ['111', '1', '12']; // NIV, KJV, ASV
const NAMES = { 111: 'NIV', 59: 'ESV', 1: 'KJV', 12: 'ASV', 206: 'WEB' };

const json = (body, status = 200, cache = 'no-store') =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', 'cache-control': cache } });

const ENT = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', rsquo: '’', lsquo: '‘', rdquo: '”', ldquo: '“', mdash: '—', ndash: '–', hellip: '…' };
const decode = s => s.replace(/&(#x?[0-9a-f]+|\w+);/gi, (m, e) => e[0] === '#' ? String.fromCodePoint(e[1].toLowerCase() === 'x' ? parseInt(e.slice(2), 16) : +e.slice(1)) : (ENT[e.toLowerCase()] ?? m));
// Passage content comes back as HTML; keep the words, drop verse numbers and footnotes.
const plain = html => decode(String(html || '')
  .replace(/<(sup|span)[^>]*class="[^"]*(verse-num|v|note|fn|f)[^"]*"[^>]*>[\s\S]*?<\/\1>/gi, ' ')
  .replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();

export default async (req) => {
  const KEY = process.env.YOUVERSION_APP_KEY;
  if (!KEY) return json({ error: 'not_configured' }, 200, 'no-store');

  // Only for signed-in Day Book users, so others can't spend the app key's quota.
  const SUPABASE_URL = process.env.SUPABASE_URL, ANON = process.env.SUPABASE_ANON_KEY;
  const auth = req.headers.get('authorization') || '';
  if (!auth.startsWith('Bearer ') || !SUPABASE_URL) return json({ error: 'Not signed in.' }, 401);
  const who = await fetch(`${SUPABASE_URL}/auth/v1/user`, { headers: { apikey: ANON, Authorization: auth } });
  if (!who.ok) return json({ error: 'Not signed in.' }, 401);

  const day = Math.min(366, Math.max(1, parseInt(new URL(req.url).searchParams.get('day'), 10) || 1));
  const headers = { 'X-YVP-App-Key': KEY, accept: 'application/json' };
  try {
    const v = await fetch(`${API}/verse_of_the_days/${day}`, { headers, signal: AbortSignal.timeout(6000) });
    if (v.status === 401 || v.status === 403) return json({ error: 'YouVersion did not accept the app key. Check YOUVERSION_APP_KEY in Netlify and redeploy.' }, 502);
    if (!v.ok) return json({ error: `YouVersion answered ${v.status} for the verse of the day.` }, 502);
    const { passage_id } = await v.json();
    if (!passage_id) return json({ error: 'No verse of the day returned.' }, 502);

    const tries = [...new Set([process.env.YOUVERSION_BIBLE_ID, ...FALLBACK_BIBLES].filter(Boolean).map(String))];
    for (const id of tries) {
      const p = await fetch(`${API}/bibles/${encodeURIComponent(id)}/passages/${encodeURIComponent(passage_id)}`, { headers, signal: AbortSignal.timeout(6000) });
      if (!p.ok) continue; // that translation isn't enabled for this key; try the next
      const body = await p.json();
      const text = plain(body.content);
      if (!text) continue;
      return json({ day, passage_id, reference: body.reference || passage_id, text, version: NAMES[id] || '', bible_id: id }, 200, 'private, max-age=21600');
    }
    return json({ error: `today's verse is ${passage_id}, but no Bible translation is turned on for this app key yet. In the YouVersion Platform, open Bible Licenses and add at least one translation (for example KJV or NIV), then refresh.` }, 502);
  } catch (e) {
    return json({ error: e.name === 'TimeoutError' ? 'YouVersion took too long to answer.' : String(e.message || e).slice(0, 200) }, 502);
  }
};
