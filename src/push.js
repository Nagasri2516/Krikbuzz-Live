// Web Push wicket alerts: delivered by the browser's push service even when the tab is closed.
import * as webpush from 'web-push';

const PUSH_HOSTS = /(^|\.)(googleapis\.com|push\.services\.mozilla\.com|push\.apple\.com|notify\.windows\.com)$/;

/** Only real push services, so a subscription cannot be used to make the server call arbitrary URLs. */
export function validSubscription(sub) {
  try {
    const url = new URL(sub.endpoint);
    return url.protocol === 'https:' && PUSH_HOSTS.test(url.hostname) && typeof sub.keys?.p256dh === 'string' && typeof sub.keys?.auth === 'string' && JSON.stringify(sub).length < 2000;
  } catch { return false; }
}

export async function createPush({ store, env }) {
  let keys = env.VAPID_PUBLIC_KEY && env.VAPID_PRIVATE_KEY ? { publicKey: env.VAPID_PUBLIC_KEY, privateKey: env.VAPID_PRIVATE_KEY } : null;
  if (!keys) { // generate once and keep in the database, so push needs no setup
    await store.run('INSERT INTO settings(name,value) VALUES(?,?) ON CONFLICT(name) DO NOTHING', ['vapid', JSON.stringify(webpush.generateVAPIDKeys())]);
    keys = JSON.parse((await store.get('SELECT value FROM settings WHERE name=?', ['vapid'])).value);
  }
  webpush.setVapidDetails(`mailto:${env.ADMIN_EMAIL || 'admin@example.com'}`, keys.publicKey, keys.privateKey);

  return {
    publicKey: keys.publicKey,
    async subscribe(sub) {
      await store.run('INSERT INTO push_subscriptions(endpoint,data) VALUES(?,?) ON CONFLICT(endpoint) DO UPDATE SET data=excluded.data', [sub.endpoint, JSON.stringify(sub)]);
    },
    async unsubscribe(endpoint) {
      await store.run('DELETE FROM push_subscriptions WHERE endpoint=?', [String(endpoint)]);
    },
    async wicket(ball, match) {
      const rows = await store.all('SELECT endpoint,data FROM push_subscriptions LIMIT 5000');
      const payload = JSON.stringify({ title: `Wicket! ${ball.out_batter} is out`, body: `${ball.commentary} ${match.batting} ${match.runs}/${match.wickets} (${match.overs})` });
      for (let i = 0; i < rows.length; i += 100) {
        await Promise.all(rows.slice(i, i + 100).map(row =>
          webpush.sendNotification(JSON.parse(row.data), payload, { TTL: 60, timeout: 5000 }).catch(e => {
            if (e.statusCode === 404 || e.statusCode === 410) return store.run('DELETE FROM push_subscriptions WHERE endpoint=?', [row.endpoint]);
          })));
      }
    },
  };
}
