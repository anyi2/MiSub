# Managed Subscription Compatibility

This document records the managed-traffic subscription response contract and the current client acceptance scope. It deliberately distinguishes protocol-level support from hands-on verification with a particular app version.

## Response contract

For Profiles with an enabled managed traffic account, MiSub builds the standard response metadata from the latest D1 aggregate:

- `Subscription-Userinfo: upload=<bytes>; download=<bytes>; total=<bytes>; expire=<unix-seconds>`
- `Profile-Update-Interval: <hours>`

The fields in `Subscription-Userinfo` are byte counts; `expire` is a Unix timestamp in seconds. A zero `total` means unlimited. A zero `expire` means no configured expiry. The parameters are separated by semicolon + space (`; `) for compatibility with clients whose parsers split on that exact pattern. `Profile-Update-Interval` is emitted independently of usage values. If upload, download, total, and expiry are all zero, MiSub omits `Subscription-Userinfo` rather than sending an all-zero header.

Managed traffic responses must be dynamic. After format/template/cache headers are assembled, MiSub applies:

- `Cache-Control: no-store, no-cache, must-revalidate`
- `CDN-Cache-Control: no-store`
- `Pragma: no-cache`
- `Expires: 0`

This applies to plain node exports, Base64 subscriptions, built-in format output, locally rendered Clash YAML templates, the MiSub-generated 302 response in external-converter mode, and the final Base64 fallback. The 302 itself is marked no-store, but the third-party converter's final response is outside MiSub's control and may not carry managed metadata. It prevents MiSub responses from preserving old traffic values. It does not force clients to refresh; each client still decides when to fetch the subscription again.

## Client compatibility matrix

| Client / ecosystem | Metadata behavior | Acceptance status |
|---|---|---|
| Shadowrocket | Reads `Subscription-Userinfo` on subscription fetch; the user has verified that refreshing the production subscription updates displayed usage. | **Production manual test passed** for the ShanDun-De / test Profile. Automatic refresh timing remains a client-side setting. |
| Clash Verge Rev | Its documentation specifies `Subscription-Userinfo` for usage/expiry display and `Profile-Update-Interval` in hours. The docs say the response headers are generally expected when the request User-Agent contains `clash`. MiSub does not gate the managed headers by User-Agent. | **Protocol-level match; app-version smoke test pending.** See https://www.clashverge.dev/guide/url_schemes.html |
| sing-box ecosystem | The sing-box subscription model in the published client library reads usage and expiry from `subscription-userinfo`. This describes subscription-aware clients; it does not mean the bare sing-box core has a profile dashboard. | **Protocol-level evidence; target GUI smoke test pending.** See https://pub.dev/documentation/sing_box/latest/sing_box/SingBoxSubscription-class.html |
| v2rayNG | Current source captures `Subscription-Userinfo` from subscription response headers and stores parsed usage metadata on successful updates. | **Source-level evidence; app-version smoke test pending.** See https://github.com/2dust/v2rayNG/blob/master/V2rayNG/app/src/main/java/com/v2ray/ang/handler/AngConfigManager.kt |

Do not infer that every client supports automatic background refresh or that all clients refresh at the same cadence. `Profile-Update-Interval` is a hint in hours for clients that implement it; it is not a server push channel and does not create an iOS background task.

## Manual acceptance procedure

Use a real managed Profile subscription URL in a secure local shell. Do not paste or commit the URL, token, or full response body into GitHub issues.

1. Fetch the subscription using a Shadowrocket-like User-Agent, a Clash User-Agent, and a sing-box User-Agent. Capture headers only.
2. For direct MiSub responses, verify HTTP 200 and `Profile-Update-Interval`. Verify `Subscription-Userinfo` when at least one usage, quota, or expiry value is non-zero; its omission is expected when all four values are zero.
3. Verify all four no-cache headers above. Confirm the reported upload/download values match the Profile traffic panel within the Agent reporting interval.
4. Repeat after new traffic has been reported. The returned values must change without requiring a VPS Agent restart.
5. Refresh each target app's subscription and compare its displayed usage/expiry to the Profile panel.

Example header-only check (replace the placeholder locally; never commit the actual URL):

```bash
SUB_URL='https://<misub-host>/<private-subscription-path>'
for UA in 'Shadowrocket' 'clash-verge/v2' 'sing-box'; do
  echo "===== User-Agent: $UA ====="
  curl -fsS -D - -o /dev/null -A "$UA" "$SUB_URL" \
    | grep -iE '^(HTTP/|subscription-userinfo:|profile-update-interval:|cache-control:|cdn-cache-control:|pragma:|expires:)'
done
unset SUB_URL
```

## Non-goals for this phase

- No server-push traffic updates to client apps.
- No promise that Shadowrocket, Clash, or sing-box refreshes every 15 seconds.
- No automatic node blocking when a quota is exhausted.
- No change to Agent polling intervals, Xray configuration, firewall rules, or VPS state.
- When an external-converter mode returns a 302 redirect, the final response is generated by the third-party converter; MiSub cannot guarantee that managed metadata survives that redirect. Use built-in output or a direct MiSub response path when client-side usage metadata is required.
- No production deployment as part of this compatibility test change.
