# Omnexx Edge Quota Proxy (`omnexx-free`)

Serves zero-config free trial seats (`npx omnexx`) while keeping all upstream Groq, Mistral, and frontier planner API keys strictly server-side.

## Secrets (Never commit raw keys)
- `GROQ_KEYS`: comma-separated Groq API keys (e.g. 14-key pool)
- `MISTRAL_KEYS`: comma-separated Mistral API keys (e.g. 15-key pool)
- `PLANNER_KEY`: frontier planner key (optional)
- `MAX_TRIAL_SEATS`: default `10`
- `MICRO_DAILY_TOKENS`: default `100000`
- `PLANNER_DAILY_TOKENS`: default `10000`

## Deploy (Cloudflare Workers)
```bash
wrangler secret put GROQ_KEYS
wrangler secret put MISTRAL_KEYS
wrangler secret put PLANNER_KEY
wrangler deploy infra/quota-proxy/worker.ts --name omnexx-quota-proxy
```
