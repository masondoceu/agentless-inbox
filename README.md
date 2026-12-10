<div align="center">
  <h1>Agentless Inbox</h1>
  <p><em>A self-hosted email client running entirely on Cloudflare Workers.</em></p>
</div>

Agentless Inbox is a fork of Cloudflare's [Agentic Inbox](https://github.com/cloudflare/agentic-inbox), without the agentic part.

The goal is to keep the email client and its Cloudflare-native architecture while removing AI agents, automated drafts, MCP server and their associated dependencies.

> [!NOTE]
> This fork is under initial development. AI-related components inherited from upstream have not yet been removed. The original setup instructions and requirements still apply to the current code.

## Features

- Send and receive emails through your own Cloudflare account
- Rich text composition, replies, forwarding, and conversation threading
- Folder organization, search, and attachments
- Multiple mailboxes, each backed by its own Durable Object with SQLite storage
- Cloudflare R2 for attachment storage
- Cloudflare Access authentication

## Stack

- **Frontend:** React 19, React Router v7, Tailwind CSS, Zustand, TipTap, `@cloudflare/kumo`
- **Backend:** Hono, Cloudflare Workers, Durable Objects (SQLite), R2, Email Routing, Email Service
- **Auth:** Cloudflare Access JWT validation

## Getting started

```bash
npm install
npm run dev
```

For the current deployment and configuration instructions, refer to the [upstream documentation](https://github.com/cloudflare/agentic-inbox#how-to-setup). Deployment instructions specific to Agentless Inbox will be updated as the initial development progresses.

## Prerequisites

- A Cloudflare account with a domain
- [Cloudflare Email Routing](https://developers.cloudflare.com/email-routing/) for receiving email
- [Cloudflare Email Service](https://developers.cloudflare.com/email-service/) for sending email
- [Cloudflare Access](https://developers.cloudflare.com/cloudflare-one/policies/access/) for deployed environments

The current upstream code also requires Workers AI until the AI-related components are removed.

## How to setup

**Important**: Clicking the 'Deploy to Cloudflare' button is only one part of the setup. You must follow the **After deploying** steps as well. For a full step-by-step guide with screenshots, refer to this comment: 
https://github.com/cloudflare/agentic-inbox/issues/4#issuecomment-4269118513

### To set up

1. Deploy to Cloudflare. The deploy flow will automatically provision R2 and Durable Objects You'll be prompted for **DOMAINS**, which is the domain (yourdomain.com) you want to receive emails for (email@yourdomain.com).

     [![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/masondoceu/agentless-inbox)

2. **Configure Cloudflare Access** -- Enable [one-click Cloudflare Access](https://developers.cloudflare.com/changelog/post/2025-10-03-one-click-access-for-workers/) on your Worker under Settings > Domains & Routes. The modal will show your `POLICY_AUD` and `TEAM_DOMAIN` values. `TEAM_DOMAIN` can be either your Access team URL or the full `.../cdn-cgi/access/certs` URL. **You must set these as secrets for your Worker.**
3. **Set up Email Routing** -- In the Cloudflare dashboard, go to your domain > Email Routing and create a catch-all rule that forwards to this Worker
4. **Enable Email Service** -- The worker needs the `send_email` binding to send outbound emails. See [Email Service docs](https://developers.cloudflare.com/email-routing/email-workers/send-email-workers/)
5. **Create a mailbox** -- Visit your deployed app and create a mailbox for any address on your domain (e.g. `hello@example.com`)

## Security

The inherited authorization model allows any user who passes the shared Cloudflare Access policy to access all mailboxes, including through the inherited MCP endpoint. Mailbox storage isolation does not provide per-mailbox authorization. Only grant access to trusted users until mailbox-level permissions are implemented.

## Credits

Based on [Agentic Inbox](https://github.com/cloudflare/agentic-inbox), originally developed by Cloudflare.

## License

Apache 2.0 — see [LICENSE](LICENSE).
