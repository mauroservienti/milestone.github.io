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
tags:
- soa
- viewmodel-composition
- ui-composition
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

<!-- TODO: decide whether to keep the double-submit remark; it opens the idempotency topic, already covered in the deep dive -->

## What if one of them fails?

Here's the uncomfortable part. The controller stores the order in its transaction and commits. Then Shipping's handler stores the address. If the handler fails, the order exists, and its address doesn't.

The previous version of the code didn't have that problem: the address was a column in the same row. We split a single write into two. It's the same problem I described in ["From controllers to ServiceComposer, one route at a time"](https://milestone.topics.it/2026/11/17/controllers-to-servicecomposer.html), and the same answer applies first: ask the business whether the two writes must be atomic. This time, the answer is probably yes. An order without an address can't be shipped.

The good news is that, for now, everything lives in the same database: the orders, Shipping's tables, and the queues. A single transaction can cover both writes. Composition over controllers runs as an endpoint filter, and endpoint filters added before it wrap both the controller action and the composition handlers. A filter can open a transaction scope, as follows:

```csharp
app.MapControllers()
    .AddEndpointFilter(async (context, next) =>
    {
        if (!HttpMethods.IsPost(context.HttpContext.Request.Method))
        {
            return await next(context);
        }

        using var scope = new TransactionScope(
            TransactionScopeOption.Required,
            new TransactionOptions { IsolationLevel = IsolationLevel.ReadCommitted },
            TransactionScopeAsyncFlowOption.Enabled);

        var result = await next(context);

        if (result is not IStatusCodeHttpResult { StatusCode: >= 400 })
        {
            scope.Complete();
        }

        return result;
    })
    .WithCompositionOverControllers();
```

If the controller or Shipping's handler throws, the scope is disposed without completing, and nothing is stored. If one of them returns an error, for example because Shipping rejects the address, the same happens. The connections opened by the controller and by Shipping's handler enlist in the ambient transaction, and so does `OrderPlaced`, because the SQL Server transport enlists in an open `TransactionScope`.

There are a few strings attached:

- **The controller must use the ambient transaction.** In step one of the previous post, the controller opened its own `SqlTransaction` to publish `OrderPlaced` atomically with the order. With the scope in place, it must stop doing that and rely on the ambient transaction instead.
- **Watch out for escalation.** Two connections in the same transaction scope, open at the same time, escalate to a distributed transaction. Opening and closing them one after the other, with the same connection string, keeps the transaction local.
- **It lasts as long as the database is shared.** Once Shipping moves to its own database, a single local transaction can't cover both writes anymore.

<!-- TODO: verify the escalation rule against the current Microsoft.Data.SqlClient behavior before publishing -->

The last one is the important one. The transaction is a transitional tool, exactly like sharing the database. When Shipping moves out, its handler stops writing to its tables directly, and sends a message to its back end instead. Sending is an insert into a queue table in the monolith's database, so it stays in the same transaction, for as long as the queues live there. After that, we're in ["Safety first!"](https://milestone.topics.it/2019/05/02/safety-first.html) territory: the whole request becomes a message, and the outbox takes care of the rest.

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

There's no controller on that route, and there never will be. New features don't have to go through the monolith at all. Over time, the monolith's controllers have less and less to do, which is the whole idea.

## Conclusion

Composing data is the easy half. A service owns a capability only when it owns the whole interaction: the fields, the validation, the handling on submit, and the data. In a legacy monolith, we get there one fragment at a time. A view component renders Shipping's fields in the monolith's form, a composition handler takes Shipping's part of the post, and the monolith's controller does a little less.

The hard part isn't rendering. It's what used to be a single write becoming two. While the database is shared, a transaction scope hides the problem. Like the shared database, it's a bridge, not a destination: once Shipping moves out, messaging takes over.

And the customer? They still see one form, one button, and one confirmation page. As it should be. 😉

---

Photo by <a href="https://unsplash.com/@kozumel?utm_source=unsplash&utm_medium=referral&utm_content=creditCopyText">Camilo Rueda López</a> on <a href="https://unsplash.com/photos/a-close-up-of-a-stack-of-papers-3CLPBgNuX40?utm_source=unsplash&utm_medium=referral&utm_content=creditCopyText">Unsplash</a>
