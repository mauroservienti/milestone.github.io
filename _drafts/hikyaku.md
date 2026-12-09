---
layout: post
title: "Introducing Hikyaku: ServiceControl notifications, delivered to Zapier and webhooks"
author: Mauro Servienti
synopsis: "ServicePulse tells us when a message fails, as long as someone is looking at it. Hikyaku forwards ServiceControl's integration events to Zapier and to any webhook, so failures, stopped heartbeats and failing custom checks reach people where they already are."
header_image: /img/posts/hikyaku/header.jpg
related:
- 2026-10-24-seven-emails-duplicate-messages.md
- 2023-02-07-outbox-what-and-why.md
- 2026-11-26-idempotency-deep-dive.md
- 2024-04-09-service-control-ghost-endpoints.md
tags:
- nservicebus
- messaging
- distributed-systems
---

A message fails, lands in the error queue, and ServicePulse shows it. That's great, as long as someone is looking at ServicePulse. Most of the time, people would rather hear about it where they already are: a chat channel, an incident tool, a ticket, a text message at 3 AM. Well, maybe not that last one.

ServiceControl already has what's needed: it publishes [integration events](https://docs.particular.net/servicecontrol/contracts) when something it monitors changes state, and anyone can subscribe to them. What's missing is the subscriber. Every team ends up writing its own: an NServiceBus endpoint that handles `MessageFailed` and calls some API. It's a small project, until it has to deal with secrets, retries, duplicates, and a ServicePulse bulk retry that produces three thousand events in a minute.

So, I built that subscriber once: Hikyaku (飛脚, the Edo-period courier who ran messages between cities).

> Full disclosure: I work at Particular Software, the company behind ServiceControl. Hikyaku is a side project of mine, not an official Particular product.

## What it is

Hikyaku is a small service that runs next to ServiceControl, on the same transport. It subscribes to ServiceControl's integration events and forwards them to destinations, filtered by rules. Administrators configure destinations and rules in a web UI, or through an HTTP API.

In v1, a destination is either:

- **a Zapier catch hook,** from which a Zap can reach Slack, Teams, PagerDuty, email, a spreadsheet, or any of the thousands of services Zapier connects to;
- **a generic webhook,** which receives the same JSON, optionally signed, with static headers for things like API keys.

And a rule says which events go to which destination:

- **Event types,** for example `MessageFailed` and `HeartbeatStopped`.
- **Endpoint name,** exact or a pattern such as `Sales.*`.
- **Minimum severity:** every event has one, `error`, `warning`, `resolved` or `info`, so "warnings and errors only" is a rule.

"Failures from `Sales.*` go to the on-call Zap, heartbeats go to the ops channel" is two rules.

![Hikyaku's rules page: failures and resolutions from Sales endpoints and stopped heartbeats go to a webhook, failing custom checks from Billing endpoints go to a Zap](/img/posts/hikyaku/rules.png){:class="img-fluid mx-auto d-block"}

## What it delivers

Every ServiceControl integration event is supported: failed messages and their retries, resolutions and edits, archived and restored messages, stopped and restored heartbeats, failing and passing custom checks.

Zapier works best with flat JSON, so the payload is flat, and fields that don't apply are left out:

```json
{
  "schemaVersion": 1,
  "notificationId": "0b7e…",
  "eventType": "MessageFailed",
  "severity": "error",
  "occurredAt": "2026-12-03T09:41:12Z",
  "title": "Sales.PlaceOrder failed in Sales.Endpoint",
  "endpointName": "Sales.Endpoint",
  "host": "sales-01",
  "messageType": "Sales.PlaceOrder",
  "failedMessageId": "8b9c…",
  "exceptionType": "System.TimeoutException",
  "servicePulseUrl": "https://servicepulse.example.com/#/messages/8b9c…",
  "source": "hikyaku"
}
```

The `title` is ready to show as is, and `servicePulseUrl` points to the right ServicePulse page: the failed message, the endpoint's heartbeats, the custom checks. One click from the notification to the details.

Setting up a destination comes with a test button. It sends a sample notification, marked `"test": true`, and shows what the destination answered. It's also the easiest way to give Zapier a sample to map fields from, before the first real failure.

![A webhook destination in Hikyaku: the URL, the signing secret and the API key header are masked, and the test notification was delivered with HTTP 200](/img/posts/hikyaku/destination-test.png){:class="img-fluid mx-auto d-block"}

## Safe by default

A tool that takes URLs from administrators and calls them from inside the network, carrying data about failures, has to be careful. Hikyaku is:

- **No message bodies or headers leave the system.** Ever. Exception messages can contain business data, so they're forwarded only to destinations that opt in. Exception types, endpoints and message types are always included.
- **Secrets are write-only.** Webhook URLs, Zapier hooks included, are secrets: anyone who knows one can post to it. Hikyaku encrypts them, and the API and UI never show them again, only a masked form such as `https://hooks.zapier.com/hooks/catch/****/****/`.
- **Outbound calls are guarded.** Hikyaku refuses to call private, loopback and cloud metadata addresses, checked when connecting, so DNS tricks don't get around it. Receivers on the internal network can be allowed explicitly. Zapier destinations can only call Zapier.
- **Requests can be verified.** Webhooks can have a signing secret: each request then carries an HMAC signature and a timestamp, so receivers can tell it came from Hikyaku and reject replays.
- **Changes are audited.** Every change to destinations and rules is recorded with the user who made it and which fields changed, never their values.

## It feels like ServiceControl

I didn't want Hikyaku to be one more thing to learn, so it reuses what's already there:

- **Transport settings:** the same transport types and connection strings ServiceControl uses. In v1: RabbitMQ, Azure Service Bus and SQL Server, plus the Learning transport for development.
- **Sign-in:** the same identity provider and roles as ServicePulse: readers look, writers edit, admins create and delete. Hikyaku reads the identity provider settings from ServiceControl, and its UI signs in as ServicePulse does, so the only change is adding Hikyaku's sign-in URLs to ServicePulse's existing app registration.
- **Storage:** SQL Server or PostgreSQL, with the NServiceBus outbox. On the SQL Server transport, Hikyaku's tables can live in the transport's database.

It runs as a single container next to ServiceControl. There's one ServiceControl setting to check: from ServiceControl 7, integration events are off by default, and `ServiceControl/EnableExternalIntegrationsPublishing` must be `true`. When no events arrive for a while, Hikyaku's health page says so, and suggests checking that setting first. It's a notice, not an error: a system where nothing fails is quiet too.

![Hikyaku's health page: transport, database, ServiceControl, deliveries, error queue and secrets are healthy, with deliveries per destination and the last events received from ServiceControl](/img/posts/hikyaku/health.png){:class="img-fluid mx-auto d-block"}

## Protecting the budget

Zapier bills per task, and on-call people have a limited supply of patience. A bulk retry in ServicePulse produces one event per message: a single click can mean thousands of notifications. Destinations can have a rate limit, such as 20 per 10 minutes, and choose what happens over it: drop the excess and report how many were dropped, or delay deliveries up to a maximum and drop only what doesn't fit.

## How it works, briefly

Under the hood, Hikyaku is an NServiceBus endpoint, and it leans on patterns I've written about before.

**Duplicates that the outbox can't see.** ServiceControl publishes integration events in batches. If it stops partway through a batch, it publishes the whole batch again, and every copy gets a new message ID. That's the "sent more than once" kind of duplicate from ["Seven emails later"](https://milestone.topics.it/2026/10/24/seven-emails-duplicate-messages.html), and the [outbox](https://milestone.topics.it/2023/02/07/outbox-what-and-why.html) can't recognize it: it deduplicates by message ID. Content keys don't help either: some events have no timestamp, and a message that fails, is resolved, fails again and is resolved again produces two identical "resolved" events. A key would drop the second one, and a real notification with it.

So, Hikyaku notifies state changes, not events. It remembers the last notified state of each failed message, endpoint instance and custom check, and notifies only when an event changes it. A re-published copy matches the stored state and is skipped; a second failure starts a new generation, so the second "resolved" goes out. When in doubt, Hikyaku prefers an extra notification to a missing one.

> A fun one from development: tests passed on my Mac and failed on CI. PostgreSQL stores timestamps to the microsecond, .NET and ServiceControl to the 100 nanoseconds, so a re-published event compared as newer than the stored copy of itself. macOS clocks tick in microseconds, Linux ones in 100 nanoseconds. Lesson learned: compare at the precision of the storage.

**One message per destination.** When an event should be notified, Hikyaku sends itself one message per matching destination, in the same outbox transaction that records the new state. Each destination is retried on its own schedule, honoring `Retry-After`, and a destination that's down doesn't make the others receive the notification twice. Every attempt ends up in the delivery log, with the destination's answer.

![Hikyaku's delivery log: notifications delivered to a webhook, with the event, the outcome, the HTTP status, the duration and the attempt](/img/posts/hikyaku/deliveries.png){:class="img-fluid mx-auto d-block"}

**The duplicate only the receiver can stop.** If Hikyaku crashes after a destination accepted a notification, but before recording it, the delivery is retried. No state on Hikyaku's side can prevent it, which is why every request carries the notification ID in an `Idempotency-Key` header. Receivers can deduplicate, as I described in ["Idempotent, you must be"](https://milestone.topics.it/2026/11/26/idempotency-deep-dive.html).

**A subscriber that cleans up after itself.** Hikyaku has its own error queue, and refuses to start if it's configured to share ServiceControl's: a failure to process `MessageFailed` would otherwise create a new `MessageFailed`, forever. And like any subscriber, it should be decommissioned properly when it's removed, or the transport keeps delivering events to a queue nobody reads: running it once with `--unsubscribe` removes its subscriptions. ServiceControl has its share of leftover endpoints too, as I wrote in ["A small ServiceControl maintenance utility"](https://milestone.topics.it/2024/04/09/service-control-ghost-endpoints.html).

## Getting started

Hikyaku is open source, under the Apache 2.0 license, on [GitHub](https://github.com/mauroservienti/Hikyaku). The first beta, 1.0.0-beta.1, is a container image for `linux/amd64` and `linux/arm64`:

```shell
docker pull ghcr.io/mauroservienti/hikyaku:1.0.0-beta.1
```

To run it:

1. Turn on integration events in ServiceControl, with `ServiceControl/EnableExternalIntegrationsPublishing`.
2. Give Hikyaku ServiceControl's transport type and connection string, and a database.
3. Add Hikyaku's sign-in URLs to ServicePulse's app registration.
4. Run it once with `--setup`, which creates the queues, the subscriptions and the tables, then start it.

The [deployment guide](https://github.com/mauroservienti/Hikyaku/blob/main/docs/deployment.md) walks through each step. It keeps the rights to create queues and tables out of the running service, and comes with Compose examples for RabbitMQ, SQL Server and Azure Service Bus. Like any NServiceBus endpoint, Hikyaku needs an NServiceBus license.

## What's next

v1 is deliberately focused: two destination types and filter rules. It's a beta because I'd like it to meet real systems before calling it 1.0. One limit to know about: for now, run a single instance per deployment.

After 1.0, there's more I'd like to explore, starting with smarter rules: digests instead of one notification per failure, escalating only when the failure rate spikes, and turning a ServicePulse bulk action into a single notification.

Try it, break it, and tell me what's missing in the [issues](https://github.com/mauroservienti/Hikyaku/issues). And the name? Hikyaku were the couriers who carried letters and goods across Edo-period Japan, on foot, in relays. Carrying news from one place to another is the job.

---

Photo by <a href="https://unsplash.com/@alvaroserrano?utm_source=unsplash&amp;utm_medium=referral&amp;utm_content=creditCopyText">[Álvaro Serrano](https://unsplash.com/@alvaroserrano?utm_source=unsplash&utm_medium=referral&utm_content=creditCopyText)</a> on <a href="https://unsplash.com/photos/brown-leather-satchel-bag-on-gray-concrete-surface-near-green-plant-at-daytime-pFLNV4gkXsc?utm_source=unsplash&amp;utm_medium=referral&amp;utm_content=creditCopyText">[Unsplash](https://unsplash.com/photos/brown-leather-satchel-bag-on-gray-concrete-surface-near-green-plant-at-daytime-pFLNV4gkXsc?utm_source=unsplash&utm_medium=referral&utm_content=creditCopyText)</a>

