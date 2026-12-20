---
layout: post
title: "Evolving a legacy monolith: carving out services with the SQL Server transport and ServiceComposer"
author: Mauro Servienti
synopsis: "A legacy monolith on SQL Server, a good reason to distribute it, and a rewrite isn't an option. Let's carve out services one small step at a time, with the SQL Server transport, callbacks, and ServiceComposer."
header_image: /img/posts/evolving-a-legacy-monolith/header.jpg
enable_mermaid: true
related:
- 2026-11-05-distributed-last.md
- 2026-12-16-finding-service-boundaries.md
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

In ["What I'm sure of is that it's distributed last"](https://milestone.topics.it/2026/11/05/distributed-last.html), I tried to answer a fundamental question: should we build a distributed system at all, and why? This post starts where that one ends: we have a monolith, we have a reason to distribute it, and a rewrite isn't an option.

Why not? Because rewrites are dangerous. The business doesn't expect a rewrite; it expects a new, shiny application that very quickly does everything the old one does, and does it better. The old one took years to build, and nobody remembers half of what it does or why. Meanwhile, the old application doesn't stop: it keeps getting fixes and new features, and the new one chases a moving target. Months later, it's still not there.

So, evolution it is. Now what?

## Distributed doesn't mean SOA

Let's clarify one thing first. A system that sends a message to another process to generate a report or to send an email is distributed. That doesn't make it a service-oriented system, nor a microservices one. It's a monolith with a few background workers.

That's fine, and it's often where things start. The first steps of carving a monolith look exactly like that: a message here, a background handler there. The goal, though, is different. We want autonomous services, each owning a business capability and its data. Keeping the goal in mind matters, because it decides what we carve and how.

## Why the SQL Server transport?

Most legacy monoliths I've met run on SQL Server. Introducing a message broker in that environment usually means a new piece of infrastructure to get approved, provisioned, secured, monitored, and backed up. That can take months, and it's a hard sell before any value is delivered.

The [NServiceBus SQL Server transport](https://docs.particular.net/transports/sql/) uses SQL Server as a message queue. Queues are tables, in a database the monolith already uses. Operations already know how to run it, back it up, and monitor it.

There's a second, less obvious benefit. Since queues are tables, sending a message is an insert. The insert can be part of the same transaction that stores business data. The transport supports [user-provided transactions](https://docs.particular.net/transports/sql/transactions#user-provided-transactions): business data and outgoing messages commit, or roll back, together. No [outbox](https://milestone.topics.it/2023/02/07/outbox-what-and-why.html), no distributed transactions.

That's exactly what a monolith needs to start publishing events without introducing inconsistencies.

## Step zero: the database talks for the monolith

Sometimes even step one is too much. The monolith's code might be too fragile to touch, nobody might know how to build it anymore, or most of its logic might live in stored procedures. What then?

If sending a message is an insert, the monolith doesn't have to send it. The database can. A trigger on the orders table can insert a message into a queue every time a new order is stored, like the following:

```sql
create trigger OrderStoredTrigger
  on Orders
  after insert
as
begin
  set nocount on;

  insert into [messaging].[Store.Adapter] (Id, Recoverable, Headers, Body)
  select convert(uniqueidentifier, hashbytes('MD5', convert(varchar(255), i.Id))),
    'true',
    '{"NServiceBus.EnclosedMessageTypes":"Store.Messages.OrderStored"}',
    convert(varbinary(max), '{"OrderId":' + convert(varchar(255), i.Id) + '}')
  from inserted i
end
```

The trigger runs inside the transaction that stores the order. If the transaction rolls back, the message is gone too. The message ID is derived from the order ID, so that the same order always produces the same message ID. NServiceBus needs it to retry and deduplicate safely. The [SQL Server native integration sample](https://docs.particular.net/samples/sqltransport/native-integration/) shows the whole setup, including sending from T-SQL and from plain ADO.NET.

Not a single line of the monolith changed.

There's a catch, though. The trigger knows that a row was inserted. It doesn't know why. `OrderStored` describes a database change, not a business event. That's why the trigger doesn't send it to Shipping. It sends it to a small adapter endpoint that translates it into a proper `OrderPlaced` event:

```csharp
class TranslateOrderStored : IHandleMessages<OrderStored>
{
    public Task Handle(OrderStored message, IMessageHandlerContext context)
    {
        return context.Publish(new OrderPlaced(message.OrderId));
    }
}
```

The adapter is the only component that knows about the legacy table. Subscribers only know about `OrderPlaced`. When the monolith eventually publishes `OrderPlaced` on its own, the trigger and the adapter go away, and subscribers won't notice.

The handler above is the optimistic version. In real life, the adapter rarely gets away with a one-liner. A row in the orders table doesn't say much on its own. Was the order placed by a customer, or imported by a nightly batch? Is it a new order, or a copy created by an edit? Answering means querying the legacy database, joining tables the adapter doesn't own, and a fair amount of guessing about what really happened.

It gets worse. The handler runs outside the transaction that inserted the row. By the time the adapter reads the source data, the monolith might have already changed it: the order might have been edited, or even deleted. The adapter sees the current state of the database, not the state that fired the trigger. Whatever the adapter needs to know for sure must travel in the message, and a trigger can only put in the message what's in the row.

There are ways to mitigate it. The trigger runs inside the transaction, so it can do the joins itself and put everything the adapter needs in the message. Or, with SQL Server [Change Data Capture](https://learn.microsoft.com/en-us/sql/relational-databases/track-changes/about-change-data-capture-sql-server), the adapter reads the changes from the transaction log, with the values they had when the transaction committed, grouped by transaction. Both fix the stale data. Neither tells the adapter why the data changed.

> Getting events out of a system we can't change deserves more than a few paragraphs. Triggers, polling, Change Data Capture, and their trade-offs are the topic of a follow-up article.

Triggers are a starting point, not a design. Business logic hidden in triggers is hard to find, hard to test, and easy to forget. And not every business event maps to a single row change: an order that's placed and an order that's edited might both look like an update to the same table. Use step zero to get going, and move to step one as soon as touching the code becomes an option.

## Step one: the monolith learns to talk

Let's use an example. An online store is a classic ASP.NET monolith. When a customer places an order, a controller action stores the order and schedules the shipment, in a single database transaction.

The business wants to evolve shipping: new carriers, new delivery options, and a team dedicated to it. That team wants to release at its own pace, and waiting for the monolith's quarterly release train is already the bottleneck. That's one of the [good reasons to distribute](https://milestone.topics.it/2026/11/05/distributed-last.html#why-last) I listed in "distributed last". Shipping is our first candidate.

The first step doesn't carve anything. The monolith becomes an NServiceBus endpoint. A send-only one is enough for now, like the following:

```csharp
var endpointConfiguration = new EndpointConfiguration("Store");
endpointConfiguration.SendOnly();
endpointConfiguration.UseSerialization<SystemJsonSerializer>();
endpointConfiguration.UseTransport(new SqlServerTransport(connectionString)
{
    DefaultSchema = "messaging"
});

builder.Services.AddNServiceBusEndpoint(endpointConfiguration);
```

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

## Step two: carving out, without telling the UI

Before carving anything, there's a hidden assumption to deal with. Today, the customer clicks "Place order", and the confirmation page shows the shipment details: the carrier and the estimated delivery date. The interaction is synchronous. When the page renders, the shipment exists.

Once Shipping reacts to an event, that's no longer true. When the confirmation page renders, Shipping might not have scheduled anything yet. The UI must deal with a "we're working on it" state that didn't exist before. That's a change in the user experience, and the business might not be ready for it. Nor might the UI code, or the other systems that call the same controller action and expect the shipment details in the response.

We can postpone that problem. [NServiceBus callbacks](https://docs.particular.net/nservicebus/messaging/callbacks) were designed for this scenario: introducing messaging behind a synchronous API that can't change yet. The monolith sends a request to Shipping and waits for the reply, as follows:

```csharp
[HttpPost("orders")]
public async Task<IActionResult> PlaceOrder(PlaceOrderModel model)
{
    // store the order and publish OrderPlaced, as in step one,
    // without scheduling the shipment

    using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(10));
    var shipment = await messageSession.Request<ShipmentScheduled>(
        new ScheduleShipment(orderId, model.ShippingAddress), timeout.Token);

    return RedirectToAction("Confirmation", new { orderId, shipment.Carrier, shipment.EstimatedDelivery });
}
```

Shipping handles `ScheduleShipment`, stores the shipment, and replies with `ShipmentScheduled`. The page looks exactly as before. Users, the UI, and anyone calling the controller action don't notice that the shipment is now scheduled by a different process.

To receive replies, the monolith can't be a send-only endpoint anymore. It needs its own queue, [callbacks enabled](https://docs.particular.net/nservicebus/messaging/callbacks#enabling-callbacks), and a [uniquely addressable instance](https://docs.particular.net/nservicebus/messaging/callbacks#message-routing), so that each reply reaches the web server instance that's waiting for it, if the monolith runs on more than one web server.

There's no free lunch, though:

- **The request can't be part of the order transaction.** Shipping wouldn't see the request until the transaction commits, and we'd wait for a reply that can't come. The request is sent after the commit. If the web server crashes in between, the order exists, and the shipment doesn't. Watch out for ambient transactions too: the SQL Server transport enlists in an open `TransactionScope`. If the controller action runs inside one, the request is held until the scope completes, and we're back to waiting for a reply that can't come until the timeout expires.
- **Callbacks live in memory.** They don't survive a restart. If the web server restarts while waiting, the reply arrives, and nobody is there to receive it. NServiceBus moves replies with no matching callback to the error queue, unless a [custom recoverability policy](https://docs.particular.net/nservicebus/messaging/callbacks#discarding-reply-messages) discards them.
- **Timeouts are ambiguous.** If the reply doesn't arrive in time, the shipment might still be scheduled a moment later. The page can't say "something went wrong"; at most, it can say "your order is confirmed, we'll email you the shipping details". Which, by the way, is the first taste of the asynchronous UI we're postponing.
- **It's still a synchronous call between services.** If Shipping is down, placing orders fails. That's the kind of coupling we want to get rid of.

The first cost is the sneakiest, so let's close the gap. The simplest option is to accept it and reconcile: a scheduled job in the monolith looks for orders older than a few minutes without a shipment, and sends `ScheduleShipment` for them. It's boring code, and boring is good. There's a catch: a slow reply and the job can overlap, so Shipping might receive the same request twice. Its handler must be [idempotent](https://milestone.topics.it/2026/11/26/idempotency-deep-dive.html), for example by doing nothing if the order already has a shipment.

There's an alternative that removes the gap altogether, as long as Shipping writes to the monolith's database, which, as we'll see in a moment, it does for now. The controller sends `ScheduleShipment` in the order transaction, using `UseCustomSqlTransaction` as in step one, and after the commit it checks the shipments table until the shipment appears or a timeout expires. No callbacks, no gap, at the cost of polling the database while the customer waits.

Callbacks are a bridge, not a destination. They let us carve out Shipping's logic and data first, and deal with the user experience later, one change at a time.

## Step three: letting go of the synchronous response

Once the UI is ready to show a pending shipment, and the business is fine with it, the request and the wait go away. Shipping subscribes to `OrderPlaced` instead:

```csharp
class ScheduleShipment(ShipmentsStore shipments) : IHandleMessages<OrderPlaced>
{
    public Task Handle(OrderPlaced message, IMessageHandlerContext context)
    {
        return shipments.Schedule(message.OrderId, context.CancellationToken);
    }
}
```

The Shipping endpoint has been scheduling shipments since step two. Now the monolith doesn't wait for it anymore: the controller action stores the order, publishes `OrderPlaced`, and returns. Shipping has been carved out.

> If the UI isn't a concern, for example, because nobody sees the shipment details right after placing the order, step two can be skipped. The `shipments.Schedule` line goes away from the controller action as soon as Shipping reliably schedules shipments on its own.

<div class="mermaid">
flowchart LR
  subgraph Monolith
    C[Place order]
  end
  subgraph SH[Shipping endpoint]
    H[ScheduleShipment]
  end
  C -- OrderPlaced --> H
  C --> DB[(Store database)]
  H --> DB
</div>

A word on what to carve. It's tempting to carve by entity or by table: the customers table goes to the Customers service, the orders table goes to the Orders service. That's how we end up with services that can't do anything without calling each other. Carve by business capability instead: shipping an order is a capability. If you're wondering how to find them, I covered a few techniques in ["Back to Basics: how do we find service boundaries?"](https://milestone.topics.it/2026/12/16/finding-service-boundaries.html). The [fine art of dismantling](https://milestone.topics.it/view-model-composition/2019/04/18/the-fine-art-of-dismantling.html) applies to the monolith too.

### One database, for now

Carved out doesn't mean that Shipping needs its own database. Not yet. Shipping can keep using the monolith's database: the shipments tables are where they've always been, and so are the orders, the customers, and the addresses Shipping needs to read. With all their relationships, foreign keys, and intricacies.

It sounds like cheating. It's not. It's a matter of doing one thing at a time. Moving the logic out of the monolith is one change. Moving the data is another one, and usually the harder one. Doing both at once is how carve-outs turn into rewrites. I made a similar point in ["From controllers to ServiceComposer, one route at a time"](https://milestone.topics.it/2026/11/17/controllers-to-servicecomposer.html): everything still runs against the same database, and that's fine.

There's another reason to leave the data where it is. Even if we carved out Shipping's logic perfectly, other parts of the monolith rely on the shipments tables being exactly where they are, in exactly that shape. The invoicing code joins them, the customer service screen reads them, a report nobody remembers queries them every night. Move or reshape those tables, and things break, often silently, and often months later. The monolith doesn't only own data Shipping needs; it also depends on data Shipping now owns.

There's a bonus. If the queues live in the same database, Shipping's handler can share the transport transaction: receiving `OrderPlaced`, storing the shipment, and sending any outgoing message commit or roll back together. Exactly-once processing, still without an outbox or distributed transactions.

One detail: the handler must store the shipment using the connection and transaction NServiceBus is already using, not a new connection of its own. The endpoint receives messages in a transaction that covers sends too:

```csharp
var endpointConfiguration = new EndpointConfiguration("Shipping");
endpointConfiguration.UseSerialization<SystemJsonSerializer>();
endpointConfiguration.UseTransport(new SqlServerTransport(connectionString)
{
    DefaultSchema = "messaging",
    TransportTransactionMode = TransportTransactionMode.SendsAtomicWithReceive
});

builder.Services.AddNServiceBusEndpoint(endpointConfiguration);
```

The transport exposes its connection and transaction through the message processing context. The [injecting services sample](https://docs.particular.net/samples/sql-persistence/injecting-services/) shows a small pipeline behavior that picks them up before the handler runs and hands them to a class like `ShipmentsStore`.

> If you've used SQL persistence before, you might reach for `context.SynchronizedStorageSession.SqlPersistenceSession()` instead. It exposes the same connection and transaction, but [only when SQL persistence stores sagas or the outbox](https://docs.particular.net/persistence/sql/accessing-data). Shipping has neither (yet?), and it doesn't need any persistence: the SQL Server transport handles subscriptions and delayed delivery on its own.

That guarantee lasts as long as Shipping's data and the queues share a database. Once Shipping moves to its own, a retried message might find its work already done, and the handler must be idempotent, or use the outbox. I wrote about that at length in ["Idempotent, you must be. A deep dive into idempotency"](https://milestone.topics.it/2026/11/26/idempotency-deep-dive.html).

What matters is being explicit about ownership, even when the tables are shared. The shipments tables belong to Shipping: from now on, only Shipping writes to them. Every query Shipping runs against tables it doesn't own, like orders or customers, is a dependency to remove before Shipping can move to its own database. So is every query the monolith runs against Shipping's tables. Write them down, in both directions. They're the to-do list for the next section.

Better yet, make the list enforceable. Give Shipping its own schema and its own database user, and grant it explicit read access to each table it doesn't own. The grants are the list, and new dependencies can't sneak in unnoticed: a new query against someone else's table fails until someone adds a grant, and adding one is a visible change. The same works in the other direction: if the monolith's user can't write to Shipping's schema, "only Shipping writes to them" is a rule, not a hope.

## Who owns the data now?

There's a catch. The handler above schedules a shipment, but where does the shipping address come from? Today, the monolith collects it in the checkout form and stores it next to the order.

The quick solution is adding the address to the `OrderPlaced` event. It works, but it turns the event into a vehicle for data that Shipping should own. Every time Shipping needs a new piece of information, the monolith and the event must change.

During the transition, that might be an acceptable compromise, as long as it's a conscious one. The goal is for Shipping to own the address: collecting it, storing it, and changing it. Until then, two rules help:

- **One writer per piece of data.** At any point in time, the address is written either by the monolith or by Shipping, never both. Dual writes are how the two copies drift apart.
- **Expand and contract.** First, Shipping starts storing addresses on its own while the monolith keeps its copy. Then, Shipping becomes the writer, and the monolith reads from it, if it still needs to. Finally, the monolith's columns go away.

Let's make it concrete. Today, the address lives in the `ShippingAddress` column of the monolith's `Orders` table. Moving it to Shipping takes three steps, each one deployable on its own:

```sql
-- 1. Expand: Shipping gets its own copy, filled once from the monolith
create table shipping.Addresses
(
    OrderId int not null primary key,
    Address nvarchar(500) not null
);

insert into shipping.Addresses (OrderId, Address)
select Id, ShippingAddress from dbo.Orders;

-- 2. Switch the writer: Shipping publishes what others may read
create view shipping.OrderAddresses
as
select OrderId, Address from shipping.Addresses;

grant select on shipping.OrderAddresses to monolith;

-- 3. Contract: first make stragglers fail loudly, then drop the column
deny select on dbo.Orders (ShippingAddress) to monolith;
-- later, once nothing fails
alter table dbo.Orders drop column ShippingAddress;
```

After the first step, the monolith is still the only writer, and Shipping's table is a copy. Shipping keeps it up to date from `OrderPlaced`, and from the event the monolith publishes when a customer changes the address.

The second step is where ownership moves. The part of the checkout form that collects the address becomes Shipping's, as we'll see in the next section. From then on, Shipping writes the address, and the monolith stops writing the column. The monolith's code that still needs the address, like the invoicing code or the nightly report, reads it from the view. The view is Shipping's contract with whoever reads addresses: Shipping can reshape its tables, as long as the view keeps its shape. And the grant keeps the dependency visible.

In the third step, the old column is stale, and nothing should read it. Should is the key word. Denying access before dropping the column turns a forgotten query into an error we can see and fix, while undoing the change is still a single `revoke`. Once nothing fails, the column goes away.

## What about the UI?

If Shipping owns the address, Shipping should own the part of the checkout form that collects it, and the part of the order details page that shows it. The monolith's pages, though, are served by MVC controllers.

This is where [ServiceComposer](https://github.com/ServiceComposer/ServiceComposer.AspNetCore) helps. With composition over controllers enabled, a route can be served by an existing controller and by composition handlers at the same time:

```csharp
builder.Services.AddViewModelComposition();
builder.Services.AddControllersWithViews();

var app = builder.Build();
app.MapControllers()
    .WithCompositionOverControllers();
app.MapCompositionHandlers();
```

The monolith's controller keeps serving the order details page. It runs first, and the model it returns becomes the view model the composition handlers compose into: the controller acts as the [view model factory](https://github.com/ServiceComposer/ServiceComposer.AspNetCore/blob/main/docs/view-model-factory.md) for the request. For handlers to add their own properties, the model must accept new members, like an `ExpandoObject` does:

```csharp
[HttpGet("orders/{id}")]
public async Task<IActionResult> Details(string id)
{
    var order = await orders.Get(id);

    dynamic model = new ExpandoObject();
    model.OrderId = order.Id;
    model.Items = order.Items;
    model.Total = order.Total;

    return View(model);
}
```

Shipping's composition handler, on the same route, contributes the shipment status and the address:

```csharp
class OrderShipmentDetails(ShipmentsReader shipments) : ICompositionRequestsHandler
{
    [HttpGet("/orders/{id}")]
    public async Task Handle(HttpRequest request)
    {
        var orderId = request.HttpContext.GetRouteValue("id").ToString();
        var shipment = await shipments.ForOrder(orderId);

        var vm = request.GetComposedResponseModel();
        vm.ShipmentStatus = shipment?.Status ?? "Pending";
        vm.ShippingAddress = shipment?.Address;
    }
}
```

The handler runs after the controller action and before the view renders, so the view gets one model with the order and the shipment. The handler lives in Shipping's codebase, gets deployed with the monolith's web application, and reads Shipping's tables only. Note the "Pending" status: it's the asynchronous UI from step three, owned by the service that knows what pending means.

If switching to `ExpandoObject` feels like too much at once, there's a smaller first step. The monolith's view model most likely already has the shipping properties, loaded by the orders repository with a join on the shipments tables. Keep the typed view model: the repository stops loading the shipping properties, the controller stops setting them, and Shipping's handler sets them through the typed overload:

```csharp
var vm = request.GetComposedResponseModel<OrderDetailsViewModel>();
vm.ShipmentStatus = shipment?.Status ?? "Pending";
vm.ShippingAddress = shipment?.Address;
```

The view doesn't change at all. The price is that Shipping's handler depends on a type owned by the monolith, and the monolith still decides the shape of the page. That's fine for a while. As more services contribute to the page, the typed view model becomes a shared contract everyone must change in lockstep. That's when switching to `ExpandoObject` pays off: each service adds what it owns, and nobody owns the whole shape. There's a middle ground too: Shipping defines an interface with only the properties it owns, the monolith's view model implements it, and the handler asks for the interface. I compared these options in ["ServiceComposer: how do strongly-typed models affect composition and decomposition?"](https://milestone.topics.it/2026/10/28/servicecomposer-strongly-typed-models.html).

Route after route, the controller has less to do, until it has nothing left. I described the process step by step in ["From controllers to ServiceComposer, one route at a time"](https://milestone.topics.it/2026/11/17/controllers-to-servicecomposer.html).

Composing data is half of the story. The checkout form is the other half: Shipping's address fields have to be rendered next to the monolith's, and posted to the right place. That's [UI composition](https://milestone.topics.it/2021/04/20/on-viewmodel-composition-and-ui-composition.html), and it deserves its own post.

Users never see the seams. That's the point: the back end changes shape one capability at a time, and the UI stays consistent while the pieces move.

## What could go wrong?

A few things, and they all lead to the same place: a distributed monolith.

- **Sharing the database as an integration point.** Sharing the database during the transition is fine; turning it into the way services integrate isn't. If the monolith starts joining on Shipping's tables, or new features rely on Shipping reading the orders table, the transitional dependencies become permanent. Once someone joins on them, they're no longer Shipping's tables.
- **Synchronous calls between services.** If Shipping needs to call the monolith's API to process a message, Shipping isn't autonomous. It goes down when the monolith goes down. Callbacks in step two are the same coupling in the other direction: fine as a deliberate, temporary step, a problem if they become permanent.
- **Carving by entity.** We already covered that one.
- **Rich events.** Events that carry more and more data so that subscribers don't have to own it. The address example is a slippery slope.

## Where do we go from here?

The SQL Server transport is a pragmatic first step, not a destination. Once the monolith shrinks, a broker might be a better fit. Moving from one transport to another is a configuration change for NServiceBus endpoints. It doesn't need to happen all at once: the [messaging bridge](https://docs.particular.net/nservicebus/bridge/) connects endpoints using different transports, for example, the monolith on SQL Server and new services on Azure Service Bus.

Not every legacy system can become an endpoint, though. Some can't be changed at all, and we still have to keep talking to them. That's food for a future post.

## Conclusion

Evolving a monolith toward services doesn't require a big-bang rewrite, nor a new piece of infrastructure on day one. The SQL Server transport turns the database the monolith already has into a message queue. Messages leave in the same transaction as business data: from a trigger, when the code can't be touched yet, and from the monolith itself, once it can. New services subscribe, take over one capability at a time, and the monolith stops doing it. ServiceComposer keeps the UI consistent while that happens.

The tools make the steps small. They don't decide what to carve. That's still about finding the right boundaries, and owning the data that comes with them.

---

Photo by <a href="https://unsplash.com/@edwardhowellphotography?utm_source=unsplash&amp;utm_medium=referral&amp;utm_content=creditCopyText">Edward Howell</a> on <a href="https://unsplash.com/photos/pink-flower-on-white-background-VlTJdP8ZY1c?utm_source=unsplash&amp;utm_medium=referral&amp;utm_content=creditCopyText">Unsplash</a>
