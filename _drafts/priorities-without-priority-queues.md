---
layout: post
title: "Priorities without priority queues: who decides what's important?"
author: Mauro Servienti
synopsis: "Some messages matter more than others, and the reflex is a priority queue. Most of the time, though, priority isn't a property of the message: it's a different business process in disguise. Let's see what to ask before letting messages jump the line."
header_image: /img/posts/priorities-without-priority-queues/header.jpg
related:
- 2027-01-27-back-to-basics-scaling.md
- 2027-02-02-four-plus-one-views.md
- 2027-03-24-distance-coupling-volatility.md
- 2026-11-05-distributed-last.md
- 2022-01-25-lets-get-logical.md
resources:
- "[Priority Queues: why you don't need them](https://bloggingabout.net/2020/07/16/priority-queues-why-you-dont-need-them/), a series by [Dennis van der Stelt](https://bloggingabout.net/)"
- "[Priority Queues](https://docs.particular.net/nservicebus/concepts/priority-queues) in the Particular documentation"
- "[Discarding old messages](https://docs.particular.net/nservicebus/messaging/discard-old-messages) in the Particular documentation"
- "[Metric definitions](https://docs.particular.net/monitoring/metrics/definitions), including queue length and critical time"
tags:
- soa
- distributed-systems
- messaging
- architecture
---

Some messages matter more than others. When the queue gets long, the reflex is a priority queue: let the important messages jump the line, and the problem goes away.

It rarely does. Most of the time, priority isn't a property of the message. It's a different business process wearing a disguise.

## Why do priority queues disappoint?

On paper, a priority queue is simple: each message gets a priority, and the broker hands out the highest-priority messages first. In practice, a few things get in the way.

Not every broker has them. RabbitMQ does; Azure Service Bus and Amazon SQS don't. Choosing a design that depends on a broker feature ties the design to that broker.

Messages already fetched don't care. Consumers usually prefetch a batch of messages to be faster. A high-priority message that arrives after the batch waits until the endpoint is done with the messages it already holds.

And the queue is only half the story. The endpoint processing those messages must understand priorities too. Say it processes ten messages concurrently, and all ten slots are busy with low-priority messages. The high-priority one is next in line, and it still waits for a slot to free up. To avoid that, the endpoint needs priority-aware scheduling, such as slots reserved for high-priority messages or separate worker pools. Otherwise, we've moved the line from the broker into the process, and the problem with it. Separate worker pools for separate priorities, by the way, are two endpoints in disguise. We'll get there.

Low-priority messages can starve. If high-priority messages keep coming, the others never reach the front of the queue. Someone eventually notices, and the fix is another rule: priority aging, quotas, and so on.

And someone has to decide what "important" means. That's the interesting part, and we'll get there, too.

## Is it really a priority problem?

Before reaching for priority, let's measure. Two metrics tell most of the story: queue length, the number of messages waiting, and [critical time](https://docs.particular.net/monitoring/metrics/definitions), the time from when a message is sent to when it's fully processed.

If critical time grows for every message, the endpoint can't keep up. That's a capacity problem, not a priority problem. Sorting the queue differently doesn't make the endpoint faster; it only decides who waits. As I wrote in ["Back to Basics: scaling up and scaling out message-based systems"](https://milestone.topics.it/2027/01/27/back-to-basics-scaling.html), the answer might be more instances, or more resources for the ones we have.

If the endpoint keeps up, nobody needs to jump the line, because the line is short.

The priority question becomes legitimate when some messages must be processed within a time that the others don't need. That's an SLA, and SLAs come from the business.

## What's different, besides the speed?

Let's use a hotel chain as an example. Members of the loyalty program's top tier get their booking requests confirmed first. That's the requirement as it reaches the development team.

Ask the business what else is different for those guests, and the answers usually start flowing. They might have a dedicated room allotment. Free cancellation until the day before. A different upgrade policy. Someone at the front desk who calls them if the booking fails.

That's not the same process with a faster lane. It's a different process, with its own rules and its own SLA. A priority flag on the message hides all of that behind a number.

## Who decides the priority?

Say the booking website decides: if the guest is a top-tier member, it sends the request with a high priority. It works, but now the website knows the loyalty program's rules. When the tiers change, and loyalty programs change all the time, the website must change too.

In the terms of ["Distance, coupling, volatility: when is coupling a problem?"](https://milestone.topics.it/2027/03/24/distance-coupling-volatility.html), that's functional coupling: the sender implements a rule that belongs to someone else. The two components sit far apart, and the rule is volatile. Strong, far, and changing: the worst box.

The alternative is to move the decision to the receiving side. The website publishes an event, say `BookingRequested`, carrying the guest ID, and knows nothing about priorities. Two endpoints, both owned by the service that confirms bookings and knows each guest's tier, subscribe to it. Both receive every event.

Each endpoint starts by answering the same question: is this guest top tier? The top-tier endpoint processes the request if the answer is yes and drops it otherwise. The regular endpoint does the opposite. Both use the same rule, owned by the same service, so they can't disagree, and the rule lives close to the code that cares about it.

There's a cost: the top-tier endpoint sees all the regular traffic too, if only to drop it. The check must be cheap compared to the processing; otherwise, the fast lane gets clogged with messages that aren't even its own.

> Dennis van der Stelt's [series on priority queues](https://bloggingabout.net/2020/07/16/priority-queues-why-you-dont-need-them/) covers these options in depth, including one where the receiver hands the sender a small component that makes the decision for it. It's worth reading in full.

## Same code, deployed twice

What if the two processes really are the same, and only the SLA differs?

Then we don't need two designs. We need one logical handler deployed twice. In ["How does the 4+1 architectural view model help shape distributed systems?"](https://milestone.topics.it/2027/02/02/four-plus-one-views.html), I described the case of one logical component with many physical ones. This is the same idea: one deployment for regular traffic, another for top-tier traffic, each with its own queue.

The two deployments share the code, not the physical decisions. The top-tier one can run on better hardware, with more instances and higher concurrency, and with alerts that wake someone up when its critical time grows. The regular one can be scaled for cost.

None of this changes the logical design. It's a physical decision, and like every physical decision, it can wait until the measurements justify it: as I wrote in ["What I'm sure of is that it's distributed last"](https://milestone.topics.it/2026/11/05/distributed-last.html), distribution comes last.

## When old messages lose value

Sometimes the requirement isn't "process these first" but "don't bother processing those late." Think of a message refreshing a room's rate on a comparison site. If a newer rate is already on its way, the old one is worthless.

That's not priority; that's expiration. NServiceBus can [discard old messages](https://docs.particular.net/nservicebus/messaging/discard-old-messages) with a time-to-be-received value: if nobody processes the message in time, it's dropped. Fresh messages don't jump the line; stale ones leave it.

> How expired messages are removed depends on the transport. RabbitMQ, for example, checks expiration only for the message at the front of the queue, so expired messages behind it keep taking space until they reach the front.

## Conclusion

A priority queue answers the question "which message first?" Most of the time, that's not the question. The questions are: can the endpoint keep up? What's different about these messages besides the speed? And who knows which messages are which?

Measure first. If it's capacity, scale. If it's a different process, design it as one. If it's the same process with a different SLA, deploy it twice. And if old messages lose value, let them expire. Very few of those answers need a broker feature.

---

Photo by <a href="https://unsplash.com/@simplicity?utm_source=unsplash&amp;utm_medium=referral&amp;utm_content=creditCopyText">Marija Zaric</a> on <a href="https://unsplash.com/photos/priority-mail-sticker-with-jazz-graphic-NDFduu37Jxk?utm_source=unsplash&amp;utm_medium=referral&amp;utm_content=creditCopyText">Unsplash</a>
