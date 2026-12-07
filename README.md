# video.dliu.com

A small, serverless video site. The owner uploads videos after signing in with Microsoft 365. Anyone can watch them. Any video can be embedded in other sites, such as blog.dliu.com.

The docs at [video.dliu.com/docs](https://video.dliu.com/docs) have tabs for the architecture, running costs, security (including a live penetration test), testing and the API.
The API tab, [/docs#api](https://video.dliu.com/docs#api), shows people the ten Microsoft-token endpoints, their
permissions and the upload flow in plain words, with flows, numbers, tables and a chart; the old `/docs/api` URL answers
301 to it. The full reference for tools and agents, with request/response fields and the direct-to-S3 multipart
workflow, is [/docs/api.md](https://video.dliu.com/docs/api.md).
The Health tab, [/docs#health](https://video.dliu.com/docs#health), shows with a tier diagram (Architecture style), flows, numbers, a table and a chart how
[status.dliu.com](https://status.dliu.com) tests the site as an anonymous guest every 15 minutes (hourly from mainland China); [/docs/health.md](https://video.dliu.com/docs/health.md) is the
full technical version (every URL, status code and marker) for machines.

## How it works

```mermaid
flowchart LR
  viewer[Browser] --> cf[CloudFront<br>video.dliu.com]
  cf -->|pages, /embed/*| site[(S3 site bucket)]
  cf -->|/v/*, /t/*, /h/*, /data/*| videos[(S3 video bucket)]
  cf -->|/api/*, /auth/*| fn[Lambda function URL]
  fn --> videos
  fn --> ssm[SSM parameters]
  owner[Owner's browser] -->|presigned multipart PUT| videos
  fn -->|one-time schedule, 2 h| sched[EventBridge Scheduler]
  sched --> fn
  fn -->|CreateJob| mc[MediaConvert]
  mc -->|HLS to h/| videos
  mc -->|job finished event| fn
```

- **Streaming versions.** MediaConvert turns each upload into HLS in 1080p, 720p, 480p and 360p, never larger than the file. It starts once the file has stayed unchanged for 2 hours, because a video is often replaced several times while being edited; each replacement restarts the wait and cancels a running job. Until the versions are ready, and in browsers that can't play HLS, viewers get the original file. MP4 (H.264/AAC) plays everywhere; WebM, MOV, M4V and OGV are also accepted. CloudFront serves byte ranges, so seeking works. The owner sees the conversion status on the watch page, with **Convert now** and **Retry**. Guests don't see it. To cap the MediaConvert bill, videos longer than 6 hours aren't converted, each job is clipped to the declared length plus a minute, and at most 12 hours of video is converted per UTC day (about $32); past that the conversion fails with a message and **Retry** works the next day.
- **Player.** [Plyr](https://github.com/sampotts/plyr) controls with [hls.js](https://github.com/video-dev/hls.js). Both are self-hosted in `web/vendor/` and loaded only when a video is shown. The ⚙ menu has Quality (Auto shows the level it is playing, for example "Auto (720p)"), Speed and Download (the original file). hls.js keeps 30 to 60 seconds downloaded ahead, the same in every browser. Auto never picks more pixels than the player shows. When the connection gets faster, Auto switches up within about 6 to 12 seconds: every 2 seconds the player checks whether the video buffered ahead is worse than what Auto would now pick, and if so keeps only the next segment and downloads the rest again in the better quality. Otherwise hls.js would first play everything already buffered in the lower quality, up to a minute. hls.js already does this itself when the player gets bigger (full screen). Safari on iPhone uses its own HLS player, which picks the quality itself.
- **Uploads go straight from the browser to S3** using presigned multipart URLs. Parts are at least 16 MiB, four upload in parallel, and failed parts are retried. The browser also reads the duration and size and grabs a thumbnail frame.
- **There is no database.** `meta/index.json` in the video bucket is the source of truth and is updated with conditional writes. The Lambda publishes `data/catalog.json` (the list of videos) and `data/videos/<id>.json` (one per video). Pages read these through CloudFront.
- **`/sitemap.xml` is generated.** Each time the catalog is published (upload, edit, conversion, delete), the Lambda also writes `sitemap.xml` to the video bucket (`no-cache`), served at the site root. It lists the home page, `/docs` and every video's watch page `/<id>` with its last change. It leaves out the embed player (served `noindex`), `/upload`, sign-in, the API, `/health`, the Markdown references, redirects and media files. `web/robots.txt` allows crawling and points at it. `make sitemap` (`scripts/publish-sitemap.js`) rewrites it from `meta/index.json` by hand.
- **`/content-catalog.json` is the safe title feed for Traffic.** It contains only `version`, `site`, `generated` and public `items` with `type`, stable `id`, `title` and canonical `url`. Publication, edits and deletion regenerate it alongside the homepage catalog; `make catalog` initializes or rebuilds it. No unfinished uploads, owner metadata or media/storage paths are included. Analytics remain private in Traffic; Video displays no public counts.
- **Chinese / English.** The `文/A` switch at the end of the header (the shared `dl-language` markup) changes every page, the player menu and the docs. The choice is saved in the browser (`video-language` in localStorage); otherwise any `zh-*` browser language shows Chinese. `web/i18n.js` translates static text from `data-zh` attributes and scripts use `t('中文', 'English')`. Video titles and descriptions are shown as written. `/docs/api.md` (for agents) stays English.
- Every video is listed on the home page and can be watched or embedded by anyone with its link.
- **Sign-in** uses Entra OIDC with PKCE, the same as traffic-monitor. Only accounts in the root domain (`@dliu.com`) can manage videos.
- Page views are logged by the shared traffic-monitor visitor function and geo origin request policy.
- **Video analytics are private in Traffic; Video shows no public counts.** Watch and embed pages asynchronously load Traffic's `dlt()` helper through `/analytics.js`; the player never waits for it. One playback session starts on the first play request (including an autoplay attempt), and resuming/replaying or switching qualities keeps that session. The player supplies real elapsed watch seconds, play/pause/seek/end and replay events, playback rate, mute/volume, fullscreen and captions. Pauses, buffering and seek jumps add no watch time; ten seconds at 2× speed counts ten seconds, not twenty. Traffic derives watched timeline buckets and completion and handles transport, deduplication, bots, storage and reports. QoE includes first-frame startup, rebuffer count/time, actual hls.js quality switches/bitrate and fixed error classes, never raw messages or storage URLs. Native HLS cannot expose its selected bitrate. Source is `watch`, `dliu-embed` or `external-embed`; embedding context is reduced to origin only, empty when unavailable. Traffic may privately correlate visits using its signed visitor cookie, a partitioned cookie for external iframes or collector-observed IP; Video reads no identity cookies and never fingerprints. Playback and measurement work without cookies. Recent private reports are provisional; known bots are excluded and newly classified bots disappear after processing. The old `/t/v` history remains in Traffic, but new loaded players report only through the helper. No video database, public counter, session recording, keystroke or form collection is added. Blocked requests or an abruptly closed browser can lose reports; metrics are estimates, not proof of attention.

### Costs

Nothing runs while nobody is using the site, and there is no fixed monthly fee. There are no servers, load balancers, NAT gateways, databases or WAF.

| Resource | You pay for |
| --- | --- |
| S3 | Storage (Intelligent-Tiering for videos) and requests |
| CloudFront | Data transfer and requests. The free tier includes 1 TB and 10M requests per month. |
| Lambda | Invocations. Only page loads by the owner, API calls and conversions use it. |
| MediaConvert | About $0.05 per minute of video for the four streaming qualities (Basic tier, single pass), only when a file is converted |
| EventBridge Scheduler and rules | One schedule per upload; 14 million free invocations a month. MediaConvert events are free. |
| API Gateway HTTP API (optional) | Requests to the Microsoft-token API; no fixed monthly charge |
| CloudWatch Logs | A few KB a month. Every log group is kept for 3 months (90 days), including the owner-action audit log. |
| SSM Parameter Store | Standard parameters, which are free |
| Route 53, ACM | Covered by the existing hosted zone; public certificates are free |

When idle, the only cost is video storage. See [/docs#cost](https://video.dliu.com/docs#cost) for prices and examples.

## Layout

| Path | What |
| --- | --- |
| `lib/video-stack.ts` | The CDK stack |
| `lambda/api/` | API and sign-in Lambda (`index.js` routes, `videos.js` upload/edit/delete, `streaming.js` MediaConvert conversion, `store.js` S3 data, `auth.js` Entra, `presign.js` SigV4) |
| `functions/pages.js` | CloudFront Function for clean URLs (`/<id>`, `/embed/<id>`, `/upload`, `/docs`; `/docs/api` and `/docs/health` answer 301 to `/docs#api` and `/docs#health`) |
| `web/` | Static pages: home, watch, upload, embed, and docs (`i18n.js` Chinese / English) (`docs.js` content, `diagram.js` diagram kit from traffic-monitor, the Health and API tabs in `docs.html` for people, `docs/health.md` and `docs/api.md` their technical versions). `player.js` is the shared player |
| `web/vendor/` | Plyr and hls.js with their version in the file names, copied from `node_modules` by `make vendor` (`scripts/vendor.js`) and committed |
| `config/site.json` | Subdomain, sites allowed to embed, upload size cap |
| `scripts/set-secrets.sh` | Stores the Entra app credentials in SSM |

## Setup

Requirements: the root `dliu.com` stack (exports `MainDomain`, `MainHostedZoneId`) and traffic-monitor (exports `TrafficVisitorFunctionArn`, `TrafficGeoOriginRequestPolicyId`) must already be deployed in eu-west-1.

1. In the Microsoft Entra app registration, add the **Web** redirect URI `https://video.dliu.com/auth/callback`, and create a client secret. Optionally, set *Enterprise applications → (the app) → Assignment required = Yes* and assign only the people who may upload. The app itself only checks that the account is in the root domain.
2. Store the app credentials (prompts for the client ID and client secret; the secret is not echoed):

   ```sh
   make set-secrets
   ```

   They go to SSM as `/video/entra-client-id` and `/video/entra-client-secret` (SecureString). Run it again any time to rotate the secret.
   The tenant ID is not stored per app: the Lambda reads the shared `/dliu/entra-tenant-id` parameter from the
   [dliu-com/audit](https://github.com/dliu-com/audit) stack, which must be deployed first.
3. Install and deploy:

   ```sh
   make install
   make deploy      # runs the unit tests first
   make outputs
   make smoke       # end-to-end test against the live site
   make sitemap     # write /sitemap.xml now (the Lambda keeps it current after that)
   ```

Then open https://video.dliu.com, choose **Sign in**, and upload.

Until the first video is uploaded, `/data/catalog.json` doesn't exist (CloudFront returns 403) and the home page shows an empty list.

## Microsoft-issued API access

The optional API uses Microsoft-issued access tokens for the shared **dliu API** Entra resource, not the
Video website's app registration. **Authentication is required:** configure your requester using the
[Auth API documentation](https://auth.dliu.com/docs/api), the canonical guide for credential lookup,
token acquisition, storage, expiry/renewal and authenticated request setup.
Website sign-in, session cookies, public playback and embeddings stay unchanged. No API tokens are created by Video.

An API Gateway HTTP API validates Microsoft's access-token signature, tenant-specific v2 issuer, audience,
expiry and the route's delegated scope. The Lambda accepts this identity only from the configured gateway,
requires the approved client application's `azp` and the Microsoft-issued shared `api.access` user role, and
never falls back to a browser cookie on this entry point. The website API still requires its session and
same-origin checks. Arbitrary headers cannot supply gateway identity.

### Entra configuration

1. On the shared **dliu API** registration, request v2 access tokens (`api.requestedAccessTokenVersion: 2`).
   Define admin-consent-only delegated scopes `video.read`, `video.write` and `video.delete`.
2. Use the shared user-only app role **dliu API user** (value `api.access`), common to the Video, Files, Blog
   and Trip planner APIs. It grants no operation by itself: every route still needs its exact `video.*` scope.
   On **Enterprise applications > dliu API**, enable **Assignment required** and assign only approved
   `dliu.com` users to this role. Do not assign guests. The former `video.access` role is not accepted.
   Manage access there, not in a local email/user allowlist. On Entra Free, assign users individually.
3. Use the shared resource/client configuration from the [Auth API documentation](https://auth.dliu.com/docs/api).
   The deploy reads two shared non-secret **String** parameters in eu-west-1, owned by the
   [dliu-com/audit](https://github.com/dliu-com/audit) stack (Video keeps no copies):

   | Parameter | Used as |
   | --- | --- |
   | `/dliu/entra-tenant-id` | The Entra directory ID (issuer and `tid`) |
   | `/dliu/api-app-id` | The shared dliu API application/client ID (a GUID, without `api://`), used as the token audience. The same shared dliu API application/client ID is also the only approved SPA `azp` |

4. Set `microsoftApi` to `true` in `config/site.json`, deploy the whole Video stack, and obtain
   `MicrosoftApiUrl` from `make outputs`. Keep the flag enabled on subsequent deployments.
   The CDK entry point is opt-in; this checkout now enables the managed API after approval.

The shared Auth configuration, SSM values and live deployment must be completed before use.
An unconfigured checkout must keep `microsoftApi: false` until those prerequisites and deployment are explicitly approved.
Authenticated standard-user gateway success remains unverified.

Use the **MicrosoftApiUrl** endpoint for bearer requests, not `https://video.dliu.com/api/*`:
CloudFront's existing origin access control signs the website's requests with AWS IAM credentials.
The new gateway invokes the same Lambda directly with AWS-scoped invoke permission. It has no
unauthenticated default route, sign-in callback or logout route. There is no public managed API
hostname until deployment; initially use the AWS-generated endpoint from that output.

| API routes | Required delegated scope |
| --- | --- |
| `GET /api/me`, `GET /api/videos` | `video.read` |
| `POST /api/uploads`, `/api/uploads/parts`, `/api/uploads/complete`, `/api/uploads/abort` | `video.write` |
| `POST /api/videos/update`, `POST /api/videos/poster` | `video.write` |
| `POST /api/videos/delete` | `video.delete` |

### Video request examples

These examples assume credentials and an authenticated requester configured per the
[Auth API documentation](https://auth.dliu.com/docs/api). With Node.js 22+ and `npm ci`, run from this checkout:

```bash
export VIDEO_API_URL='https://<api-id>.execute-api.eu-west-1.amazonaws.com' # MicrosoftApiUrl
node scripts/api-client.js GET /api/me
node scripts/api-client.js GET /api/videos
```

For changes, Video requires `video.write` or `video.delete` as appropriate; use a route above,
for example `node scripts/api-client.js POST /api/videos/update '{"id":"<video-id>","title":"Updated title"}'`.

A `401` requires checking the endpoint and requester setup using the Auth API documentation.
A `403` requires checking the approved SPA client, assigned-user `api.access` role and route scope;
`video.write` alone does not grant `video.delete`. There is no fallback to website cookies.
The API enforces the scopes Microsoft actually issued. Video provides no token-management or refresh endpoint.
This configuration is for users, not unattended application credentials; app-only access needs a
separate explicit authorization design.

Managed Video code does not cache raw Microsoft bearer tokens in application-global state, persist
them in S3/SSM or log bearer headers/full request events across Lambda invocations. Reused AWS clients,
website configuration and public signing keys are separate caches, not API-token caches.
Request-local values and warm-runtime memory may remain until garbage collection; no forensic
zeroization is promised. Website sign-in, playback and embeds are unchanged.

The API accepts only the single client configured in `/dliu/api-app-id`. Tokens come only from
Central Microsoft sign-in at auth.dliu.com; `scripts/api-client.js` has no sign-in of its own.

### Optional live smoke test

Only with explicit approval for a live upload/edit/delete test, after requester setup per the
[Auth API documentation](https://auth.dliu.com/docs/api) and Video deployment are complete,
set `VIDEO_API_URL` to `MicrosoftApiUrl` and use all three Video scopes, then run:

```sh
node scripts/smoke-test.js --microsoft
```

This creates and deletes its own throwaway video and consumes one video ID. It does not read the
website client secret. S3 uploads still use temporary AWS-presigned URLs; video bytes never pass
through API Gateway. This is not a read-only authentication check.

## Video IDs

A video's ID is its upload date in UK time plus a two-digit number for that day, and its page is `https://video.dliu.com/<id>`:

An optional **Recording date** can be entered on upload or edited on the watch page. It is a calendar date, independent of upload time: for example, a video uploaded in 2026 can have been recorded on 6 December 2021. Watch pages label both dates; home cards prefer the recording date when known. Clearing the field means unknown. Changing it never changes the URL, upload timestamp or catalog ordering, and replacing the file preserves it. The API field is `recordedOn` (`YYYY-MM-DD`, null if unknown).

- `video.dliu.com/2026102700` is the first video uploaded on 27 October 2026.
- `video.dliu.com/2026102701` is the second.

Each upload reserves its number with a conditional write (`pending/<id>.json`, `If-None-Match: *`), so simultaneous uploads get different numbers. Once a video has been published, its number is never reused, even after the video is deleted. `meta/index.json` records the highest number used each day. This matters because video files are cached for a year and embeds must never switch to a different video. A cancelled upload frees its number. The limit is 100 videos a day.

The owner can replace a video's file from its page (**Replace video file**, which opens `/upload?replace=<id>`). The video keeps its number, title, description and embeds; optionally the thumbnail too. The new file goes to `v/<id>-<version>.<ext>`, a key the year-long cache has never seen, then `meta/index.json` and `data/videos/<id>.json` point at it, and the old file is deleted and invalidated in CloudFront. Starting another replacement cancels an unfinished one. `make smoke` uses up one number on each day it runs.

## Embedding

On a video's page, choose **Embed**, pick the options, and copy the HTML. It looks like this:

```html
<iframe src="https://video.dliu.com/embed/2026102700"
  title="Video title"
  style="width:100%;aspect-ratio:16/9;border:0"
  allow="autoplay; fullscreen; picture-in-picture" allowfullscreen loading="lazy"></iframe>
```

Query parameters for `/embed/<id>`:

| Parameter | Effect |
| --- | --- |
| `t=<seconds>` | Start at this time (`start` also works) |
| `autoplay=1` | Start playing straight away. Browsers only allow this when muted, so it also mutes. |
| `muted=1` | Start muted |
| `loop=1` | Loop |

The embed player may be framed by **any HTTPS site** (`config/site.json` → `embedAncestors: ["https:"]`). Anyone can embed a public video, and those plays consume this site's bandwidth. Only the dedicated `/embed/<id>` player allows external framing; all other pages refuse it. On WordPress, paste the iframe into a **Custom HTML** block, not a generic URL Embed block, and use **View → Preview in new tab** to test playback. The inline Custom HTML preview uses a sandbox without `allow-same-origin`: its opaque origin cannot pass an HTTPS-only `frame-ancestors` check, even though the full-page preview works. Do not remove the framing restriction just to accommodate that editor sandbox.

If the embedding site has its own Content Security Policy, it needs `frame-src https://video.dliu.com`.

## Caching and CDN clearing

CloudFront serves from all edge locations (price class All) over HTTP/2 and HTTP/3.

| Bucket and path | Kept at the edge | How a change is cleared |
| --- | --- | --- |
| Video bucket `v/*` (video files) | Up to a year (`public, max-age=31536000, immutable`) | Never overwritten: a replacement gets a new versioned key. Replace and delete invalidate the old paths from the Lambda. |
| Video bucket `t/*` (posters) | Up to a year (same header) | Every poster has a versioned key. Delete invalidates `/t/<id>-*`. |
| Video bucket `h/*` (streaming versions) | Up to a year (CloudFront adds `public, max-age=31536000, immutable`; MediaConvert can't set it) | Every conversion writes a new folder `h/<id>-<version>/`. Replace and delete remove the folder and invalidate `/h/<id>-*` if it was published. |
| Video bucket `data/*` (catalog and video details) | Revalidated with S3 on every request (`no-cache`) | Nothing to clear. Replace and delete also invalidate the video's details. |
| Site bucket (pages, scripts, styles) | Revalidated on every request (`no-cache`, set by the deploy) | Nothing to clear. |
| Site bucket `vendor/*` (Plyr, hls.js) | Up to a year (`immutable`) | The version is in the file name; an upgrade adds new files. |
| `/api/*`, `/auth/*` | Never cached | Not applicable. |

There is no automatic clearing (S3 EventBridge → invalidation Lambda), on purpose. All of the dliu.com sites use that pattern only for buckets whose edge-cached objects can change outside a deploy without an invalidation. Here, the only edge-cached objects are video files and posters. The app never rewrites them under the same key, and it already invalidates the paths it removes. A rule would mostly fire for new uploads, which were never cached, and would spend invalidation paths from the 1,000 free each month that all the sites share. The other prefixes are no-cache, and `meta/` and `pending/` aren't served.

Change videos through the website or the API, not the S3 console. A file overwritten in place under the same key would stay in CloudFront and in viewers' browsers for up to a year, because of the `immutable` header. Clearing CloudFront couldn't fix the browser copies.

## Testing

```sh
make test     # unit tests (Jest): API, auth, presigner, CloudFront Function, stack
make synth
make diff
make smoke    # end-to-end against the deployed site
make pentest  # live security tests against the deployed site
```

`make pentest` (`scripts/pentest.sh`) runs about 136 curl/openssl checks against https://video.dliu.com: every route without, with forged and with unsigned sessions, the managed API with bad tokens, the OIDC sign-in, traversal, hidden files, XSS, cache deception, CORS, TLS and headers. With AWS credentials it also checks the Lambda URL and `*.cloudfront.net` directly, the concurrency cap and throttle, and presigned poster URLs (wrong type, expired). It prints a Markdown table and exits non-zero on any failure. The results and the threat model are on the Security tab of `/docs`.

`make smoke` (`scripts/smoke-test.js`) uploads a throwaway 20 MiB video in two parts straight to S3. It then checks CORS, publishing, byte-range serving, the poster, the catalog, the embed headers and editing, and deletes the video. It signs a 10-minute owner session with the key derived from the client secret in SSM, so it needs AWS credentials that can read `/video/*`. Use `node scripts/smoke-test.js --keep` to leave the video in place for a look in the browser.

## Health checks

[status.dliu.com](https://status.dliu.com) checks the site every 15 minutes as an anonymous guest, following the
dliu.com health contract (dliu-com/status `HEALTH.md`):

- **Guest checks**: public GET/HEAD requests with an expected status, content type and marker, listed in
  `web/docs/health.md` (pages, the video list, the watch and embed players, the sign-in redirect, and the two API locks
  answering 401).
- **`GET /health`** (`lambda/api/health.js`): no sign-in, read only. One S3 `HeadObject` of `data/catalog.json` and the
  sign-in settings from SSM (already cached 5 minutes). It answers `application/health+json`, 200 for pass/warn and 503
  for fail, with `output` limited to `slow`, `timeout` or `read failed`. The CloudFront `health` behavior forwards no
  cookies, headers or query string and caches the reply for 60 s, and the handler answers before it reads any request
  data.
- The `/docs#health` Health tab (people: a tier diagram, flows, big numbers with icons, a plain-words table and a chart, no technical details;
  a machine-readable link under the heading;
  the old `/docs/health` URL answers 301 to it) and `/docs/health.md` (machines, every detail, served as
  `text/markdown; charset=utf-8`) must stay in sync; `test/health.test.js` fails if the function keys or chart counts
  drift from the Markdown, if the tab loses its flows or gains technical details (status codes, `<code>`, `<details>`,
  URLs), or if `/health` starts reading request data. `test/api-docs.test.js` applies the same rules
  (`test/human-docs.js`) to the API tab and checks its endpoints and chart against `lambda/api/routes.json`.

## Traffic monitoring

The site is registered in traffic-monitor as `video` (`config/sites.json` there, with the distribution ID in its local distributions file). Page views appear on traffic.dliu.com with the other sites. If the distribution is ever replaced, update the ID there and redeploy traffic-monitor.

## Notes

- Deleting a video removes its file, thumbnail and details and invalidates them in CloudFront. Existing embeds stop working.
- Unfinished multipart uploads are aborted by S3 after 2 days. Pending upload records expire after 7 days.
- The video bucket is retained if the stack is deleted. The site bucket is not.
- The site uses a light theme only and adapts from small phones to wide screens, including notches (safe areas) and landscape phones.
- The shared dliu.com look (header with the video logo, buttons, sign-in button, colours, footer with the DL logo) comes from `https://files.dliu.com/dliu.com/ui/v1/dl.css`, and the docs pages and diagrams from `dl-docs.css` beside it ([dliu-com/shared-resources](https://github.com/dliu-com/shared-resources), instructions at https://files.dliu.com/dliu.com/README.md). Every page loads it before `web/style.css`, which holds only video-specific styles and uses its `--dl-*` colours. The CSP allows only `https://files.dliu.com/dliu.com/ui/` for styles and `https://files.dliu.com/dliu.com/` for images; no shared scripts.
- When the code, prices or security checks change, update `web/docs.js`.
