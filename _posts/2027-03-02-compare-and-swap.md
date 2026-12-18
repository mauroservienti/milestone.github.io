---
layout: post
title: "Can't we just use compare and swap? Invariants, take two"
author: Mauro Servienti
synopsis: "A single counter and compare and swap: is that the technical solution to invariants that I called unsolvable? It is a solution, and it's a transaction. It protects exactly one record, and the business rarely has only one."
header_image: /img/posts/compare-and-swap/header.jpg
related:
- 2021-05-05-tales-of-a-reservation.md
- 2023-06-27-reject-commands.md
- 2027-02-10-reserve-or-apologize.md
resources:
- "[Dynamic Consistency Boundaries](https://dcb.events/): the introduction and the specification"
tags:
- soa
- distributed-systems
- architecture
---

Some comments wait a long time for an answer. This one waited almost three years. I'm sorry, vc.

In March 2024, a reader who goes by "vc" left a comment on ["Tales of a reservation"](https://milestone.topics.it/2021/05/05/tales-of-a-reservation.html). That post concludes that some invariants have no technical solution: the answer is to go back to the business and design for what happens when the rule breaks. vc had been watching recent conference talks on Event Sourcing and Event Modeling, and they implied otherwise:

> Recently, there have been a few presentations, some at major conferences, that imply or outright state that there is a technical solution. These have been in the context of Event Sourcing and Event Modeling.
>
> 1) Ticket Inventory is ”just an Id and an integer”. The “concept” is that it will be a singleton.
> 2) After a 2 hour twitch stream that clearly didn’t solve the invariant problem presented, the advice was “just use compare and swap”.

They asked me to address it. Let's give it a try.

## What's compare and swap?

Compare and swap (CAS) is a simple idea: change a value only if it's still what we read. If someone else changed it in the meantime, the write fails, and we read again and retry.

In a database, it looks like the following:

```sql
UPDATE TicketInventory
SET Available = Available - @requested, Version = Version + 1
WHERE ShowId = @showId AND Version = @versionWeRead
```

If no row was updated, someone else got there first. We reload the inventory, check again whether there are enough tickets, and try again. There's an even more compact form, where the check and the write are the same statement:

```sql
UPDATE TicketInventory
SET Available = Available - @requested
WHERE ShowId = @showId AND Available >= @requested
```

One row updated: tickets sold. Zero rows updated: sold out. Nobody can sell ticket number 1,001 for a 1,000-seat theater. The invariant holds.

The same idea goes by other names. In an event store, it's appending to a stream with an expected version. In a document database, it's an ETag. In NServiceBus sagas, it's the optimistic concurrency control that some persisters use to make sure two messages don't change the same saga instance at the same time. Other persisters use pessimistic locking, which, for message-based sagas, is a better approach.

## Isn't that a transaction?

Yes, it is.

Compare and swap is optimistic concurrency, and optimistic concurrency is a transaction whose scope is a single record. It's the cheapest transaction there is: no locks held while we think, no coordinator, only a check at the moment of writing.

That's not a contradiction with "Tales of a reservation". The post concludes with the following:

> The only way to guarantee an invariant is to use transactions; there are scenarios in which using transactions is perfectly legit.

One show, one counter, one row: that's one of those scenarios. If the business sells tickets for a single show and the counter is all there is, compare and swap is the right tool, as long as not too many people want those tickets at the same time.

So the question isn't whether compare and swap works. It does. The question is: how much of the business fits in one record?

## When the business doesn't fit in one integer

"Tales of a reservation" didn't call the invariant unsolvable because of the theater. It called it unsolvable because of Lacadon, Inc., the fictional e-commerce from that post, which ships orders from warehouses all over the world.

### One order, many counters

An order is rarely one item. Three products, each with its own stock counter, possibly in different warehouses. The rule "an order can only be placed if all of the items have stock" spans three records, not one.

Compare and swap on each counter, one after the other, doesn't guarantee anything for the order as a whole. The first two succeed, the third fails, and now we have to put back what we took from the first two. That's not an invariant anymore. It's a reservation with compensating actions, which is what I described in ["Reserve, or apologize?"](https://milestone.topics.it/2027/02/10/reserve-or-apologize.html).

The alternative is to make the three counters one record. A single aggregate for the stock of the whole catalog, in every warehouse. It works, in the sense that the invariant holds. It also means every order in the company competes for the same row.

There's a third option, and it's what the Event Sourcing community calls [Dynamic Consistency Boundaries](https://dcb.events/), introduced by my colleague Sara Pellegrini in ["Killing the Aggregate"](https://sara.event-thinking.io/2023/04/kill-aggregate-chapter-1-I-am-here-to-kill-the-aggregate.html). Instead of one stream per aggregate, events are tagged, and a command reads only the events it needs to decide: the ones for those three products. It then appends its new events with a condition: fail if anything matching that same query happened in the meantime. It's compare and swap over a query instead of over a record, and it elegantly removes the need for the giant aggregate. What it doesn't remove is the rest. All three products must live in the same event store, so it doesn't help when stock is spread across warehouses or services that own their own data. And two orders for the same popular product still conflict and retry, which brings us to the cost of a singleton.

### What is "the" stock, anyway?

Remember David's security system? One SKU, 14 pieces, five packages, shipped from five different places over three days. Which integer is the stock for that product?

Stock is elastic. Trucks arrive, returns come back, items are in transit between warehouses, and someone drops a box from a shelf. The integer in the database is a model of the warehouse, not the warehouse. Compare and swap makes the model consistent. It can't make the model true.

> The physical world doesn't support optimistic concurrency. When the counter says one and the shelf is empty, the order is placed and someone has to apologize anyway.

### The business doesn't always want the invariant

Airlines sell more seats than the aircraft has: overbooking is a business decision, based on statistics about passengers who don't show up. Seats are grouped in fare classes, which, among other things, are clusters that reduce how often two customers compete for the same thing.

A perfectly enforced invariant would prevent all that. Sometimes the business makes more money by bending the rule than by enforcing it.

And sometimes, a lucky customer gets an upgrade 😅.

## What does a singleton cost?

Let's go back to the counter that works: one show, one row. Now put the tickets on sale for a band everyone wants to see, at 10:00 on a Friday.

Tens of thousands of requests arrive at the same second, and all of them compete for the same row. Each compare and swap succeeds only if nobody else wrote since we read. Let's do the math. With N requests competing, each round has exactly one winner, and the other N - 1 reload and retry. Serving all of them takes N + (N - 1) + ... + 1 attempts, roughly N² / 2. Ten thousand buyers means about 50 million attempts to sell 10,000 tickets, and the unluckiest buyer tries 10,000 times. In real life, it's worse: new requests keep arriving while the old ones retry, and an unlucky request can lose forever. That's why pessimistic locking is a better fit for message-based sagas. Every message for a saga instance updates the same record, so the saga is the hot row. With optimistic concurrency, those messages fail and retry like the ticket buyers; with a lock, they wait in line instead. Scatter/gather makes it even worse: all the replies arrive at about the same time, and they all compete for the same saga.

Backing off between retries, with some randomness, reduces the wasted attempts. It doesn't make the row any faster: it trades retries for waiting.

There are two ways out that keep the invariant:

- **Let the database serialize the writes.** The second form of the `UPDATE`, the one with `Available >= @requested`, has no gap between reading and writing, so there's nothing to retry. The database takes a lock on the row and applies the updates one after the other. Retries become lock waits.
- **Queue the requests.** Put a queue in front of the counter, with a single consumer applying the requests in order. Nobody conflicts with anybody: requests wait in line instead of fighting. The user's request is accepted right away and confirmed later, which is the "commands never fail" mindset from ["What if my command was rejected?"](https://milestone.topics.it/2023/06/27/reject-commands.html).

Both keep the invariant, and both stop the waste. Neither changes the fact that a single row accepts one write at a time. The throughput is that of a single writer, no matter how we organize the line in front of it.

That's not a flaw of compare and swap. It's the price of a global invariant: a global rule needs a single place that enforces it, and a single place doesn't scale.

The last way out is to split the counter. Forty sectors instead of one stadium, an allotment for each booking site, a counter for each warehouse. Each part enforces its own limit with compare and swap, and contention drops. But notice what happened: there's no global invariant anymore. Sector B can sell out while sector F has seats. We changed the rule to make it enforceable, and changing the rule is a business decision.

## Conclusion

So, can't we just use compare and swap? Sometimes, yes. Compare and swap is a transaction on a single record, and it guarantees an invariant exactly as large as that record. When the business rule fits in one integer, like the tickets for one show, it's the simplest and cheapest way to enforce it.

The trouble is that business rules rarely fit in one integer. Orders span products, products span warehouses, stock lives in the physical world, and the business sometimes prefers to bend the rule. Making the record bigger keeps the invariant and kills the throughput. Making it smaller restores the throughput and changes the rule.

Either way, the conversation goes back to where "Tales of a reservation" left it: what should happen when the rule can't be honored? That's still not a question for the database. It's a question for the business ;-)

---

Photo by <a href="https://unsplash.com/@naturalist_boat?utm_source=unsplash&amp;utm_medium=referral&amp;utm_content=creditCopyText">Naturalist Boat</a> on <a href="https://unsplash.com/photos/vibrant-seed-exchange-box-with-drawers-on-a-polka-dotted-background-_qtjGpTMOM0?utm_source=unsplash&amp;utm_medium=referral&amp;utm_content=creditCopyText">Unsplash</a>
