# Personal Relay

This single-owner Cloudflare Worker uses D1, Cloudflare Tunnel and an optional Firebase service account. It shares the T3 Connect environment protocol. The existing official mode keeps its Clerk configuration. The personal mode uses its own HTTPS origin and key.

The Worker is a trusted broker. Anyone with its master key can sign in as the owner. Use a dedicated, high-entropy key, protect the Worker account, and enable device approval on sensitive hosts. Ordinary app traffic goes to the host's tunnel. This Worker does not provide hosted account enrollment, T3 Chat, webhook forwarding or storage, APNs, or Live Activities.

## Deployment

Use a Cloudflare zone with active DNS and TLS. Run these commands from this directory using a recent Node.js and Wrangler 4.

```sh
npx wrangler@4 login
npx wrangler@4 d1 create personal-relay
cp wrangler.example.toml wrangler.toml
```

Edit the ignored `wrangler.toml`. Use the returned database ID and the account and zone IDs from Cloudflare. Match the custom domain to `RELAY_URL`, an HTTPS origin without a path. Set `TUNNEL_DOMAIN` to the zone apex, such as `example.com`, so generated hosts have one label under the zone and fit Universal SSL. List the exact trusted web origins in `ALLOWED_ORIGINS`, separated by commas. Keep `t3code://app` for the desktop app. A local web origin needs its exact port.

```sh
for migration in sessions environments tunnels push
do
  npx wrangler@4 d1 execute personal-relay --remote --file="$migration.sql" || exit 1
done
npx wrangler@4 deploy --dry-run
npx wrangler@4 deploy
npx wrangler@4 secret put CF_API_TOKEN
npx wrangler@4 secret put RELAY_MASTER_KEY
node -e 'console.log(JSON.stringify(require("node:crypto").generateKeyPairSync("ed25519").privateKey.export({format:"jwk"})))' | npx wrangler@4 secret put RELAY_PRIVATE_KEY
```

Use a dedicated Cloudflare API token scoped to Tunnel edit for the account and DNS edit for the zone. Generate the master key in a password manager with at least 32 random bytes, encoded as hex. Keep it for signing in. The signing key is generated once. Changing it requires relinking hosts. Keep all secrets out of app builds, URLs, source files and logs.

Check `https://relay.example.com/health` for `{"ok":true,"service":"relay"}`. Use the real domain. Check sign-in and environment discovery separately. Health alone does not exercise credentials, D1 or Tunnel permissions. Monitor Worker CPU, requests and D1 usage against the current free plan limits.

## Linking and recovery

1. On a host running this version, run `t3 connect --relay https://relay.example.com`. Enter the master key at the hidden prompt. For automation inject `T3CODE_RELAY_TOKEN` just for this command through a secret manager.
2. On another client, choose **Use a personal relay** in **Settings → Sharing & access** or the mobile account screen. Enter the same origin and key. Verify the host appears and connects.
3. Before moving a host between relays, unlink it in the original mode or run `t3 connect unlink`. Run `t3 connect` to use the configured official service. Signing out of a client switches that client back and leaves other clients and host links in place.

Sessions last 30 days. Web and desktop keep the session for the window. Mobile uses secure storage. D1 stores refresh token hashes. Sign out while online to revoke the session. If a device is lost or the key leaks, rotate the master key and run `npx wrangler@4 d1 execute personal-relay --remote --command="DELETE FROM personal_sessions"` to revoke all relay sessions. Also revoke existing environment sessions on the affected hosts. Unlink hosts before deleting the Worker or database so it can remove managed DNS records and tunnels.

## Android notifications

The current fork APK keeps the official Firebase project for official mode. Personal push requires an Android build configured for your own Firebase project and a matching service account with permission to send FCM HTTP v1 messages. Register the app under its actual Android package name. Supply that project's Android client configuration at build time and set the service account only on the Worker.

```sh
npx wrangler@4 secret put FCM_SERVICE_ACCOUNT < /secure/path/service-account.json
```

Sign in again after adding or changing the Firebase project. Leave the secret unset to use remote connections without personal push. The Worker sends a wake signal. The app retrieves the activity from the environment.
