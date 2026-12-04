# Omnexx Edge Quota Proxy (`omnexx-free`)

Serves zero-config free trial seats (`npx omnexx`) while keeping all upstream Groq, Mistral, and frontier planner API keys strictly server-side.

## Secrets and settings (never commit raw keys)

- `GROQ_KEYS`: comma-separated Groq API keys (e.g. 14-key pool)
- `MISTRAL_KEYS`: comma-separated Mistral API keys (e.g. 15-key pool); micro traffic spills here when every Groq key is rate-limited
- `PLANNER_KEY`: frontier planner key (optional)
- `TRIAL_SECRET`: HMAC secret for anonymous trial tokens. **Set it in production**: without it, any header value (or IP) names a seat, so seats can be minted or borrowed freely.
- `MAX_TRIAL_SEATS`: default `10`
- `MICRO_DAILY_TOKENS`: default `100000`
- `PLANNER_DAILY_TOKENS`: default `10000`
- `TRIAL_TOKENS_PER_IP`: trial tokens one client IP may mint per UTC day, default `3`
- `SEAT_RPM`: requests per minute per seat, default `30`

## Routes

| route                       | what it does                                                                             |
| --------------------------- | ---------------------------------------------------------------------------------------- |
| `GET /v1/models`            | the two virtual models (`omnexx-micro`, `omnexx-planner`)                                |
| `POST /v1/trial`            | mints `otk_<id>.<sig>` (201), or `TRIAL_TOKENS_EXHAUSTED` (429) / `TRIAL_DISABLED` (503) |
| `GET /v1/quota`             | the seat's remaining quota; never takes a seat or spends tokens                          |
| `POST /v1/chat/completions` | the metered call; every other route is a 404                                             |

The token goes in `Authorization: Bearer` (or `x-omnexx-trial-token`). `omnexx providers add omnexx-free` (and first run's "free") gets one and stores it 0600. `omnexx providers test omnexx-free` prints what is left today.

## Response headers

- `x-omnexx-quota-{micro,planner}-{limit,remaining}` and `x-omnexx-quota-reset` (ISO, next UTC midnight) on every seat response. Remaining counts the call just made, except on streams, where headers go out before usage is known.
- `retry-after` on every 429: real seconds until a key frees up, the RPM window slides, or the day resets.
- `x-omnexx-upstream` (`groq`, `mistral` or `planner`), `x-omnexx-spillover` (keys skipped as rate-limited or rejected), and `x-omnexx-spilled-from` when micro fell back to Mistral.

## Fairness

Each seat has daily caps, a per-minute request window, and `max_tokens` clamped to what it has left. A rate-limited key cools down for the upstream's `Retry-After`; a rejected key (401/403) is parked for an hour. Streams are passed through live and still metered, using the usage chunk the proxy requests or a length estimate.

State is per isolate (in memory): one proxy per env per isolate, so caps hold across requests. A multi-region deploy would need a Durable Object for exact global caps.

## Deploy (Cloudflare Workers)

```bash
wrangler secret put GROQ_KEYS
wrangler secret put MISTRAL_KEYS
wrangler secret put PLANNER_KEY
wrangler secret put TRIAL_SECRET
wrangler deploy infra/quota-proxy/worker.ts --name omnexx-quota-proxy
```
