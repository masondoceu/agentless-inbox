<div align="center">
  <h1>Agentless Inbox</h1>
  <p><em>A self-hosted email client running entirely on Cloudflare Workers.</em></p>
</div>

## Features

- Send and receive emails through your own Cloudflare account
- Rich text composition, manual drafts, replies, forwarding, and conversation threading
- Folder organization, search, and attachments
- Multiple mailboxes, each backed by its own Durable Object with SQLite storage
- Cloudflare R2 for attachment storage
- Cloudflare Access authentication

## Stack

- **Frontend:** React 19, React Router v7, Tailwind CSS, Zustand, TipTap, `@cloudflare/kumo`
- **Backend:** Hono, Cloudflare Workers, Durable Objects (SQLite), R2, Email Routing, Email Service
- **Auth:** Cloudflare Access JWT validation

## Getting started

With Node.js 20 or newer:

```bash
npm ci
npm run dev
```

The development server uses local SQLite and R2 storage and skips Cloudflare Access validation. The `EMAIL` binding in `wrangler.jsonc` is configured for remote sending. To work without a Cloudflare account or simulate sending locally, set `send_email[0].remote` to `false` before starting the server. [Cloudflare local email sending docs](https://developers.cloudflare.com/email-service/observability/local-development/sending/)

Run `npm run typecheck` and `npm run build` to validate the project locally.

## Prerequisites

- A Cloudflare account with a domain
- [Cloudflare Email Routing](https://developers.cloudflare.com/email-routing/) for receiving email
- [Cloudflare Email Service](https://developers.cloudflare.com/email-service/) for sending email
- [Cloudflare Access](https://developers.cloudflare.com/cloudflare-one/policies/access/) for deployed environments

## Deployment setup

1. Deploy to Cloudflare and set `DOMAINS` to the domains you want to receive mail for, separated by commas. To restrict mailbox creation and inbound recipients to specific addresses, set `EMAIL_ADDRESSES` in `wrangler.jsonc`.

     [![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/masondoceu/agentless-inbox)

2. Configure Cloudflare Access for the Worker URL. Set `POLICY_AUD` to the Access application audience and `TEAM_DOMAIN` to the Access team URL or the full `.../cdn-cgi/access/certs` URL. The deployed app requires both variables. [Cloudflare Access for Workers](https://developers.cloudflare.com/workers/configuration/cloudflare-access/)
3. In Email Routing, create a catch-all rule that sends incoming mail to this Worker.
4. Enable Email Service sending for your domain so the Worker's `EMAIL` binding can send mail. [Cloudflare Email Service setup](https://developers.cloudflare.com/email-service/get-started/send-emails/)
5. Open the app and create a mailbox for an address on your domain, such as `hello@example.com`.

## Security

Anyone admitted by the shared Cloudflare Access policy can access every mailbox. Grant access only to users you trust with all mailbox data.

## Credits

Based on [Agentic Inbox](https://github.com/cloudflare/agentic-inbox), originally developed by Cloudflare.

## License

Apache 2.0 — see [LICENSE](LICENSE).
