---
layout: post
title: "Evolving a legacy monolith: carving out services with the SQL Server transport and ServiceComposer"
author: Mauro Servienti
synopsis: "<!-- TODO: synopsis, ~30 words -->"
header_image: /img/posts/evolving-a-legacy-monolith/header.jpg
enable_mermaid: true
related:
- 2026-11-05-distributed-last.md
- 2026-11-17-controllers-to-servicecomposer.md
- 2019-04-18-the-fine-art-of-dismantling.md
- 2023-02-07-outbox-what-and-why.md
- 2026-11-26-idempotency-deep-dive.md
tags:
- soa
- distributed-systems
- nservicebus
- viewmodel-composition
- architecture
---

After a talk or a training class, there's always someone telling me that what I showed is overkill. Sometimes it's the opposite: the example is so simple that it doesn't need any of the proposed solutions. They're right. Outside the context of the talk, both remarks are fair.

<!-- TODO: a real anecdote, if there is one, about a specific occurrence of the remark -->

The more fundamental question is whether we should build a distributed system at all, and why. I tried to answer it in ["What I'm sure of is that it's distributed last"](https://milestone.topics.it/2026/11/05/distributed-last.html). This post starts where that one ends: we have a monolith, and we have a reason to distribute it. Now what?

## Distributed doesn't mean SOA

Let's clarify one thing first. A system that sends a message to another process to generate a report or to send an email is distributed. That doesn't make it a service-oriented system, nor a microservices one. It's a monolith with a few background workers.

That's fine, and it's often where things start. The first steps of carving a monolith look exactly like that: a message here, a background handler there. The goal, though, is different. We want autonomous services, each owning a business capability and its data. Keeping the goal in mind matters, because it decides what we carve and how.

## Why the SQL Server transport?

Most legacy monoliths I've met run on SQL Server. Introducing a message broker in that environment usually means a new piece of infrastructure to get approved, provisioned, secured, monitored, and backed up. That can take months, and it's a hard sell before any value is delivered.

The [NServiceBus SQL Server transport](https://docs.particular.net/transports/sql/) uses SQL Server as a message queue. Queues are tables, in a database the monolith already uses. Operations already know how to back it up and monitor it.

There's a second, less obvious benefit. Since queues are tables, sending a message is an insert. The insert can be part of the same transaction that stores business data. The transport supports [user-provided transactions](https://docs.particular.net/transports/sql/transactions#user-provided-transactions): business data and outgoing messages commit, or roll back, together. No [outbox](https://milestone.topics.it/2023/02/07/outbox-what-and-why.html), no distributed transactions.

That's exactly what a monolith needs to start publishing events without introducing inconsistencies.

## Step one: the monolith learns to talk

Let's use an example. An online store is a classic ASP.NET monolith. When a customer places an order, a controller action stores the order and schedules the shipment, in a single database transaction.

The business wants to evolve shipping: new carriers, new delivery options, a team dedicated to it. Shipping is our first candidate.

The first step doesn't carve anything. The monolith becomes an NServiceBus endpoint. A send-only one is enough for now, like the following:

```csharp
var endpointConfiguration = new EndpointConfiguration("Store");
endpointConfiguration.SendOnly();
endpointConfiguration.UseSerialization<SystemJsonSerializer>();
endpointConfiguration.UseTransport(new SqlServerTransport(connectionString)
{
    DefaultSchema = "messaging"
});

builder.UseNServiceBus(endpointConfiguration);
```

<!-- TODO: check the hosting API against the current NServiceBus version -->

Then the existing code path starts publishing an event about what already happens, as follows:

```csharp
[HttpPost("orders")]
public async Task<IActionResult> PlaceOrder(PlaceOrderModel model)
{
    await using var connection = new SqlConnection(connectionString);
    await connection.OpenAsync();
    await using var transaction = (SqlTransaction)await connection.BeginTransactionAsync();

    var orderId = await orders.Insert(model, connection, transaction);
    await shipments.Schedule(orderId, model.ShippingAddress, connection, transaction);

    var options = new PublishOptions();
    options.UseCustomSqlTransaction(transaction);
    await messageSession.Publish(new OrderPlaced(orderId), options);

    await transaction.CommitAsync();

    return RedirectToAction("Confirmation", new { orderId });
}
```

Nothing else changes. The order and the shipment are stored as before. The `OrderPlaced` event is published in the same transaction: if the transaction rolls back, no event leaves the monolith.

Nobody is listening yet. And that's fine. We can deploy this change on its own, and verify that it doesn't break anything.

> If the monolith uses Entity Framework, the underlying transaction is available through `Database.CurrentTransaction.GetDbTransaction()`.

## Carving out Shipping

Now, a new Shipping endpoint subscribes to `OrderPlaced`:

```csharp
class ScheduleShipment(ShipmentsStore shipments) : IHandleMessages<OrderPlaced>
{
    public Task Handle(OrderPlaced message, IMessageHandlerContext context)
    {
        return shipments.Schedule(message.OrderId, context.CancellationToken);
    }
}
```

The Shipping endpoint owns its data. Once it reliably schedules shipments, the monolith stops doing it: the `shipments.Schedule` line goes away from the controller action. Shipping has been carved out.

<div class="mermaid">
flowchart LR
  subgraph Monolith
    C[Place order]
  end
  subgraph SH[Shipping endpoint]
    H[ScheduleShipment]
  end
  C -- OrderPlaced --> H
  C --> MDB[(Store data)]
  H --> SDB[(Shipping data)]
</div>

Messages can be delivered more than once, and the handler must deal with it. I wrote about that at length in ["Idempotent, you must be. A deep dive into idempotency"](https://milestone.topics.it/2026/11/26/idempotency-deep-dive.html).

A word on what to carve. It's tempting to carve by entity or by table: the customers table goes to the Customers service, the orders table goes to the Orders service. That's how we end up with services that can't do anything without calling each other. Carve by business capability instead: shipping an order is a capability. The [fine art of dismantling](https://milestone.topics.it/view-model-composition/2019/04/18/the-fine-art-of-dismantling.html) applies to the monolith too.

## Who owns the data now?

There's a catch. The handler above schedules a shipment, but where does the shipping address come from? Today, the monolith collects it in the checkout form and stores it next to the order.

The quick solution is adding the address to the `OrderPlaced` event. It works, but it turns the event into a vehicle for data that Shipping should own. Every time Shipping needs a new piece of information, the monolith and the event must change.

During the transition, that might be an acceptable compromise, as long as it's a conscious one. The goal is for Shipping to own the address: collecting it, storing it, and changing it. Until then, two rules help:

- **One writer per piece of data.** At any point in time, the address is written either by the monolith or by Shipping, never both. Dual writes are how the two copies drift apart.
- **Expand and contract.** First, Shipping starts storing addresses on its own while the monolith keeps its copy. Then, Shipping becomes the writer, and the monolith reads from it, if it still needs to. Finally, the monolith's columns go away.

<!-- TODO: an example of a column that's shared between the two during the transition, and how ownership moves -->

## What about the UI?

If Shipping owns the address, Shipping should own the part of the checkout form that collects it, and the part of the order details page that shows it. The monolith's pages, though, are served by MVC controllers.

This is where [ServiceComposer](https://github.com/ServiceComposer/ServiceComposer.AspNetCore) helps. With composition over controllers enabled, a route can be served by an existing controller and by composition handlers at the same time:

```csharp
builder.Services.AddViewModelComposition(options =>
{
    options.EnableCompositionOverControllers();
});
```

The monolith's controller keeps serving the order details page. Shipping's composition handler contributes the shipment status and the address. Route after route, the controller has less to do, until it has nothing left. I described the process step by step in ["From controllers to ServiceComposer, one route at a time"](https://milestone.topics.it/2026/11/17/controllers-to-servicecomposer.html).

<!-- TODO: a short example of Shipping's handler on the order details route -->

Users never see the seams. That's the point: the back end changes shape one capability at a time, and the UI stays consistent while the pieces move.

## What could go wrong?

A few things, and they all lead to the same place: a distributed monolith.

- **Sharing the database as an integration point.** Shipping's tables live in the same SQL Server, maybe in the same database. It's tempting to join them from the monolith. Don't. Once someone joins on them, they're no longer Shipping's tables.
- **Synchronous calls between services.** If Shipping needs to call the monolith's API to process a message, Shipping isn't autonomous. It goes down when the monolith goes down.
- **Carving by entity.** We already covered that one.
- **Rich events.** Events that carry more and more data so that subscribers don't have to own it. The address example is a slippery slope.

## Where do we go from here?

The SQL Server transport is a pragmatic first step, not a destination. Once the monolith shrinks, a broker might be a better fit. Moving from one transport to another is a configuration change for NServiceBus endpoints. It doesn't need to happen all at once: the [messaging bridge](https://docs.particular.net/nservicebus/bridge/) connects endpoints using different transports, for example, the monolith on SQL Server and new services on Azure Service Bus.

<!-- TODO: link to part 2, "Living with a legacy system", once it exists -->

## Conclusion

Evolving a monolith toward services doesn't require a big-bang rewrite, nor a new piece of infrastructure on day one. The SQL Server transport turns the database the monolith already has into a message queue. Events are published in the same transaction as business data. New services subscribe, take over one capability at a time, and the monolith stops doing it. ServiceComposer keeps the UI consistent while that happens.

The tools make the steps small. They don't decide what to carve. That's still about finding the right boundaries, and owning the data that comes with them.

---

<!-- TODO: header image and Unsplash photo credit -->
