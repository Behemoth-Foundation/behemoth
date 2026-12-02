# Notifications

**Settings → Notifications** decides who hears about what, and how.

## Channels — how a message reaches people

| Type | What you need |
| --- | --- |
| Email | An SMTP server (Gmail, Microsoft 365, Amazon SES, Postmark, Mailgun…) — set once under **Email server (SMTP)** |
| Slack | An incoming webhook URL |
| Microsoft Teams | A "Workflows" webhook URL (the message is an Adaptive Card) |
| Discord | A webhook URL |
| Telegram | A bot token and a chat id |
| ntfy | A topic on ntfy.sh or your own ntfy server — free phone push |
| Pushover | An app key and a user key |
| SMS | A Twilio account SID, token and numbers |
| Webhook | Any URL; each message is signed the [Standard Webhooks](https://www.standardwebhooks.com/) way (`webhook-id`, `webhook-timestamp`, `webhook-signature`) |

**Add channel**, fill in the fields, then **Test**. Secret fields
(tokens, passwords, webhook URLs) are encrypted in the database and never
shown again — only "set".

- **Shared channels** are made by admins and can be used by any rule.
- **Personal channels**: anyone can add their own email, ntfy, Pushover or
  Telegram channel. Their addresses must be public `https` — a personal
  channel can't make Behemoth call something on the server's private network.

## Rules — what goes where

A rule picks **events** (or all of them), a **lowest severity**, one or more
channels, and how to deliver:

- **Instant** — as it happens;
- **Daily** or **weekly digest** — one message with everything, at the hour
  (and weekday) set under **Repeats and digests**.

Events include SOC alerts and incidents, uptime monitors going down / up,
certificates expiring, backups done / failed / tested, deploys and jobs
finishing, updates, a sign-in from a new address, and agents going offline
or coming back.

## Not noisy

- The same thing (for example the same alert rule and address, or the same
  monitor) goes to a channel at most once per repeat window (**Repeats and digests**).
- Each channel has a rate limit; held-back messages are counted, and the next
  message says how many.
- **Quiet hours** (server time): anything below *critical* waits until they
  end. Critical always goes straight through.

## Delivery and retries

Messages go through an outbox: tried at once, then after 30 seconds,
2 minutes, 10 minutes and 1 hour. After that they're marked *failed* and
listed under **Recent**, with the error. The outbox is kept for 30 days.
