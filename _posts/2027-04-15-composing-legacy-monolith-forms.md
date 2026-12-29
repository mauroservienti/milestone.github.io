---
layout: post
title: "Composing the UI of a legacy monolith: forms, not only data"
author: Mauro Servienti
synopsis: "Composing data into a legacy monolith's pages is half of the story. If Shipping owns the address, it owns the address fields in the checkout form too. Who renders them, where does the form post, and what happens when half of it fails?"
header_image: /img/posts/composing-legacy-monolith-forms/header.jpg
enable_mermaid: true
related:
- 2027-03-10-evolving-a-legacy-monolith.md
- 2021-04-20-on-viewmodel-composition-and-ui-composition.md
- 2019-04-18-the-fine-art-of-dismantling.md
- 2019-05-02-safety-first.md
- 2026-11-17-controllers-to-servicecomposer.md
- 2027-03-16-logical-services-physical-hosts.md
- 2026-12-22-heyi.md
tags:
- soa
- viewmodel-composition
- ui-composition
- nservicebus
- architecture
---

["Evolving a legacy monolith: carving out services with the SQL Server transport and ServiceComposer"](https://milestone.topics.it/2027/03/10/evolving-a-legacy-monolith.html) ended its UI section with a promise. Composing Shipping's data into the monolith's pages is half of the story. The checkout form is the other half, and it "deserves its own post."

Here it is.

Owning the address isn't only about storing it. If Shipping owns the address, Shipping decides which fields make an address, how to validate them, and what to do with them when the customer clicks "Place order". Data composition gets Shipping into the order details page. It doesn't get Shipping into the checkout form.

## Where we left off

Let's recap. The monolith is an ASP.NET Core MVC application. Shipping has been carved out: it schedules shipments when the monolith publishes `OrderPlaced`, and it owns the shipments tables. Its tables still live in the monolith's database, and so do the SQL Server transport queues.

The address is in the middle of a move. Shipping has its own copy, and the monolith still collects the address in the checkout form, stores it in the `ShippingAddress` column of the `Orders` table, and carries it in `OrderPlaced`. The previous post called that a conscious compromise, and named the step that ends it: the part of the checkout form that collects the address becomes Shipping's.

That step has three questions attached:

- Who renders the address fields?
- Where does the form post, and who handles Shipping's fields?
- What happens if the order is stored and the address isn't?

Let's take them one at a time.

## Who renders the address fields?

Today, the checkout view looks more or less like the following:

```html
<form method="post" asp-action="PlaceOrder">
  <!-- cart summary, payment method, and so on -->

  <fieldset>
    <legend>Shipping address</legend>
    <textarea name="ShippingAddress" required></textarea>
  </fieldset>

  <button type="submit">Place order</button>
</form>
```

A single text area, because the column is a single `nvarchar(500)`. I've seen worse. 😅

Once, I met a `City2` column. A second line for the city, whatever that means? Nope. What it contained depended on the version of the software that wrote the row, and none of those versions ever stored anything city-related in it. 😵‍💫

That's what happens when nobody owns the data: a column ends up meaning whatever the latest change needed it to mean.

The monolith owns the page. It decides the layout, the order of the sections, and where the button goes. What it shouldn't own anymore is the content of the shipping address section. That's a [UI composition](https://milestone.topics.it/2021/04/20/on-viewmodel-composition-and-ui-composition.html) problem: the page is a shell, and a service renders a fragment of it.

With Razor, the least invasive tool is a view component. Shipping ships one in a Razor class library:

```csharp
public class ShippingAddressFields(ShippingAddresses addresses) : ViewComponent
{
    public async Task<IViewComponentResult> InvokeAsync()
    {
        var customerId = UserClaimsPrincipal.FindFirstValue(ClaimTypes.NameIdentifier);
        var lastUsed = await addresses.LastUsedBy(customerId);

        return View(lastUsed ?? new ShippingAddress());
    }
}
```

Its view renders the fields:

```html
@model ShippingAddress

<fieldset>
  <legend>Shipping address</legend>
  <input name="shipping.Street" value="@Model.Street" required />
  <input name="shipping.City" value="@Model.City" required />
  <input name="shipping.PostalCode" value="@Model.PostalCode" required />
  <input name="shipping.Country" value="@Model.Country" required />
</fieldset>
```

The monolith's view replaces its fieldset with a single line:

```html
@await Component.InvokeAsync("ShippingAddressFields")
```

A few things changed, and none of them involved the monolith's code beyond that line.

The address has proper fields. Shipping can finally get rid of the 500-character blob, because nobody else cares about the shape of its data. The `shipping.OrderAddresses` view from the previous post keeps its contract for whoever still reads addresses: it can concatenate the fields for as long as the invoicing code expects a single string.

The fields are prefixed. Two services rendering a `City` field into the same form is a collision waiting to happen. The `shipping.` prefix is cheap insurance.

Shipping pre-fills the form with the last address the customer used. That's a feature the monolith never had, and adding it required no change to the monolith. That's what owning a capability looks like.

What didn't move is the styling and the client-side behavior. The fields still pick up the monolith's stylesheets, and any JavaScript the checkout page already loads keeps working on them. Well, almost. The monolith had a single address text area, so we can presume some of its JavaScript expects one: a field named `ShippingAddress`, holding the whole address as a single string. Rewriting those scripts isn't part of this step. Shipping's view component can render a hidden `ShippingAddress` field and keep it up to date, concatenating the new fields as the user types. It's not elegant, but it's a good enough compromise to keep each evolution step small. The hidden field is posted with the rest of the form, but the controller doesn't read it anymore, as we'll see in a moment: it exists only for the scripts, and it doesn't bring back the coupling we're removing. There's no need to move everything at once: CSS and scripts can stay in the monolith for now. When Shipping's fields need something the monolith doesn't have, the Razor class library can ship its own assets as static web assets, and they move then.

> The view component is part of Shipping's codebase, but it's deployed with the monolith's web application, like the composition handlers from the previous post. Logical ownership and physical deployment are different things. I wrote about that in ["Logical services, physical hosts: composing a service's UI and handlers into someone else's application"](https://milestone.topics.it/2027/03/16/logical-services-physical-hosts.html).

## Where does the form post?

There's still one form and one button. The customer clicks "Place order", and the browser posts everything to the monolith's `POST /orders`. The cart, the payment method, and Shipping's fields, all in the same request.

Should the form post to two places instead? No. It's one form, one click, one request. The fact that two services own parts of it is a back-end detail the browser shouldn't know about. That's what [ViewModel decomposition](https://milestone.topics.it/2019/04/18/the-fine-art-of-dismantling.html) is for: each service takes the part of the request it owns.

Composition over controllers is already enabled, and it works for `POST` routes too. The monolith's controller keeps handling the order, and Shipping adds a composition handler on the same route:

```csharp
[CompositionHandler]
class ShippingAddressHandler(ShippingAddresses addresses)
{
    [HttpPost("/orders")]
    public Task Handle(
        [FromForm(Name = "orderId")] Guid orderId,
        [FromForm(Name = "shipping")] ShippingAddress address)
    {
        return addresses.Store(orderId, address);
    }
}
```

The handler binds only Shipping's fields. The controller stops reading the address, stops storing it in the `ShippingAddress` column, and stops adding it to `OrderPlaced`. The rich event compromise from the previous post goes away: `OrderPlaced` is back to carrying the order ID and little more. Shipping has the address already.

The controller action runs first, then the composition handlers matching its route. The action probably ends with a redirect to the confirmation page. That's fine: when the action result can't carry a model, the handlers still run, and the response is the controller's.

## Hang on, which order?

Did you notice the `orderId` form field? It's not in the original form.

Shipping's handler needs to know which order the address belongs to. In the monolith, the order ID is an identity column: the database assigns it when the controller inserts the order. The handler runs in the same request, but it can't see the controller's local variables. Should the controller stash the new ID somewhere for the handler to pick up? It works, and it makes Shipping depend on an implementation detail of the monolith's controller.

There's a better option: decide the ID before anyone needs it. The controller that renders the checkout page generates a `Guid` and puts it in a hidden field:

```html
<input type="hidden" name="orderId" value="@Model.OrderId" />
```

Now everyone agrees on the ID before the form is even submitted. The controller stores the order with it, Shipping stores the address with it, and `OrderPlaced` carries it.

> Changing the primary key of the `Orders` table in a legacy monolith is probably not on anyone's wish list. It doesn't have to change: the `Guid` can go in a new column next to the identity one, and become the ID that services use to talk about orders. The identity column stays the monolith's business.

If the customer submits the form twice, both requests carry the same ID. That's a free bonus: the controller and Shipping's handler can detect the duplicate, rather than creating two orders.

Detecting the duplicate is the easy part. What to do about it is a longer story, which I told in ["Idempotent, you must be. A deep dive into idempotency"](https://milestone.topics.it/2026/11/26/idempotency-deep-dive.html).

What about the orders placed before the change? They only have the identity, and Shipping's copy of their addresses, from the previous post, is keyed by it too. Yet they need a `Guid` as much as the new ones: a customer may want to change the shipping address of an order that hasn't shipped yet, and, as we'll see, that route takes the `Guid`.

It's expand and contract again, and it happens before the checkout form changes:

```sql
-- 1. Expand: a nullable column, so existing rows and existing inserts don't break
alter table dbo.Orders add OrderId uniqueidentifier null;

-- 2. Backfill existing orders, in batches, to keep locks short
while 1 = 1
begin
    update top (5000) dbo.Orders set OrderId = newid() where OrderId is null;
    if @@rowcount = 0 break;
end

-- 3. Contract: once every row has one, enforce it
alter table dbo.Orders alter column OrderId uniqueidentifier not null;
create unique index IX_Orders_OrderId on dbo.Orders (OrderId);
```

The column starts nullable on purpose. Adding a `not null` column with a `newid()` default would fill every existing row in one go, locking the whole table while it does. In a legacy database, the `Orders` table is rarely small. Between the first and the second step, the monolith's code that inserts orders starts filling the column. If some code path that inserts orders was forgotten, the third step fails, loudly, and that's the point: like denying access before dropping a column, it turns a forgotten path into an error we can see.

Shipping catches up the same way it got its copy of the addresses in the first place: a one-time update that joins its rows to `dbo.Orders` on the identity and copies the `Guid`. From then on, Shipping keys addresses by the `Guid`. The identity stays where it belongs, in the monolith, which can keep using it for whatever already relies on it, like the order numbers printed on old invoices.

The events change too: `OrderPlaced` carried the identity, and its subscribers expect it. It carries both IDs for a while, until every subscriber has moved to the `Guid`.

## What if one of them fails?

Here's the uncomfortable part. The controller stores the order in its transaction and commits. Then Shipping's handler stores the address. If the handler fails, the order exists, and its address doesn't.

The previous version of the code didn't have that problem: the address was a column in the same row. We split a single write into two. It's the same problem I described in ["From controllers to ServiceComposer, one route at a time"](https://milestone.topics.it/2026/11/17/controllers-to-servicecomposer.html), and the same answer applies first: ask the business.

Not whether the two writes must be atomic, though. Atomicity is a technical concept. Asking about it gets either a puzzled look or a "yes, of course", and neither means much. Ask about the consequences instead: what happens if we end up with an order and no address? This time, the answer is easy: an order without an address can't be shipped. The two writes succeed or fail together.

The good news is that, for now, everything lives in the same database: the orders, Shipping's tables, and the queues. A single transaction can cover both writes, and `OrderPlaced` too. Composition over controllers runs as an endpoint filter, and endpoint filters added before it wrap both the controller action and the composition handlers.

That's exactly the shape [Heyi](https://github.com/mauroservienti/Heyi) needs. I introduced it in ["Should the HTTP endpoint do the work? Heyi: atomic web endpoints for NServiceBus"](https://milestone.topics.it/2026/12/22/heyi.html): it opens an NServiceBus transactional session around an endpoint, and commits it only if the endpoint succeeds. Wiring it in takes one line:

```csharp
app.MapControllers()
    .WithTransactionalSession()
    .WithCompositionOverControllers();
app.MapCompositionHandlers();
```

`WithCompositionOverControllers()` goes last: ServiceComposer's filter must be the innermost one, so that Heyi's session wraps the controller action and Shipping's handler. The controller stores the order, and Shipping's handler stores the address, both on the session's connection and transaction. If either throws, or returns an error, for example because Shipping rejects the address, the session rolls back, and nothing is stored. The redirect at the end of the controller action is a success, so the session commits. Reads run without a session, so the `GET` routes don't change.

The controller gets simpler too. In step one of the previous post, it opened its own `SqlTransaction` and passed it to the publish operation, so that `OrderPlaced` was atomic with the order. Now it publishes through Heyi's `IOutgoingMessages`, and the session takes care of the rest:

```csharp
[HttpPost("orders")]
public async Task<IActionResult> PlaceOrder(PlaceOrderModel model)
{
    // db (the monolith's DbContext) and messages (Heyi's IOutgoingMessages)
    // are injected through the controller constructor
    var order = new Order(model.OrderId, model.Items);
    db.Orders.Add(order);

    // The identity exists only after the insert. Saving here still runs
    // in the session's transaction, and nothing is committed yet.
    await db.SaveChangesAsync();

    await messages.Publish(new OrderPlaced
    {
        OrderId = model.OrderId,
        // Transition only: subscribers that still expect the monolith's
        // identity read it from here. It goes away once they all use OrderId.
        LegacyOrderId = order.Id
    });

    // Redirecting with the Guid assumes the confirmation page, and whatever
    // else receives this ID, already handles it. If not, keep redirecting
    // with order.Id until they're ready for the switch.
    return RedirectToAction(nameof(Confirmation), new { id = model.OrderId });
}
```

No connection and no transaction: Heyi moves the request's `DbContext` onto the session's connection and transaction, and saves any pending changes right before committing. The explicit `SaveChangesAsync` is there only for the identity, and it goes away with `LegacyOrderId`.

There are a few strings attached:

- **The monolith needs SQL persistence, with the outbox and the transactional session enabled.** Since step two, the monolith has its own queue, so it can process its own outbox. If it went back to being a send-only endpoint, it needs a [remote processor](https://docs.particular.net/nservicebus/transactional-session/#remote-processor).
- **Data access must use the session's connection.** With EF Core, Heyi takes care of the `DbContext`. Plain ADO.NET code, like Shipping's `ShippingAddresses`, takes them from the transactional session: `session.SynchronizedStorageSession.SqlPersistenceSession()` exposes both. The connection exists only once the session is open, so it's read when the code runs, not when the class is constructed.
- **Shipping's writes are atomic only while its tables share the database.** Once Shipping moves to its own database, its tables are out of the session's reach.

The last one is less scary than it sounds, and that's where the session pays off twice. When Shipping moves out, its handler stops writing to its tables directly, and sends a message to its back end through `IOutgoingMessages` instead. The message is part of the session, so it's still atomic with the order, thanks to the outbox, wherever Shipping's data and the queues end up. Even on a different transport. It's the approach I described in ["Safety first!"](https://milestone.topics.it/2019/05/02/safety-first.html), without writing the plumbing by hand.

## Is every form a monolith's form?

No, and that's the point of carving.

The checkout form is shared because placing an order is a single interaction that spans services. Changing the shipping address of an existing order isn't. It's Shipping's business, from the button to the database. Shipping can serve the page fragment, and a composition handler on a new route can handle the post:

```csharp
[CompositionHandler]
class ChangeShippingAddressHandler(ShippingAddresses addresses)
{
    [HttpPost("/orders/{id}/shipping-address")]
    public Task Handle(Guid id, [FromForm(Name = "shipping")] ShippingAddress address)
    {
        return addresses.Change(id, address);
    }
}
```

There's no controller on that route, and there never will be. New features don't have to go through the monolith at all. Over time, the monolith's controllers have less and less to do, which is the whole idea. Eventually, the only reason to keep them is the view engine: MVC locates views by controller and action name, so the checkout page still needs a controller for Razor to find it. An empty one, whose actions do nothing but `return View();`, while the composition handlers fill in the model. If the view needs a strongly typed model, the action creates an empty one and returns `View(model)`: the controller then acts as the [view model factory](https://github.com/ServiceComposer/ServiceComposer.AspNetCore/blob/main/docs/composition-over-controllers.md), and the handlers compose into its model.

## Conclusion

Composing data is the easy half. A service owns a capability only when it owns the whole interaction: the fields, the validation, the handling on submit, and the data. In a legacy monolith, we get there one fragment at a time. A view component renders Shipping's fields in the monolith's form, a composition handler takes Shipping's part of the post, and the monolith's controller does a little less.

The hard part isn't rendering. It's what used to be a single write becoming two. A transactional session around the controller and the composition handlers turns them back into one. While the database is shared, it covers Shipping's writes. Once Shipping moves out, it covers the messages that replace them.

And the customer? They still see one form, one button, and one confirmation page. As it should be. 😉

---

Photo by <a href="https://unsplash.com/@kozumel?utm_source=unsplash&utm_medium=referral&utm_content=creditCopyText">Camilo Rueda López</a> on <a href="https://unsplash.com/photos/a-close-up-of-a-stack-of-papers-3CLPBgNuX40?utm_source=unsplash&utm_medium=referral&utm_content=creditCopyText">Unsplash</a>
