---
layout: post
title: "Same event, new message ID: when the outbox can't help"
author: Mauro Servienti
synopsis: "ServiceControl can publish the same integration event more than once, each time with a new message ID. The outbox can't recognize those copies. I ran into it while building a tool that forwards ServiceControl events to Zapier, and ended up notifying state changes instead of messages."
header_image: /img/posts/hikyaku-duplicates/header.jpg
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

A message fails, lands in the error queue, and ServicePulse shows it. That's great, as long as someone is looking at ServicePulse. Most of the time, people would rather hear about it where they already are: a chat channel, an incident tool, a ticket. ServiceControl helps with that: it publishes [integration events](https://docs.particular.net/servicecontrol/contracts) such as `MessageFailed` or `HeartbeatStopped`, and anyone can subscribe to them.

So, I'm building a small tool that does exactly that: Hikyaku (飛脚, the Edo-period courier). It subscribes to ServiceControl's integration events and forwards them to Zapier or to any webhook, filtered by rules such as "failures from `Sales.*` go to the on-call Zap".

> Full disclosure: I work at Particular Software, the company behind ServiceControl. This is a side project, and nothing here is an official product.

It sounds like the easiest NServiceBus endpoint ever: handle an event, make an HTTP call. It turned out to be a nice reminder of something I wrote about in ["Seven emails later"](https://milestone.topics.it/2026/10/24/seven-emails-duplicate-messages.html): duplicates aren't theoretical, and the ones that are sent more than once are the hardest to catch.

## How ServiceControl publishes

ServiceControl doesn't publish integration events the moment something happens. It stores a dispatch request for each event, and a background loop publishes them in batches, then deletes the requests. If the process stops partway through a batch, or the delete fails, the whole batch is published again.

That's a perfectly reasonable design. It favors at-least-once over at-most-once, which is what we want from a notification system: a duplicate notification is annoying, a lost one is a problem.

The interesting part is what a re-published event looks like. Every `Publish` call gets a new NServiceBus message ID. From the subscriber's point of view, the second copy of `MessageFailed` isn't a redelivery of the first. It's a different message that happens to say the same thing.

## The outbox can't see it

My first instinct was: the outbox takes care of duplicates. And it does, for the duplicates it's designed for.

> If you need a refresher, I wrote about it in ["What's an Outbox and why do we need it?"](https://milestone.topics.it/2023/02/07/outbox-what-and-why.html).

The outbox recognizes a message it has already processed by its message ID. When the transport redelivers the same message, for example because the endpoint crashed before acknowledging it, the outbox finds the ID, skips the handler, and dispatches the outgoing messages it stored the first time. Perfect.

A re-published event has a new ID. The outbox has never seen it, so it lets it through, and the handler sends a second notification. Then a third, if the batch is published a third time. The on-call person's phone buzzes once per copy.

There are three kinds of duplicates in Hikyaku, and only the first is the outbox's job:

1. The transport redelivers a message with the same ID. The outbox drops it.
2. ServiceControl publishes the same event again, with a new ID. The outbox can't recognize it.
3. Hikyaku crashes after the destination accepted the HTTP call, but before the transaction committed. Only the receiver can deal with that one. More on it later.

## Keys and windows

The usual answer to the second kind is a content key: build a key from what the event says, remember it for a while, and drop anything with a key seen recently. A `MessageFailed` for message `42` that failed at 10:15 gets the same key whichever copy it is.

It works for events that carry a timestamp. Five ServiceControl events don't: they carry only message IDs. `MessageFailureResolvedByRetry` is one of them, and that's where content keys fall apart.

Consider this sequence:

1. Message `42` fails.
2. A retry succeeds: `MessageFailureResolvedByRetry` for `42`.
3. Later, message `42` fails again.
4. Another retry succeeds: `MessageFailureResolvedByRetry` for `42`.

The two "resolved" events are identical. A content key with a window sees the second as a copy of the first and drops it. The on-call person is told the message failed again, and never told that it was resolved again. To me, that's worse than a duplicate: it suppresses a real notification.

Keys can't tell "the same event again" from "the same thing happened again". Something else can.

## Notify state changes, not events

What does a person actually want to be told? Not "an event arrived", but "something changed". Message `42` is failing. Message `42` is fine now. The `Sales` endpoint stopped sending heartbeats.

So, Hikyaku keeps the last notified state of each subject, and notifies only when an event changes it. There are three kinds of subjects:

- **A failed message,** keyed by its failed message ID. It keeps the time of the latest failure, which Hikyaku calls the failure's generation, and the last event type.
- **An endpoint instance,** keyed by endpoint name and host ID. It keeps whether heartbeats stopped or were restored, and when.
- **A custom check,** keyed by check ID and host ID. It keeps whether the check failed or succeeded, and when.

Now the rules almost write themselves. Events with a timestamp notify only when they're newer than the stored state: a re-published `HeartbeatStopped` has the same timestamp as the stored one, so it's skipped. Events without a timestamp notify only when they differ from the last event type in the same failure generation.

Back to the sequence above:

| Event | Stored state before | Notified? |
| --- | --- | --- |
| `MessageFailed` at 10:15 | none | yes, generation 10:15 |
| `MessageFailureResolvedByRetry` | failed, 10:15 | yes |
| `MessageFailureResolvedByRetry`, re-published | resolved by retry, 10:15 | no |
| `MessageFailed` at 11:40 | resolved by retry, 10:15 | yes, generation 11:40 |
| `MessageFailureResolvedByRetry` | failed, 11:40 | yes |

The second failure starts a new generation, so the second "resolved" is a change, and it's notified. The re-published copy in between isn't.

A couple of ServiceControl details made this more interesting than I expected.

**`MessageFailed` is rebuilt when it's published.** The dispatch request stores only the failed message ID. The event is built from the message's latest processing attempt at publish time. So a re-published `MessageFailed` can show a newer failure than the original. With generations, that's simply a new generation, notified once. Two failures of the same message published in one batch produce identical events, and the second is skipped. The outcome is one notification for the latest failure, which is what a person would want.

**Ordering isn't guaranteed.** A re-published batch can arrive after newer events. A stale `MessageFailed` that arrives after the failure was resolved isn't newer than the stored generation, so it's skipped. A stale "archived" that arrives after "unarchived" can't be told apart: it has no timestamp, and it differs from the last event type, so it's notified.

That's a trade-off I chose on purpose. Unexpected ordering can cause an extra notification, but it never suppresses a real one. There's one known limit: the same timestamp-less event happening twice in a row, with nothing in between, is notified once. For example, a message edited and retried twice, both times without a new failure in between. I can live with that.

## Same transaction, of course

The subject state isn't a cache next to the real work: it decides whether there is work. So, it has to commit with the messages it causes.

When an event changes the state, the handler fans out one `ForwardNotification` message per destination whose rules match, sent locally. Separate messages mean that a destination that's down doesn't make the others receive the notification twice when it's retried. The state update and those outgoing messages commit in the same outbox transaction: either the state changes and the notifications go out, or neither happens.

Two copies of the same event can arrive at the same time, too. They're serialized by optimistic concurrency on the subject's row: one commits, the other fails, is retried, and finds the committed state, where it's a duplicate.

## The 100-nanosecond duplicate

Here's the part that made me laugh, eventually. All the tests passed on my machine. The acceptance test that publishes the same `MessageFailed` three times, and expects one delivery, failed on CI. Three deliveries, one per copy.

The comparison was right: notify only when the failure is newer than the stored generation. The problem was what "stored" meant. .NET timestamps have 100-nanosecond ticks, and so do ServiceControl's. PostgreSQL's `timestamptz` stores microseconds. Hikyaku stored the generation, PostgreSQL rounded it to the microsecond, and the next copy of the very same event compared as newer than the stored copy of itself. Every copy was a new generation.

Why did it pass on my machine? The test used `DateTime.UtcNow`, and on macOS, it has microsecond resolution. On the Linux CI runner, it has 100-nanosecond resolution. Same code, different clock, different result.

The fix is one line: Hikyaku rounds timestamps down to the precision it stores before comparing them. The more important part is the test: it now uses a timestamp with an explicit 100-nanosecond component, so it fails the same way on any machine without the fix. SQL Server's `datetimeoffset` stores 100-nanosecond ticks, so the same code would have passed there, which made it even more fun to find.

> The lesson I took away: when "is this newer?" crosses a storage boundary, compare at the precision of the storage, not of the value in memory.

## What the outbox still can't cover

That leaves the third kind of duplicate. The HTTP call to the destination isn't part of the database transaction. If Hikyaku crashes after the destination answered `200`, but before the transaction committed, the message is retried and the destination is called again. No amount of state on Hikyaku's side can prevent it: from Hikyaku's point of view, the call never happened.

That's the receiver's job, as I described in ["Idempotent, you must be"](https://milestone.topics.it/2026/11/26/idempotency-deep-dive.html). Every notification gets an ID when the event handler accepts it, and the ID survives retries. Webhooks receive it in an `Idempotency-Key` header, so a receiver that cares can deduplicate. Zapier catch hooks have no such mechanism, so a rare duplicate Zap run is possible. I'll take a rare duplicate over a lost notification any day.

## Conclusion

The outbox is great at what it does: recognizing the same message twice. When the publisher sends the same fact as a new message, the message ID tells us nothing, and content keys can't tell a copy from a repeat. What can is the meaning: did the state change?

For notifications, that's also the better question anyway. Nobody wants to be told that an event arrived. They want to be told that something changed.

<!-- TODO before publishing: Hikyaku's repository is private, so the post doesn't link it. Add the link, or say where to find it, once it's public. Header image and credit still to pick. -->

---

Photo by TODO on Unsplash
